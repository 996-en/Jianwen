/**
 * 小红书点点 AI 浏览器模块。
 *
 * 两种模式：
 * - profile（默认）：程序启动一个独立的 Chrome，登录信息存在专用目录里，登录一次长期记住。
 * - cdp：连接用户自己开的、带 --remote-debugging-port 的 Chrome。
 *
 * 两种模式都只新开一个 ai_chat 标签页、问完就关掉自己开的那个标签页。
 * 不导出凭据、不重放请求、不绕过平台限制。
 *
 * 提问过程尽量贴近真人：真实鼠标轨迹点击、逐字敲键盘、随机停顿、
 * 启动参数关掉自动化标识、页面加载前抹掉 navigator.webdriver（见「拟人化操作」）。
 */

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";

// ── 运行模式 ──────────────────────────────────────────────

export type DiandianBrowserMode = "profile" | "cdp";

/**
 * 默认 profile：程序自己开浏览器、自己记住登录，用户平时不用管。
 * 设 VIDEO_MCP_XHS_DIANDIAN_MODE=cdp 则改为连接用户已经开着的 Chrome。
 */
export function diandianBrowserMode(): DiandianBrowserMode {
  return process.env.VIDEO_MCP_XHS_DIANDIAN_MODE?.trim().toLowerCase() === "cdp" ? "cdp" : "profile";
}

/**
 * 是否把浏览器窗口放在屏幕内。默认放在屏幕外，调用时不会突然弹一个窗口挡住视线。
 * 排查问题想看窗口时设 VIDEO_MCP_XHS_DIANDIAN_SHOW=1。
 */
export function diandianShowWindow(): boolean {
  const raw = process.env.VIDEO_MCP_XHS_DIANDIAN_SHOW?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

/**
 * 程序自带 Chrome 的启动参数。抽成函数是为了让测试能检查参数是否齐全。
 * 窗口默认开到屏幕外：仍是普通有头浏览器（渲染、指纹都不变），只是看不见。
 * 需要扫码登录时会用 Browser.setWindowBounds 把它移回屏幕内，见 ensureLoggedIn。
 */
export function chromeLaunchArgs(profileDir: string, onScreen: boolean = diandianShowWindow()): string[] {
  return [
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    // 关掉 Chrome 自带的自动化标识（与抖音链路一致），否则 navigator.webdriver 会暴露
    "--disable-blink-features=AutomationControlled",
    "--window-size=1280,860",
    ...(onScreen ? [] : ["--window-position=-32000,-32000"]),
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "about:blank",
  ];
}

/**
 * 程序专用 Chrome 数据目录：登录状态存在这里，所以登录一次就长期有效。
 * 放在用户数据目录而不是项目缓存里，避免清缓存把登录态一起清掉。
 */
export function xhsDiandianProfileDir(): string {
  const explicit = process.env.VIDEO_MCP_XHS_DIANDIAN_PROFILE?.trim();
  if (explicit) return explicit;
  const base =
    process.env.LOCALAPPDATA ??
    process.env.XDG_DATA_HOME ??
    path.join(os.homedir(), ".local", "share");
  return path.join(base, "Jianwen", "xhs-diandian-profile");
}

// ── 错误类型 ──────────────────────────────────────────────

export type DiandianErrorKind = "login_expired" | "unavailable" | "timeout" | "parse_error";

export class XhsDiandianError extends Error {
  constructor(
    public readonly kind: DiandianErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "XhsDiandianError";
  }
}

// ── 缓存键 ────────────────────────────────────────────────

export function buildDiandianCacheKey(noteId: string): string {
  return `diandian:${noteId.toLowerCase()}`;
}

// ── 回复解析 ──────────────────────────────────────────────

export interface DiandianReply {
  text: string;
  finished: boolean;
}

/**
 * 从 ai_chat 页面的 HTML 中提取指定笔记 ID 的回答。
 * 只匹配同一轮对话中 user-message__text 等于目标 ID 的 ai-message。
 */
export function parseDiandianReply(html: string, noteId: string): DiandianReply | null {
  // 策略：先找所有 user-message__text，匹配目标 ID 后向后找 ai-message
  const userRe = /<div[^>]*class="[^"]*user-message__text[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  let match: RegExpExecArray | null;
  while ((match = userRe.exec(html)) !== null) {
    const userText = match[1].replace(/<[^>]+>/g, "").trim();
    if (userText !== noteId) continue;

    // 从这个 user-message 之后的内容中找 ai-message（排除 ai-message-finished 被当成类名前缀匹配）
    const afterUser = html.slice(match.index + match[0].length);
    const aiMatch = afterUser.match(/<div[^>]*class="([^"]*\bai-message\b[^"]*)"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*user-message__text|$)/i);
    if (!aiMatch) continue;
    const aiClasses = aiMatch[1];
    const aiBody = aiMatch[2];
    const finished = /\bai-message-finished\b/.test(aiClasses);

    const mdMatch = aiBody.match(/<div[^>]*class="[^"]*markdown-block[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i);
    if (!mdMatch) continue;
    const text = mdMatch[1].replace(/<[^>]+>/g, "").trim();
    if (!text) continue;

    return { text, finished };
  }
  return null;
}

// ── 连续失败熔断 ──────────────────────────────────────────

/** 连续失败达到这个次数就暂停。 */
const BREAKER_FAIL_THRESHOLD = 2;

/** 熔断后暂停多久自动恢复。 */
const BREAKER_COOLDOWN_MS = 15 * 60 * 1000;

interface BreakerState {
  consecutiveFailures: number;
  lastFailureAt: string;
  lastError: string;
}

/** 熔断状态文件：默认放在 profile 目录旁边，可用环境变量改位置。 */
export function xhsDiandianBreakerPath(): string {
  const explicit = process.env.VIDEO_MCP_XHS_DIANDIAN_BREAKER?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(path.dirname(xhsDiandianProfileDir()), "xhs-diandian-breaker.json");
}

async function readBreaker(file: string): Promise<BreakerState | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Partial<BreakerState>;
    if (typeof parsed.consecutiveFailures !== "number" || typeof parsed.lastFailureAt !== "string") {
      return null;
    }
    return {
      consecutiveFailures: parsed.consecutiveFailures,
      lastFailureAt: parsed.lastFailureAt,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : "",
    };
  } catch {
    // 文件不存在或损坏都当作“没失败过”，不能因为状态文件坏了把功能锁死
    return null;
  }
}

export async function clearDiandianBreaker(): Promise<void> {
  await fs.rm(xhsDiandianBreakerPath(), { force: true }).catch(() => {});
}

/** 一次成功就清空计数。 */
export async function recordDiandianSuccess(): Promise<void> {
  await clearDiandianBreaker();
}

/** 记一次失败；登录过期不算脚本异常，不计入。 */
export async function recordDiandianFailure(kind: DiandianErrorKind, message: string): Promise<void> {
  if (kind === "login_expired") return;

  const file = xhsDiandianBreakerPath();
  const prev = await readBreaker(file);
  const state: BreakerState = {
    consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
    lastFailureAt: new Date().toISOString(),
    lastError: message,
  };
  await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => {});
  await fs.writeFile(file, JSON.stringify(state, null, 2), "utf8").catch(() => {});
}

/** 熔断中就抛错，并告诉用户怎么恢复。 */
export async function assertDiandianBreakerClosed(): Promise<void> {
  const file = xhsDiandianBreakerPath();
  const state = await readBreaker(file);
  if (!state || state.consecutiveFailures < BREAKER_FAIL_THRESHOLD) return;

  const elapsed = Date.now() - new Date(state.lastFailureAt).getTime();
  if (!Number.isFinite(elapsed) || elapsed >= BREAKER_COOLDOWN_MS) {
    await clearDiandianBreaker();
    return;
  }

  const waitMin = Math.max(1, Math.ceil((BREAKER_COOLDOWN_MS - elapsed) / 60_000));
  throw new XhsDiandianError(
    "unavailable",
    `连续 ${state.consecutiveFailures} 次点点调用异常，已自动暂停（约 ${waitMin} 分钟后自动恢复）。\n` +
      `最后一次错误：${state.lastError}\n` +
      `想立刻恢复：删掉 ${file}，或等冷却结束。\n` +
      "连续失败后还不停重试，比偶尔失败更像脚本，所以这里故意停下来。",
  );
}

// ── 提问最小间隔 ──────────────────────────────────────────

/** 两次真实提问之间至少隔这么久（毫秒）。 */
const DEFAULT_ASK_INTERVAL_MS = 1000;

let lastAskAt = 0;

/** 读环境变量；非法值回落默认，0 表示不限制。 */
export function diandianMinIntervalMs(): number {
  const raw = process.env.VIDEO_MCP_XHS_DIANDIAN_MIN_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_ASK_INTERVAL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_ASK_INTERVAL_MS;
  return Math.round(n);
}

/** 记一次真实提问的时间点（成功、失败都算，碰过平台就要间隔）。 */
export function noteDiandianAsk(): void {
  lastAskAt = Date.now();
}

/** 可被取消的等待。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new XhsDiandianError("unavailable", "已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 距上次提问不够间隔就等够，返回实际等待的毫秒数。 */
export async function waitDiandianInterval(signal?: AbortSignal): Promise<number> {
  const interval = diandianMinIntervalMs();
  if (interval <= 0 || lastAskAt === 0) return 0;
  const remaining = interval - (Date.now() - lastAskAt);
  if (remaining <= 0) return 0;
  await sleep(remaining, signal);
  return remaining;
}

// ── 拟人化操作 ────────────────────────────────────────────
//
// 平台判断“像不像人”，看的不是账号本身，而是操作留下的痕迹：
// 有没有鼠标轨迹、按键有没有间隔、点击事件的 isTrusted 是不是 true、
// 各步等待是不是固定节拍。所以下面所有输入都走浏览器真实输入通道（CDP Input 域），
// 不用页面里的 element.click()，也不用 Input.insertText 一次性塞整段文本。

export interface Point {
  x: number;
  y: number;
}

/** [min, max] 区间随机整数（含端点）；rand 可注入，方便测试。 */
export function randomInt(min: number, max: number, rand: () => number = Math.random): number {
  if (max <= min) return Math.round(min);
  return Math.round(min + rand() * (max - min));
}

/** 带抖动的等待：精确重复的 300ms 本身就是特征。 */
function pause(minMs: number, maxMs: number, signal?: AbortSignal): Promise<void> {
  return sleep(randomInt(minMs, maxMs), signal);
}

/** 拟人化开关：默认开；排查页面结构时可以设 0，退回“页面内点击 + 直接插入文本”。 */
export function diandianHumanizeEnabled(): boolean {
  const raw = process.env.VIDEO_MCP_XHS_DIANDIAN_HUMAN?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off");
}

/**
 * 生成一条从 from 到 to 的鼠标轨迹。
 * 真人鼠标不会走直线，所以中间点带一点弧度；最后一个点精确等于 to，保证点得中。
 */
export function mousePath(from: Point, to: Point, rand: () => number = Math.random): Point[] {
  const steps = randomInt(6, 14, rand);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const bend = (rand() - 0.5) * Math.min(60, length * 0.25);

  const points: Point[] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    // ease-in-out：起步和收尾慢、中间快
    const eased = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
    const wobble = Math.sin(t * Math.PI) * bend;
    points.push({
      x: from.x + dx * eased + (-dy / length) * wobble,
      y: from.y + dy * eased + (dx / length) * wobble,
    });
  }
  points[points.length - 1] = { ...to };
  return points;
}

/** 上一次鼠标停在哪。新标签页里重置成随机点，避免每次都从同一坐标出发。 */
let lastMousePoint: Point | null = null;

/** 沿轨迹移动鼠标，每步之间停顿十几到几十毫秒。 */
async function mouseMove(
  cdp: CdpSession,
  sid: string,
  to: Point,
  signal?: AbortSignal,
): Promise<void> {
  const from = lastMousePoint ?? { x: randomInt(60, 1100), y: randomInt(60, 640) };
  for (const p of mousePath(from, to)) {
    if (signal?.aborted) throw new XhsDiandianError("unavailable", "已取消");
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: Math.round(p.x),
      y: Math.round(p.y),
      button: "none",
      buttons: 0,
    }, sid);
    await pause(10, 40, signal);
  }
  lastMousePoint = { ...to };
}

/** 真实鼠标点击：移动 → 按下 → 停留 → 松开；这样页面收到的点击 isTrusted 为 true。 */
async function mouseClick(
  cdp: CdpSession,
  sid: string,
  at: Point,
  signal?: AbortSignal,
): Promise<void> {
  await mouseMove(cdp, sid, at, signal);
  await pause(90, 260, signal);
  const base = { x: Math.round(at.x), y: Math.round(at.y), button: "left", clickCount: 1 };
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base, buttons: 1 }, sid);
  await pause(60, 150, signal);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base, buttons: 0 }, sid);
  await pause(120, 320, signal);
}

/** 在页面里轻轻移动一下鼠标，避免整段时间页面完全静止。 */
async function nudgeMouse(cdp: CdpSession, sid: string): Promise<void> {
  const r = await cdp.send("Runtime.evaluate", {
    expression: "({ w: innerWidth, h: innerHeight })",
    returnByValue: true,
  }, sid);
  const size = (r as any).result?.value as { w?: unknown; h?: unknown } | undefined;
  const w = Number(size?.w ?? 0);
  const h = Number(size?.h ?? 0);
  if (!w || !h) return;
  const from = lastMousePoint ?? { x: w / 2, y: h / 2 };
  await mouseMove(cdp, sid, {
    x: Math.min(w - 20, Math.max(20, from.x + randomInt(-70, 70))),
    y: Math.min(h - 20, Math.max(20, from.y + randomInt(-50, 50))),
  });
}

export interface KeyStroke {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  /** 可打印字符带 text，浏览器据此产生 keypress 和 input 事件 */
  text?: string;
}

/** 把字符翻译成键盘事件参数（笔记 ID 只会出现 0-9 和 a-f）。 */
export function keyStrokeFor(ch: string): KeyStroke {
  if (/^[A-Za-z]$/.test(ch)) {
    const upper = ch.toUpperCase();
    return { key: ch, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), text: ch };
  }
  if (/^[0-9]$/.test(ch)) {
    return { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), text: ch };
  }
  // 其它字符兜底：只带 text，浏览器照样会插入进去
  return { key: ch, code: "", windowsVirtualKeyCode: 0, text: ch };
}

const BACKSPACE_KEY: KeyStroke = { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 };
const ENTER_KEY: KeyStroke = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };

/** 按一次键：keyDown（按住几十毫秒）→ keyUp，和物理键盘的事件序列一致。 */
async function pressKey(
  cdp: CdpSession,
  sid: string,
  stroke: KeyStroke,
  signal?: AbortSignal,
): Promise<void> {
  const common = {
    key: stroke.key,
    code: stroke.code,
    windowsVirtualKeyCode: stroke.windowsVirtualKeyCode,
    nativeVirtualKeyCode: stroke.windowsVirtualKeyCode,
  };
  await cdp.send("Input.dispatchKeyEvent", {
    // 带 text 用 keyDown（会生成 keypress + input），不带 text 用 rawKeyDown
    type: stroke.text ? "keyDown" : "rawKeyDown",
    ...common,
    ...(stroke.text ? { text: stroke.text, unmodifiedText: stroke.text } : {}),
  }, sid);
  await pause(30, 110, signal);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...common }, sid);
}

export type TypeAction = { kind: "char"; ch: string } | { kind: "backspace" };

/**
 * 生成打字动作。有一定概率先敲错一个字再退格改正：
 * 真人不会一次都不错，全程零错误反而更像机器。
 */
export function planTyping(
  text: string,
  typoChance = 0.35,
  rand: () => number = Math.random,
): TypeAction[] {
  const actions: TypeAction[] = [];
  const typoAt = text.length > 3 && rand() < typoChance ? randomInt(1, text.length - 1, rand) : -1;

  let wrong: string | null = null;
  if (typoAt >= 0) {
    const pool = "0123456789abcdef".split("").filter(c => c !== text[typoAt].toLowerCase());
    wrong = pool[randomInt(0, pool.length - 1, rand)];
  }

  for (let i = 0; i < text.length; i++) {
    if (i === typoAt && wrong) actions.push({ kind: "char", ch: wrong }, { kind: "backspace" });
    actions.push({ kind: "char", ch: text[i] });
  }
  return actions;
}

/**
 * 把人打字的节奏分成一段一段：一次连着敲 3~5 个字符，中间停 0.4~1 秒再敲下一段。
 * 真人看一段抄一段就是这个节奏，而匀速一个字符一个字符地敲反而不像人。
 */
export function groupTypingActions(actions: TypeAction[], rand: () => number = Math.random): TypeAction[][] {
  const groups: TypeAction[][] = [];
  let index = 0;
  while (index < actions.length) {
    const size = randomInt(3, 5, rand);
    const group: TypeAction[] = [];
    let typed = 0;
    while (index < actions.length) {
      const action = actions[index++];
      group.push(action);
      if (action.kind === "char") {
        typed += 1;
        // 刚好敲满一段时，如果下一个动作是退格，就把“删掉 + 重打”也留在段内
        if (typed >= size && actions[index]?.kind !== "backspace") break;
        continue;
      }
      // 打错后紧跟着重打的字符，和退格算同一口气
      if (index < actions.length && actions[index].kind === "char") group.push(actions[index++]);
      break;
    }
    groups.push(group);
  }
  return groups;
}

/** 逐字敲入文本：一段 3~5 个字符连着敲，段与段之间停不到一秒（像看一段抄一段）。 */
async function typeText(
  cdp: CdpSession,
  sid: string,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  const groups = groupTypingActions(planTyping(text));

  for (let g = 0; g < groups.length; g += 1) {
    for (const action of groups[g]) {
      if (action.kind === "backspace") {
        // 发现打错了：先愣一下再删，删完再重打
        await pause(200, 450, signal);
        await pressKey(cdp, sid, BACKSPACE_KEY, signal);
        await pause(160, 380, signal);
        continue;
      }
      await pressKey(cdp, sid, keyStrokeFor(action.ch), signal);
      // 同一段里前后两个字之间的间隔很短（手指连着敲）
      await pause(45, 110, signal);
    }
    // 最后一段打完就直接回车了，不用再等
    if (g < groups.length - 1) await pause(400, 1000, signal);
  }
}

/** 取元素中心坐标；元素不存在或不可见时返回 null。 */
async function elementCenter(
  cdp: CdpSession,
  sid: string,
  expression: string,
): Promise<Point | null> {
  const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true }, sid);
  const v = (r as any).result?.value as { x?: unknown; y?: unknown } | null;
  if (!v || typeof v.x !== "number" || typeof v.y !== "number") return null;
  return { x: v.x, y: v.y };
}

/** 侧边栏「新对话」按钮的查找逻辑（折叠、展开两种状态都覆盖）。 */
const NEW_CHAT_FINDER = `
  const visible = n => n.getClientRects().length > 0;
  // 1) 优先按 aria-label 找（折叠和展开状态都适用）
  let target = [...document.querySelectorAll('[aria-label]')]
    .filter(n => /新对话|新建对话/.test(n.getAttribute('aria-label') || ''))
    .filter(visible)
    .pop();
  // 2) 退一步按文字找（展开后的那个带文字的按钮）
  if (!target) {
    const hits = [...document.querySelectorAll('button, [role="button"], a, div, span')]
      .filter(n => (n.textContent ?? '').trim() === '新对话')
      .filter(visible);
    target = hits.filter(n => ![...n.children].some(c => (c.textContent ?? '').trim() === '新对话')).pop()
      ?? hits.pop();
  }
  // 3) 再退一步：那个铅笔图标本身
  if (!target) {
    target = document.querySelector('.xhs-ai-history-new-icon')?.closest('button') ?? null;
  }
`;

/** 输入框查找逻辑。 */
const INPUT_FINDER = `
  const ta = [...document.querySelectorAll('textarea')].find(t =>
    t.getClientRects().length > 0 && !t.disabled && !t.readOnly);
`;

/** 输入框当前内容（不是输入框时返回 null）。 */
async function readInputValue(cdp: CdpSession, sid: string): Promise<string | null> {
  const r = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const el = document.activeElement;
      return el && el.tagName === 'TEXTAREA' ? el.value : null;
    })()`,
    returnByValue: true,
  }, sid);
  return ((r as any).result?.value ?? null) as string | null;
}

/** 兜底：受控组件不认按键时，直接写 value 再派发 input 事件。 */
async function setInputValue(cdp: CdpSession, sid: string, text: string): Promise<void> {
  await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      ${INPUT_FINDER}
      if (!ta) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(ta, ${JSON.stringify(text)});
      else ta.value = ${JSON.stringify(text)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      return true;
    })()`,
    returnByValue: true,
  }, sid);
}

/** 用鼠标点一下输入框（真人也是先点进去），点不到再退回 focus()。 */
async function focusInput(
  cdp: CdpSession,
  sid: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (diandianHumanizeEnabled()) {
    const point = await elementCenter(cdp, sid, `(() => {
      ${INPUT_FINDER}
      if (!ta) return null;
      ta.scrollIntoView({ block: 'center' });
      const r = ta.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (point) {
      await mouseClick(cdp, sid, point, signal);
      if (await isInputFocused(cdp, sid)) return true;
    }
  }

  const r = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      if (document.activeElement?.tagName === 'TEXTAREA') return true;
      ${INPUT_FINDER}
      if (!ta) return false;
      ta.focus();
      return true;
    })()`,
    returnByValue: true,
  }, sid);
  return (r as any).result?.value === true;
}

/** 当前焦点是不是落在输入框里。 */
async function isInputFocused(cdp: CdpSession, sid: string): Promise<boolean> {
  const r = await cdp
    .send("Runtime.evaluate", {
      expression: "document.activeElement?.tagName === 'TEXTAREA'",
      returnByValue: true,
    }, sid)
    .catch(() => null);
  return (r as any)?.result?.value === true;
}

/**
 * 在页面加载前注入：抹掉自动化留下的痕迹。
 *
 * 只动 navigator.webdriver 一项，其它指纹（显卡、字体、插件、语言）一律保持真实值：
 * 假指纹和真实环境对不上时，比不伪装更容易被识别。
 */
export function buildDiandianStealthScript(): string {
  return `(() => {
  if (!globalThis.navigator) return;
  const original = Function.prototype.toString;
  const faked = new WeakMap();
  const mark = (fn, text) => { faked.set(fn, text); return fn; };

  // 1) navigator.webdriver：自动化时是 true，正常浏览器里是 false
  try {
    const desc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver');
    if (desc && desc.get) {
      const getter = mark(function webdriver() { return false; },
        'function get webdriver() { [native code] }');
      Object.defineProperty(Navigator.prototype, 'webdriver', { ...desc, get: getter });
    }
  } catch (e) { /* 页面自己改过就不硬碰 */ }

  // 2) 上面换掉的函数在 toString 时仍然显示成浏览器原生函数
  try {
    Function.prototype.toString = new Proxy(original, {
      apply(target, thisArg, args) {
        const text = faked.get(thisArg);
        if (text) return text;
        return Reflect.apply(target, thisArg, args);
      },
    });
  } catch (e) { /* 改不了就算了，不影响提问 */ }
})();`;
}

// ── Chrome 路径 ───────────────────────────────────────────

function chromeCandidates(): string[] {
  const candidates: Array<string | undefined> = [
    process.env.VIDEO_MCP_CHROME_PATH,
    process.env.ProgramFiles
      ? path.join(process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe")
      : undefined,
    process.env["ProgramFiles(x86)"]
      ? path.join(process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe")
      : undefined,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
      : undefined,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.filter((v): v is string => Boolean(v));
}

async function findChrome(): Promise<string> {
  for (const c of chromeCandidates()) {
    try { await fs.access(c); return c; } catch { /* next */ }
  }
  throw new XhsDiandianError("unavailable", "找不到 Chrome/Chromium。请安装 Chrome，或用 VIDEO_MCP_CHROME_PATH 指定路径。");
}

// ── CDP 连接 ──────────────────────────────────────────────

interface CdpSession {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function connectCdp(port: number): Promise<CdpSession> {
  const { default: WebSocket } = await import("ws");
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  const info = await res.json() as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();

  ws.on("message", (data: Buffer) => {
    const msg = JSON.parse(data.toString());
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result ?? {});
    }
  });

  return {
    send(method, params = {}, sessionId) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      });
    },
    async close() {
      // 连接已断时还在等的请求直接报错，不能挂住调用方
      for (const [, p] of pending) p.reject(new Error("CDP 连接已关闭"));
      pending.clear();
      ws.removeAllListeners("message");
      ws.close();
    },
  };
}

// ── 连接已有 Chrome ───────────────────────────────────────

interface ManagedBrowser {
  cdp: CdpSession;
  dispose(): Promise<void>;
}

/** 验证某个端口确实是 Chrome 调试端口。 */
async function isChromeDebugPort(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const info = await res.json() as { webSocketDebuggerUrl?: string };
    return typeof info.webSocketDebuggerUrl === "string" && info.webSocketDebuggerUrl.startsWith("ws");
  } catch {
    return false;
  }
}

/** 找用户日常 Chrome 的调试端口：显式 URL → 常见端口探测 → DevToolsActivePort 文件。 */
async function findExistingChromeCdp(): Promise<{ port: number; wsPath?: string }> {
  const explicit = process.env.VIDEO_MCP_CHROME_CDP_URL?.trim();
  if (explicit) {
    const m = explicit.match(/^ws:\/\/127\.0\.0\.1:(\d+)(\/.*)?$/);
    if (m) return { port: Number(m[1]), wsPath: m[2] };
  }

  // 先探测项目文档推荐的调试端口：比乱读 DevToolsActivePort 可靠
  for (const port of [9222, 9223, 9333]) {
    if (await isChromeDebugPort(port)) return { port };
  }

  // 再试 DevToolsActivePort（读到后必须验证，否则可能是残留文件或别的服务）
  const home = os.homedir();
  const candidates = [
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data", "DevToolsActivePort")
      : undefined,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome-Debug", "DevToolsActivePort")
      : undefined,
    path.join(home, "Library", "Application Support", "Google", "Chrome", "DevToolsActivePort"),
    path.join(home, ".config", "google-chrome", "DevToolsActivePort"),
    path.join(home, ".config", "chromium", "DevToolsActivePort"),
  ].filter((v): v is string => Boolean(v));

  for (const file of candidates) {
    try {
      const [portLine] = (await fs.readFile(file, "utf8")).trim().split(/\r?\n/);
      const port = Number(portLine);
      if (Number.isInteger(port) && port > 0 && (await isChromeDebugPort(port))) return { port };
    } catch {
      // 换下一个候选路径
    }
  }

  let chromePath = "chrome";
  try {
    chromePath = await findChrome();
  } catch { /* 找不到就写通用命令 */ }
  throw new XhsDiandianError(
    "login_expired",
    "没找到可连接的 Chrome 调试端口（已试 9222 / 9223 / 9333）。\n" +
      "先完全退出 Chrome，再用下面的命令启动一个带调试端口的实例：\n" +
      `  "${chromePath}" --remote-debugging-port=9222\n` +
      "（想用独立身份、不碰日常 Chrome，再加 --user-data-dir=\"$env:LOCALAPPDATA\\Google\\Chrome-Debug\"）\n" +
      "启动后在那个窗口里登录小红书，再重新调用本工具。",
  );
}

/** 连接已开启调试端口的 Chrome，只关自己开的标签页，不动浏览器进程。 */
async function launchExistingChrome(signal?: AbortSignal): Promise<ManagedBrowser> {
  const { port } = await findExistingChromeCdp();
  if (signal?.aborted) throw new XhsDiandianError("unavailable", "已取消");
  const cdp = await connectCdp(port).catch((e: unknown) => {
    throw new XhsDiandianError(
      "login_expired",
      `连不上本机 Chrome 的调试端口 ${port}（${e instanceof Error ? e.message : String(e)}）。` +
        "请确认 Chrome 是用 --remote-debugging-port 启动的。",
    );
  });
  return {
    cdp,
    async dispose() {
      await cdp.close();
    },
  };
}

// ── 启动自有 Chrome（profile 模式） ─────────────────────

/** 已启动的浏览器进程，进程退出时统一清理，避免留下孤儿 Chrome。 */
const ownedChromes = new Set<ChildProcess>();

process.once("exit", () => {
  for (const child of ownedChromes) killTree(child);
});

/** 等子进程退出，超时返回 false。 */
function waitChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

function killTree(child: ChildProcess): void {
  if (!child.pid || child.killed) return;
  if (process.platform === "win32") {
    // Chrome 会派生一堆子进程，只杀主进程会留下残壳
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    }).on("error", () => {});
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // 已经退出了
  }
}

/** 读 <profile>/DevToolsActivePort 拿端口；文件是上次残留就返回 null。 */
async function readDevToolsPort(profileDir: string): Promise<number | null> {
  try {
    const [portLine] = (await fs.readFile(path.join(profileDir, "DevToolsActivePort"), "utf8"))
      .trim()
      .split(/\r?\n/);
    const port = Number(portLine);
    if (!Number.isInteger(port) || port <= 0) return null;
    return (await isChromeDebugPort(port)) ? port : null;
  } catch {
    return null;
  }
}

/** 等 Chrome 写出 DevToolsActivePort（新启动实例，最多 25 秒）。 */
async function waitForDevToolsPort(
  profileDir: string,
  child: ChildProcess,
  signal?: AbortSignal,
): Promise<number> {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      killTree(child);
      throw new XhsDiandianError("unavailable", "已取消");
    }
    const port = await readDevToolsPort(profileDir);
    if (port) return port;
    await new Promise(r => setTimeout(r, 300));
  }
  killTree(child);
  throw new XhsDiandianError(
    "unavailable",
    `Chrome 启动了但没打开调试端口（等待 25 秒）。\n数据目录：${profileDir}\n` +
      "如果这个目录的 Chrome 已经在运行，请先把它完全关闭再重试。",
  );
}

/**
 * 启动程序专用的 Chrome：独立 profile，登录信息留在专用目录里，所以只需要登录一次。
 * 用完关掉浏览器进程，但目录保留。
 */
async function launchOwnChrome(signal?: AbortSignal): Promise<ManagedBrowser> {
  const profileDir = xhsDiandianProfileDir();
  await fs.mkdir(profileDir, { recursive: true });

  // 上次可能没关干净：已有实例在跑就直接接管，免得同一 profile 二次启动随即退出
  const alive = await readDevToolsPort(profileDir);
  if (alive) {
    const reused = await connectCdp(alive).catch(() => null);
    if (reused) {
      // 不是本次启动的，不动它的进程
      return { cdp: reused, async dispose() { await reused.close(); } };
    }
  }

  // 清掉上次留下的端口文件，否则可能读到旧端口
  await fs.rm(path.join(profileDir, "DevToolsActivePort"), { force: true });

  const exe = await findChrome();
  if (signal?.aborted) throw new XhsDiandianError("unavailable", "已取消");

  const child = spawn(exe, chromeLaunchArgs(profileDir), {
    stdio: "ignore",
    windowsHide: false,
  });
  ownedChromes.add(child);
  child.once("exit", () => ownedChromes.delete(child));

  const port = await waitForDevToolsPort(profileDir, child, signal);
  const cdp = await connectCdp(port).catch((e: unknown) => {
    throw new XhsDiandianError(
      "unavailable",
      `Chrome 已启动但连不上调试端口 ${port}（${e instanceof Error ? e.message : String(e)}）。`,
    );
  });

  return {
    cdp,
    async dispose() {
      const exited = await closeBrowserGracefully(cdp, child);
      if (!exited) killTree(child);
      await cdp.close().catch(() => {});
      ownedChromes.delete(child);
    },
  };
}

/** 优雅关闭浏览器：让 Chrome 自己把登录 Cookie 写进 profile，直接强杀会丢登录态。 */
async function closeBrowserGracefully(cdp: CdpSession, child: ChildProcess): Promise<boolean> {
  // Browser.close 会直接断连接，所以只发不等
  cdp.send("Browser.close", {}).catch(() => {});
  const exited = await waitChildExit(child, 6000);
  if (exited) return true;
  // 退一步：关掉窗口也可能退出
  cdp.send("Browser.close", {}).catch(() => {});
  return waitChildExit(child, 2000);
}

/** 按当前模式拿一个可用的浏览器。 */
async function launchBrowser(signal?: AbortSignal): Promise<ManagedBrowser> {
  return diandianBrowserMode() === "cdp" ? launchExistingChrome(signal) : launchOwnChrome(signal);
}

// ── 新对话 ────────────────────────────────────────────────

/** 当前对话里有几轮问答（0 表示空白的新对话）。 */
async function roundCount(cdp: CdpSession, sid: string): Promise<number> {
  const r = await cdp.send("Runtime.evaluate", {
    expression: "document.querySelectorAll('.chat-container .round-item').length",
    returnByValue: true,
  }, sid);
  return Number((r as any).result?.value ?? -1);
}

/** 点一次“新对话”按钮，点中返回 true。 */
async function clickNewChat(cdp: CdpSession, sid: string): Promise<boolean> {
  // 调试开关关掉时退回页面内点击（isTrusted 为 false，只用于排查页面结构）
  if (!diandianHumanizeEnabled()) {
    const r = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        ${NEW_CHAT_FINDER}
        if (!target) return false;
        target.click();
        return true;
      })()`,
      returnByValue: true,
    }, sid);
    return (r as any).result?.value === true;
  }

  // 先量出按钮中心，再发真实鼠标事件
  const point = await elementCenter(cdp, sid, `(() => {
    ${NEW_CHAT_FINDER}
    if (!target) return null;
    const r = target.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!point) return false;
  await mouseClick(cdp, sid, point);
  return true;
}

/**
 * 确保是从一个空白的新对话开始提问。
 *
 * 在旧对话上直接追发笔记 ID 是不行的：点点会把新 ID 当成上一轮的追问，
 * 回答也会混入上一个作品的内容。所以必须真的清空。
 */
async function startNewChat(cdp: CdpSession, sid: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await roundCount(cdp, sid) === 0) return;

    if (attempt > 0) await gotoAiChat(cdp, sid);
    const clicked = await clickNewChat(cdp, sid);
    if (clicked) {
      await pause(900, 1900);
      if (await roundCount(cdp, sid) === 0) return;
    } else {
      // 没找到按钮：刷新页面再试
      await gotoAiChat(cdp, sid);
      if (await roundCount(cdp, sid) === 0) return;
    }
  }

  throw new XhsDiandianError(
    "unavailable",
    "没能开出一个空白的新对话（页面上还有历史对话）。请在那个 Chrome 里手动点一下“新对话”，再重试。",
  );
}

// ── 核心：发送笔记 ID 并读取回答 ──────────────────────────

export interface DiandianSummaryResult {
  text: string;
  source: "diandian";
}

/**
 * 同一个 Chrome profile 只能有一个浏览器、一个「新对话」按钮，
 * 所以点点请求排队执行，避免两个调用互相把对方的对话清掉。
 */
let diandianQueue: Promise<unknown> = Promise.resolve();

export async function fetchDiandianSummary(
  noteId: string,
  options?: { signal?: AbortSignal; onLoginWait?: (message: string) => void },
): Promise<DiandianSummaryResult> {
  // 前一个请求无论成功还是失败，都让后面的继续
  const run = diandianQueue.then(
    () => fetchDiandianSummarySerial(noteId, options),
    () => fetchDiandianSummarySerial(noteId, options),
  );
  diandianQueue = run.catch(() => {});
  return run;
}

async function fetchDiandianSummarySerial(
  noteId: string,
  options?: { signal?: AbortSignal; onLoginWait?: (message: string) => void },
): Promise<DiandianSummaryResult> {
  // 连续失败后先停手：越失败越自动重试，比偶尔失败更像脚本
  await assertDiandianBreakerClosed();

  // 两次真实提问之间至少隔一会儿，别像连点
  await waitDiandianInterval(options?.signal);

  try {
    const result = await askDiandian(noteId, options);
    await recordDiandianSuccess();
    return result;
  } catch (e) {
    // 登录过期是用户该处理的事；用户主动取消也不算平台异常
    if (e instanceof XhsDiandianError && !/已取消/.test(e.message)) {
      await recordDiandianFailure(e.kind, e.message);
    }
    throw e;
  } finally {
    noteDiandianAsk();
  }
}

async function askDiandian(
  noteId: string,
  options?: { signal?: AbortSignal; onLoginWait?: (message: string) => void },
): Promise<DiandianSummaryResult> {
  const signal = options?.signal;
  const mode = diandianBrowserMode();
  const browser = await launchBrowser(signal);

  try {
    const { cdp } = browser;

    // 先开 about:blank，等伪装脚本挂上去再导航：
    // 如果直接开 ai_chat，脚本会赶不上第一次加载，页面第一眼就看得到真实痕迹。
    lastMousePoint = null;
    const { targetId: rawTargetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const targetId = rawTargetId as string;
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sid = sessionId as string;

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: buildDiandianStealthScript(),
      runImmediately: true,
    }, sid).catch(() => { /* cdp 模式下个别版本不支持，不影响主流程 */ });

    await cdp.send("Page.navigate", { url: "https://www.xiaohongshu.com/ai_chat" }, sid);
    await waitReady(cdp, sid, 20000);
    await pause(1200, 2600, signal);

    // 检查是否已登录；未登录则原地等用户登录（不新建标签页）
    const loggedInSid = await ensureLoggedIn(cdp, sid, mode, options?.onLoginWait, signal);

    // 必须从空白的新对话开始：在旧对话上追发会被当成追问
    await startNewChat(cdp, loggedInSid);

    // 用鼠标点进输入框（相当于人先把光标点进输入框），点不中再退回 focus()
    await focusInput(cdp, loggedInSid, signal);

    if (diandianHumanizeEnabled()) {
      // 逐字敲：每个字符都产生完整的 keydown → keypress → beforeinput → input → keyup
      await typeText(cdp, loggedInSid, noteId, signal);
    } else {
      // 调试模式：一次性插入，不产生按键事件（只用于排查页面结构）
      await cdp.send("Input.insertText", { text: noteId }, loggedInSid);
      await pause(300, 600, signal);
    }

    // 确认内容确实对上了；不对就补一次，仍不对就不发
    let typed = await readInputValue(cdp, loggedInSid);
    if (typed !== noteId) {
      // 走到这里说明逐字敲没生效（比如页面换了输入控件），补一次直接赋值保证还能提问，
      // 但打到 stderr，不让它静默地一直跑旧路径。
      process.stderr.write(`[diandian] 逐字输入未生效（实际：${typed ?? "空"}），已退回直接赋值\n`);
      await setInputValue(cdp, loggedInSid, noteId);
      await pause(150, 400, signal);
      typed = await readInputValue(cdp, loggedInSid);
    }
    if (typed !== noteId) {
      throw new XhsDiandianError(
        "parse_error",
        `输入框里的内容不是预期的笔记 ID（实际：${typed ?? "空"}），已停止发送，避免把错误内容发出去。`,
      );
    }

    // 发送前像人一样确认一下再回车
    await pause(400, 1100, signal);
    await pressKey(cdp, loggedInSid, ENTER_KEY, signal);

    // 等待回答完成（轮询检查 ai-message-finished）
    const answer = await waitForAnswer(cdp, loggedInSid, noteId, signal);
    // 只关自己开的这个标签页，不动用户其它标签和浏览器进程
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    return { text: answer, source: "diandian" };
  } finally {
    await browser.dispose();
  }
}

async function waitForAnswer(
  cdp: CdpSession,
  sid: string,
  noteId: string,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + 60000; // 最多等 60 秒
  let lastText = "";
  let stableCount = 0;
  let pollCount = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new XhsDiandianError("unavailable", "已取消");
    // 轮询间隔带抖动：固定 2000ms 的节奏本身就好认
    await pause(1600, 2600, signal);
    pollCount++;

    // 页面几十秒完全静止也反常：隔几轮让鼠标轻微移动一下
    if (pollCount % 4 === 0) {
      await nudgeMouse(cdp, sid).catch(() => { /* 动不了不影响取答案 */ });
    }

    const result = await cdp.send("Runtime.evaluate", {
      expression: `
        (() => {
          const rounds = document.querySelectorAll('.chat-container .round-item');
          for (const round of rounds) {
            const userMsg = round.querySelector('.user-message__text');
            if (!userMsg || userMsg.textContent?.trim() !== ${JSON.stringify(noteId)}) continue;
            const aiMsg = round.querySelector('.ai-message');
            if (!aiMsg) return { status: 'waiting' };
            const finished = aiMsg.classList.contains('ai-message-finished');
            const mdBlock = aiMsg.querySelector('.markdown-block');
            const text = mdBlock?.textContent?.trim() ?? '';
            return { status: finished ? 'done' : 'generating', text };
          }
          return { status: 'not_found' };
        })()
      `,
      returnByValue: true,
    }, sid);

    const val = (result as any).result?.value;
    if (!val) continue;

    if (val.status === "done" && val.text) {
      // 稳定检查：连续两次文本一致
      if (val.text === lastText) {
        stableCount++;
        if (stableCount >= 1) return val.text;
      } else {
        lastText = val.text;
        stableCount = 0;
      }
    } else if (val.status === "generating") {
      lastText = val.text ?? "";
      stableCount = 0;
    }
  }

  if (lastText) return lastText; // 超时但有部分内容
  throw new XhsDiandianError("timeout", "点点回答超时（60 秒）。");
}

// ── 登录检测与扫码等待 ────────────────────────────────────

/** 读 web_session 的值（用来判断是不是换了一个登录会话，不保存不导出）。 */
async function sessionCookieValue(cdp: CdpSession, sid: string): Promise<string | null> {
  try {
    const result = await cdp.send("Network.getCookies", { urls: ["https://www.xiaohongshu.com"] }, sid);
    const cookies = ((result as any).cookies ?? []) as Array<{ name?: string; value?: string }>;
    return cookies.find(c => c.name === "web_session")?.value ?? null;
  } catch {
    return null;
  }
}

/** 当前页面是不是已经可以提问的 ai_chat（有可见可编辑输入框）。 */
async function isChatReady(cdp: CdpSession, sid: string): Promise<boolean> {
  try {
    const r = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        if (!location.pathname.includes('ai_chat')) return false;
        return [...document.querySelectorAll('textarea')].some(t =>
          t.getClientRects().length > 0 &&
          t.getBoundingClientRect().width > 0 &&
          !t.disabled && !t.readOnly
        );
      })()`,
      returnByValue: true,
    }, sid);
    return (r as any).result?.value === true;
  } catch {
    return false;
  }
}

/** 当前页面还在不在 ai_chat（登录流程可能把页面带走）。 */
async function isOnAiChat(cdp: CdpSession, sid: string): Promise<boolean> {
  try {
    const r = await cdp.send("Runtime.evaluate", {
      expression: "location.pathname.includes('ai_chat')",
      returnByValue: true,
    }, sid);
    return (r as any).result?.value === true;
  } catch {
    return false;
  }
}

/** 等页面加载完（readyState），最多等 timeoutMs。 */
async function waitReady(cdp: CdpSession, sid: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await cdp.send("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      }, sid);
      if ((r as any).result?.value === "complete") return;
    } catch { /* 导航中，继续等 */ }
    await new Promise(r => setTimeout(r, 500));
  }
}

/** 导航到 ai_chat 并等加载。 */
async function gotoAiChat(cdp: CdpSession, sid: string): Promise<void> {
  await cdp.send("Page.navigate", { url: "https://www.xiaohongshu.com/ai_chat" }, sid);
  await waitReady(cdp, sid, 20000);
  await new Promise(r => setTimeout(r, 1500));
}

/** 窗口移回屏幕内时的位置与大小：放在屏幕中间偏上，扫码时不用找。 */
const ON_SCREEN_BOUNDS = { left: 80, top: 60, width: 1280, height: 860 };

/**
 * 把浏览器窗口移到屏幕内或屏幕外。
 * Browser 域是浏览器级命令，不能带 sessionId；失败一律忽略（cdp 模式用的是别人的浏览器，
 * 某些平台也不支持窗口控制），不该因为移窗口失败就中断提问。
 */
async function setWindowOnScreen(cdp: CdpSession, onScreen: boolean): Promise<boolean> {
  try {
    // 无参调用会报 "No web contents in the target"，必须先拿一个页面 targetId
    const listed = await cdp.send("Target.getTargets");
    const pages = (listed.targetInfos ?? []) as Array<{ targetId?: string; type?: string; url?: string }>;
    const page = pages.find((t) => t.type === "page" && t.url?.includes("ai_chat")) ?? pages.find((t) => t.type === "page");
    if (!page?.targetId) return false;

    const replied = await cdp.send("Browser.getWindowForTarget", { targetId: page.targetId });
    const windowId = replied.windowId;
    if (typeof windowId !== "number") return false;
    const bounds = onScreen
      ? { ...ON_SCREEN_BOUNDS, windowState: "normal" }
      : { left: -32000, top: -32000, width: 1280, height: 860, windowState: "normal" };
    await cdp.send("Browser.setWindowBounds", { windowId, bounds });
    return true;
  } catch {
    return false;
  }
}

/**
 * 确认可以提问；不能提问时就地等用户登录，不新建标签页（避免页面来回跳）。
 *
 * 判断依据是“页面能不能真的提问”（ai_chat 上有可编辑输入框），而不是 cookie 存不存在：
 * 未登录时小红书也会给游客发 web_session，光看 cookie 会把未登录当成已登录。
 * 只有在检测到登录会话真的换了（或超过 30 秒还没动静）时，才回到 ai_chat 一次，
 * 平时不动页面，不干扰用户扫码。
 *
 * 返回可用的 sessionId。
 */
async function ensureLoggedIn(
  cdp: CdpSession,
  sid: string,
  mode: DiandianBrowserMode,
  onLoginWait?: (message: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  // 先给页面一点渲染时间：单页应用的 DOM ready 比“真的能提问”早得多。
  // 已登录时页面也可能加载得很慢（实测有一次 15 秒后才出现输入框），
  // 所以这段时间只安静等待，不弹“请扫码登录”，避免拖着用户白等明明已登录的页面。
  const readyDeadline = Date.now() + 20_000;
  while (Date.now() < readyDeadline) {
    if (await isChatReady(cdp, sid)) return sid;
    if (signal?.aborted) throw new XhsDiandianError("unavailable", "已取消");
    await pause(500, 900, signal);
  }

  // 窗口默认在屏幕外，这时候要用户看着窗口登录，先把它移回屏幕内
  if (mode === "profile" && !diandianShowWindow()) {
    await setWindowOnScreen(cdp, true);
  }

  const initialSession = await sessionCookieValue(cdp, sid);
  const startedAt = Date.now();

  // 有登录会话但页面迟迟不就绪：多半只是加载慢，提示不要说得像没登录；
  // 没有任何会话才是真需要扫码。
  onLoginWait?.(
    initialSession
      ? "点点页面还在加载，正在继续等待（如果窗口里提示登录，请扫码，最多再等 120 秒）"
      : mode === "profile"
        ? "小红书未登录：请在刚弹出的 Chrome 窗口里扫码登录，登录后自动继续（最多等 120 秒）"
        : "小红书未登录：请在你启动的那个 Chrome 窗口里登录，登录后自动继续（最多等 120 秒）",
  );

  const deadline = startedAt + 120_000;
  let nudged = false;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new XhsDiandianError("unavailable", "已取消");
    await new Promise(r => setTimeout(r, 2000));

    if (await isChatReady(cdp, sid)) return sid;

    const session = await sessionCookieValue(cdp, sid);
    const sessionChanged = session !== null && session !== initialSession;
    const needNudge = !nudged && !sessionChanged && Date.now() - startedAt > 30_000;

    if (sessionChanged || needNudge) {
      nudged = true;
      // 登录已完成或用户已在另一页操作完：回到 ai_chat 继续
      if (!(await isOnAiChat(cdp, sid))) await gotoAiChat(cdp, sid);
      if (await isChatReady(cdp, sid)) return sid;
    }
  }

  throw new XhsDiandianError(
    "login_expired",
    "等待登录超时（120 秒）。请先登录小红书，再重新调用。",
  );
}
