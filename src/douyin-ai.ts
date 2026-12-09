import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VideoMcpError, type VideoRef } from "./types.js";

/**
 * 抖音官方 AI 总结（flower/stream）。
 *
 * 这个接口强制校验 a_bogus，而 a_bogus 由抖音页面里的安全 SDK 在发请求时自动补上。
 * 因此这里不移植签名算法，而是通过 CDP 打开抖音页面，在页面里用 fetch 发请求：
 * 页面 SDK 会自动签名。默认启动一个隐藏的无头 Chrome 游客实例，不弹窗口、不碰登录态；
 * 只有显式选择登录模式时，才连接用户已经登录的 Chrome。
 */

const READY_TIMEOUT_MS = 25_000;
const GUEST_READY_TIMEOUT_MS = 18_000;
const REQUEST_TIMEOUT_MS = 150_000;
const GUEST_REQUEST_TIMEOUT_MS = 75_000;

export type DouyinAiMode = "guest" | "account";

export interface DouyinAiResult {
  text: string;
  conversationId?: string;
  searchId?: string;
  /** guest = 托管无头游客 Chrome；account = 已登录的 Chrome 配置 */
  mode: DouyinAiMode;
}

export interface ParsedFlowerSse {
  /** 最终累计正文；接口用 updateDataModel 的 /content 覆盖式更新 */
  text: string;
  conversationId?: string;
  searchId?: string;
  /** 统计字段，便于排查流结构变化 */
  events: number;
  cards: number;
}

interface PageFetchResult {
  status: number;
  contentType: string | null;
  body: string;
  error?: string;
}

interface CdpTargetInfo {
  targetId: string;
  type: string;
  url: string;
  /** 无痕/隔离上下文才有；默认（已登录）窗口没有这个字段 */
  browserContextId?: string;
}

interface PendingCommand {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 极简 CDP 客户端：只用到 Target / Runtime 两类命令。 */
class CdpConnection {
  private readonly pending = new Map<number, PendingCommand>();
  private seq = 0;
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (event) => {
      let message: {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id === undefined) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(`CDP ${pending.method}: ${message.error.message ?? "unknown error"}`));
      } else {
        pending.resolve(message.result);
      }
    };
    ws.onclose = () => this.failAll(new Error("CDP 连接已关闭"));
    ws.onerror = () => this.failAll(new Error("CDP 连接出错"));
  }

  static async open(url: string, timeoutMs = 8_000): Promise<CdpConnection> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`连接 Chrome 调试端口超时：${url}`));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`无法连接 Chrome 调试端口：${url}`));
      };
    });
    return new CdpConnection(ws);
  }

  send<T>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("CDP 连接已关闭"));
    const id = ++this.seq;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("CDP 连接已关闭"));
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }

  private failAll(error: Error): void {
    if (this.closed && this.pending.size === 0) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

async function evaluate<T>(
  cdp: CdpConnection,
  sessionId: string,
  expression: string,
  timeoutMs: number,
): Promise<T> {
  const response = await cdp.send<{
    result?: { value?: T };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
    timeoutMs,
  );
  if (response.exceptionDetails) {
    throw new Error(
      response.exceptionDetails.exception?.description ??
        response.exceptionDetails.text ??
        "抖音页面脚本执行失败",
    );
  }
  return response.result?.value as T;
}

interface ManagedChrome {
  url: string;
  dispose: () => Promise<void>;
}

interface BrowserSession {
  cdp: CdpConnection;
  dispose: () => Promise<void>;
}

/** 进程异常退出时兜底清理；正常路径由 dispose() 负责。 */
const managedChromeProcesses = new Set<ChildProcess>();
process.once("exit", () => {
  for (const child of managedChromeProcesses) {
    if (!child.pid) continue;
    if (process.platform === "win32") {
      try {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // 进程可能已经退出
      }
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // 进程组可能已经退出
      }
    }
  }
});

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
  return candidates.filter((value): value is string => Boolean(value));
}

async function findChromeExecutable(): Promise<string> {
  for (const candidate of chromeCandidates()) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // 换下一个候选路径
    }
  }
  throw new VideoMcpError(
    "找不到 Chrome/Chromium。请安装 Chrome，或用 VIDEO_MCP_CHROME_PATH 指定可执行文件路径。",
    "DOUYIN_AI_UNAVAILABLE",
  );
}

async function killChrome(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (result.status !== 0) {
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程可能已经退出
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程可能已经退出
      }
    }
  }

  const deadline = Date.now() + 2_000;
  while (child.exitCode === null && Date.now() < deadline) await sleep(100);
}

/**
 * 启动一个独立的无头 Chrome 游客实例：临时 profile、随机调试端口、不登录。
 * 因为不碰用户现有的 Chrome 会话，所以不会触发 Chrome 的“允许远程调试”授权弹窗。
 */
async function launchManagedChrome(): Promise<ManagedChrome> {
  const executable = await findChromeExecutable();
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "jianwen-chrome-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--window-size=1280,800",
    "--mute-audio",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--disable-blink-features=AutomationControlled",
    "about:blank",
  ];
  const child = spawn(executable, args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  managedChromeProcesses.add(child);
  child.once("exit", () => managedChromeProcesses.delete(child));
  child.once("error", () => managedChromeProcesses.delete(child));

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  child.once("error", () => {
    exited = true;
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr = (stderr + String(chunk)).slice(-2_000);
  });

  const portFile = path.join(profileDir, "DevToolsActivePort");
  let port = "";
  let wsPath = "";
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (exited) break;
    try {
      const [candidatePort, candidatePath] = (await fs.readFile(portFile, "utf8"))
        .trim()
        .split(/\r?\n/);
      if (candidatePort && candidatePath) {
        port = candidatePort.trim();
        wsPath = candidatePath.trim();
        break;
      }
    } catch {
      // 文件还没写好
    }
    await sleep(200);
  }

  if (!port || !wsPath) {
    await killChrome(child);
    await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    const detail = stderr.trim() ? `：${stderr.trim().slice(0, 300)}` : "";
    throw new VideoMcpError(`后台无头 Chrome 启动失败${detail}`, "DOUYIN_AI_UNAVAILABLE");
  }

  let disposed = false;
  return {
    url: `ws://127.0.0.1:${port}${wsPath}`,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      await killChrome(child);
      managedChromeProcesses.delete(child);
      await fs
        .rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(() => undefined);
    },
  };
}

/** 登录模式：连接用户已经登录的 Chrome，可能触发 Chrome 的远程调试授权。 */
async function findExistingDebuggerUrl(): Promise<string> {
  const explicit = process.env.VIDEO_MCP_CHROME_CDP_URL?.trim();
  if (explicit) return explicit;

  const home = os.homedir();
  const candidates = [
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data", "DevToolsActivePort")
      : undefined,
    path.join(home, "Library", "Application Support", "Google", "Chrome", "DevToolsActivePort"),
    path.join(home, ".config", "google-chrome", "DevToolsActivePort"),
    path.join(home, ".config", "chromium", "DevToolsActivePort"),
  ].filter((value): value is string => Boolean(value));

  for (const file of candidates) {
    try {
      const [port, wsPath] = (await fs.readFile(file, "utf8")).trim().split(/\r?\n/);
      if (port && wsPath) return `ws://127.0.0.1:${port}${wsPath}`;
    } catch {
      // 换下一个候选路径
    }
  }

  throw new VideoMcpError(
    "登录模式需要连接已开启远程调试的 Chrome，但没找到调试端口。默认游客模式不需要登录；" +
      "如果确实要用登录态，请用 VIDEO_MCP_CHROME_CDP_URL 指定 ws:// 地址。",
    "DOUYIN_AI_UNAVAILABLE",
  );
}

async function openGuestBrowser(): Promise<BrowserSession> {
  const explicit = process.env.VIDEO_MCP_CHROME_CDP_URL?.trim();
  if (explicit) {
    const cdp = await CdpConnection.open(explicit);
    return { cdp, dispose: async () => cdp.close() };
  }

  const managed = await launchManagedChrome();
  try {
    const cdp = await CdpConnection.open(managed.url);
    return {
      cdp,
      dispose: async () => {
        cdp.close();
        await managed.dispose();
      },
    };
  } catch (error) {
    await managed.dispose();
    throw error;
  }
}

async function openAccountBrowser(): Promise<BrowserSession> {
  const cdp = await CdpConnection.open(await findExistingDebuggerUrl());
  return { cdp, dispose: async () => cdp.close() };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function attachDouyinPage(
  cdp: CdpConnection,
): Promise<{ sessionId: string; createdTargetId?: string }> {
  const { targetInfos } = await cdp.send<{ targetInfos: CdpTargetInfo[] }>("Target.getTargets");
  let target = targetInfos.find(
    (item) =>
      item.type === "page" &&
      !item.url.startsWith("devtools://") &&
      // 只复用默认窗口（已登录），不要误连到游客无痕上下文
      !item.browserContextId &&
      /^https:\/\/www\.douyin\.com\//.test(item.url),
  );

  let createdTargetId: string | undefined;
  if (!target) {
    const created = await cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "https://www.douyin.com/?recommend=1",
      background: true,
    });
    createdTargetId = created.targetId;
    target = { targetId: created.targetId, type: "page", url: "https://www.douyin.com/?recommend=1" };
  }

  const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  return { sessionId: attached.sessionId, createdTargetId };
}

async function waitForDouyinPage(
  cdp: CdpConnection,
  sessionId: string,
  timeoutMs = READY_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const ready = await evaluate<boolean>(
        cdp,
        sessionId,
        `(() => {
          if (document.readyState !== "complete") return false;
          const fetchSource = typeof window.fetch === "function" ? String(window.fetch) : "";
          return /hookConfig|ucProxyParam|secureOpenArgs/.test(fetchSource);
        })()`,
        5_000,
      );
      if (ready) return;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(500);
  }
  throw new VideoMcpError(
    `抖音页面还没准备好（可能还在加载，或页面结构变了）。${lastError ? `最后错误：${lastError}` : ""}`,
    "DOUYIN_AI_UNAVAILABLE",
  );
}

/**
 * 在抖音页面里发请求并读完整条 SSE。
 * 这段函数会被序列化后交给 Runtime.evaluate 执行，因此不要引用闭包外的变量。
 */
async function requestFlowerInPage(input: {
  itemId: string;
  duration: number;
  timeoutMs: number;
}): Promise<PageFetchResult> {
  const query = "总结当前视频内容";
  const cookie = document.cookie;
  const pickCookie = (name: string): string => {
    const match = cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return match?.[1] ?? "";
  };

  const verifyFp = pickCookie("s_v_web_id");
  const deviceId = localStorage.getItem("device_id") || pickCookie("device_id") || "";
  const conversationId = crypto.randomUUID();
  const searchUniqueId = String(Date.now());

  const extra = {
    appId: "6383",
    itemId: input.itemId,
    duration: String(Math.max(1, Math.round(input.duration || 1))),
    query,
    client_server_extra: JSON.stringify({
      ask_ai_client_config: JSON.stringify({ need_personal_summary: "" }),
    }),
    yumme_scene: "video_summary",
  };

  const params: Record<string, string> = {
    count: "5",
    cursor: "0",
    token: "search",
    ai_page_type: "ai_chat",
    ai_search_enter_from_group_id: input.itemId,
    search_channel: "aweme_ai_chat",
    enable_ai_tab_new_framework: "1",
    need_integration_card: "1",
    ai_chat_message_use_lynx: "1",
    version_code: "32.1.0",
    enter_method: "video_summary",
    enter_from: "comment_ai_analysis",
    search_type: "ai_chat_search",
    aid: "6383",
    keyword: query,
    search_source: "comment_ai_analysis_first_default",
    use_container_protocol: "1",
    conversation_id: conversationId,
    query,
    use_a2ui_protocol: "1",
    page_name: "comment_ai_analysis",
    related_gid: input.itemId,
    conversation_rank: "1",
    pre_search_id: "",
    is_user_triggered: "0",
    scene: "comment_2tab",
    need_personal_recommend: "1",
    device_platform: "web",
    search_unique_id: searchUniqueId,
  };
  if (deviceId) params.device_id = deviceId;
  if (verifyFp) {
    params.verifyFp = verifyFp;
    params.fp = verifyFp;
  }
  // 这个接口的 query 里还要带一份扁平化的 extra[...]，不能只放在 body 的 extra 对象里。
  params["extra[appId]"] = extra.appId;
  params["extra[itemId]"] = String(extra.itemId);
  params["extra[duration]"] = String(extra.duration);
  params["extra[query]"] = extra.query;
  params["extra[client_server_extra]"] = extra.client_server_extra;
  params["extra[yumme_scene]"] = extra.yumme_scene;

  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) search.set(key, value);

  // body 用同名参数，但 extra 是对象；a_bogus 由页面安全 SDK 只加到 URL 上。
  // query 里那份扁平化的 extra[...] 不要重复放进 body。
  const bodyParams: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (!key.startsWith("extra[")) bodyParams[key] = value;
  }
  const payload: Record<string, unknown> = { ...bodyParams, extra };

  const response = await fetch(`/aweme/v1/flower/stream/?${search.toString()}`, {
    method: "POST",
    headers: {
      accept: "*/*",
      "content-type": "application/json; charset=UTF-8",
      "x-secsdk-csrf-token": "DOWNGRADE",
    },
    body: JSON.stringify(payload),
    credentials: "include",
    signal: AbortSignal.timeout(input.timeoutMs),
  });

  const contentType = response.headers.get("content-type");
  if (!contentType || !contentType.includes("text/event-stream")) {
    const text = await response.text().catch(() => "");
    return {
      status: response.status,
      contentType,
      body: text.slice(0, 1_000),
      error: "not-sse",
    };
  }
  if (!response.body) {
    return { status: response.status, contentType, body: "", error: "empty-body" };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    body += decoder.decode(value, { stream: true });
  }
  body += decoder.decode();
  return { status: response.status, contentType, body };
}

interface SurfaceAccumulator {
  /** 按首次出现的顺序记录 surfaceId，决定拼接顺序 */
  order: string[];
  /** 每个 surface 最后一次 /content；同一段内容会被重复推送多次 */
  texts: Map<string, string>;
  /** 当前正在更新的 surface；updateDataModel 本身不带 surfaceId */
  current?: string;
  /** 兼容旧协议：流里没有任何 surfaceId 时，退回“最后一整段覆盖”的行为 */
  legacy: string;
}

/**
 * 解析 flower/stream 的 SSE，取 updateDataModel 里累计的 /content 正文。
 *
 * 抖音会把长答案拆成多个 A2UI surface（`...:first_round`、`...:text:1`、`...:text:2`），
 * 每段各自流式更新；只保留最后一次 /content 会丢掉前面的段落，所以这里按 surface
 * 分别记录最后一次内容，再按出现顺序拼接。
 */
export function parseFlowerSse(raw: string): ParsedFlowerSse {
  const blocks = raw.replace(/\r\n/g, "\n").split("\n\n");
  const acc: SurfaceAccumulator = { order: [], texts: new Map(), legacy: "" };
  let conversationId: string | undefined;
  let searchId: string | undefined;
  let events = 0;
  let cards = 0;

  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = "";
    let type = "";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("type:")) type = line.slice(5).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (event) events += 1;

    const payload = data.join("\n");
    if (!payload) continue;
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch {
      continue;
    }
    if (type === "server_client_data") {
      const record = json as Record<string, unknown>;
      if (typeof record.conversation_id === "string") conversationId = record.conversation_id;
      if (typeof record.search_id === "string") searchId = record.search_id;
    } else if (type === "ai_card") {
      cards += 1;
      collectSurfaceContent(json, acc);
    }
  }

  const text = acc.order.length
    ? joinSurfaces(acc.order.map((id) => acc.texts.get(id) ?? ""))
    : acc.legacy;

  return { text: cleanAiText(text), conversationId, searchId, events, cards };
}

function registerSurface(id: string, acc: SurfaceAccumulator): string {
  if (!acc.texts.has(id)) {
    acc.texts.set(id, "");
    acc.order.push(id);
  }
  return id;
}

/** 按协议顺序遍历 A2UI 结构：createSurface / surfaceId 决定后续 /content 归属哪一段。 */
function collectSurfaceContent(value: unknown, acc: SurfaceAccumulator): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const child of value) collectSurfaceContent(child, acc);
    return;
  }
  const record = value as Record<string, unknown>;

  const surface = record.createSurface;
  if (surface && typeof surface === "object") {
    const id = (surface as Record<string, unknown>).surfaceId;
    if (typeof id === "string") acc.current = registerSurface(id, acc);
  }
  if (typeof record.surfaceId === "string") {
    acc.current = registerSurface(record.surfaceId, acc);
  }

  const model = record.updateDataModel;
  if (model && typeof model === "object") {
    const update = model as Record<string, unknown>;
    if (update.path === "/content" && typeof update.value === "string") {
      if (acc.current) acc.texts.set(acc.current, update.value);
      // 没有 surfaceId 时，legacy 保持“最后一次覆盖”的老行为
      acc.legacy = update.value;
    }
  }

  for (const child of Object.values(record)) collectSurfaceContent(child, acc);
}

/** 拼接多段正文；同一段内容被重复推送或整体覆盖时去重，避免读起来重复。 */
function joinSurfaces(pieces: string[]): string {
  let joined = "";
  for (const piece of pieces) {
    const text = piece.trim();
    if (!text) continue;
    if (!joined) {
      joined = text;
      continue;
    }
    // 后一段包含前一段：说明是同一段答案的后续版本，替换而不是追加
    if (text.startsWith(joined)) {
      joined = text;
      continue;
    }
    // 完全重复的片段（同一 chunk 推了两次）只保留一份
    if (text.length > 20 && joined.includes(text)) continue;
    joined += `\n\n${text}`;
  }
  return joined;
}

/** 抖音的 <timestamp-title timestamp="00:55" title="…"> 是时间点小标题，转成可读文本。 */
function timestampTitleToText(attrs: string): string {
  const timestamp = /\btimestamp="([^"]*)"/.exec(attrs)?.[1];
  const title = /\btitle="([^"]*)"/.exec(attrs)?.[1];
  if (!title) return timestamp ? `[${timestamp}]` : "";
  return timestamp ? `[${timestamp}] ${title}` : title;
}

/** 去掉 A2UI 标签和平台追加的推荐追问，保留纯文本给模型读。 */
function cleanAiText(text: string): string {
  return stripTrailingSuggestion(
    text
      .replace(
        /<timestamp-title\b([^>]*)>[\s\S]*?<\/timestamp-title>|<timestamp-title\b([^>]*)\/>/gi,
        (_match, paired: string | undefined, selfClosing: string | undefined) =>
          timestampTitleToText(paired ?? selfClosing ?? ""),
      )
      .replace(/<\/?mark[^>]*>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  );
}

/**
 * 抖音会在答案末尾追加一句“想知道…吗？”的推荐追问，用来引导继续对话；
 * 它不是视频内容，混进正文会让模型误以为是作者说的。只删最后一行且以“想知道”开头的短句。
 */
function stripTrailingSuggestion(text: string): string {
  const lines = text.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last -= 1;
  if (last < 0) return text;
  const tail = lines[last].trim();
  if (tail.length > 120 || !tail.startsWith("想知道")) return text;

  const kept = lines.slice(0, last);
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  return kept.join("\n");
}

function douyinAiPreference(): "guest-first" | "guest" | "account" {
  const raw = process.env.VIDEO_MCP_DOUYIN_AI_MODE?.trim().toLowerCase();
  if (raw === "guest" || raw === "guest-first" || raw === "account") return raw;
  // 默认只走托管无头游客，绝不连接用户现有 Chrome，避免授权弹窗。
  return "guest";
}

/**
 * 游客模式：在托管的无头 Chrome 里新开一个无痕浏览器上下文，不携带已登录 Cookie。
 * 用完立即关标签并销毁上下文，不污染主配置。
 */
async function fetchInGuestContext(
  cdp: CdpConnection,
  ref: VideoRef,
  timeoutMs: number,
): Promise<ParsedFlowerSse> {
  const context = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  let targetId: string | undefined;
  try {
    const created = await cdp.send<{ targetId: string }>("Target.createTarget", {
      // 直接打开视频页，不打开推荐流，避免额外触发别的 AI 请求
      url: `https://www.douyin.com/video/${encodeURIComponent(ref.id)}`,
      background: true,
      browserContextId: context.browserContextId,
    });
    targetId = created.targetId;
    const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    await waitForDouyinPage(cdp, attached.sessionId, GUEST_READY_TIMEOUT_MS);
    return await requestAndParse(cdp, attached.sessionId, ref, timeoutMs, "guest");
  } finally {
    if (targetId) {
      try {
        await cdp.send("Target.closeTarget", { targetId }, undefined, 3_000);
      } catch {
        // 标签页可能已经关闭
      }
    }
    try {
      await cdp.send(
        "Target.disposeBrowserContext",
        { browserContextId: context.browserContextId },
        undefined,
        3_000,
      );
    } catch {
      // 上下文可能已随连接断开而销毁
    }
  }
}

/** 登录模式：复用默认窗口里的抖音标签，找不到就新开一个。 */
async function fetchInAccountContext(
  cdp: CdpConnection,
  ref: VideoRef,
  timeoutMs: number,
): Promise<{ parsed: ParsedFlowerSse; createdTargetId?: string }> {
  const attached = await attachDouyinPage(cdp);
  try {
    await waitForDouyinPage(cdp, attached.sessionId, READY_TIMEOUT_MS);
    const parsed = await requestAndParse(cdp, attached.sessionId, ref, timeoutMs, "account");
    return { parsed, createdTargetId: attached.createdTargetId };
  } catch (err) {
    if (attached.createdTargetId) {
      try {
        await cdp.send("Target.closeTarget", { targetId: attached.createdTargetId }, undefined, 3_000);
      } catch {
        // 忽略清理失败
      }
    }
    throw err;
  }
}

async function requestAndParse(
  cdp: CdpConnection,
  sessionId: string,
  ref: VideoRef,
  timeoutMs: number,
  mode: DouyinAiMode,
): Promise<ParsedFlowerSse> {
  const result = await evaluate<PageFetchResult>(
    cdp,
    sessionId,
    `(${requestFlowerInPage.toString()})(${JSON.stringify({
      itemId: ref.id,
      duration: ref.durationSec,
      timeoutMs: Math.max(30_000, timeoutMs - 20_000),
    })})`,
    timeoutMs,
  );

  const label = mode === "guest" ? "游客模式" : "登录模式";
  if (result.error === "not-sse") {
    throw new VideoMcpError(
      `抖音 AI（${label}）没有返回总结（HTTP ${result.status}，content-type=${result.contentType ?? "空"}）：` +
        `${result.body.slice(0, 300) || "响应为空"}。请确认 Chrome 能正常打开抖音视频，并稍后再试。`,
      "DOUYIN_AI_EMPTY",
    );
  }

  const parsed = parseFlowerSse(result.body);
  if (!parsed.text) {
    throw new VideoMcpError(
      `抖音 AI（${label}）返回了流（${result.body.length} 字节，${parsed.events} 个事件），但没有找到总结正文。`,
      "DOUYIN_AI_EMPTY",
    );
  }
  return parsed;
}

export async function fetchDouyinAiSummary(
  ref: VideoRef,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DouyinAiResult> {
  if (options.signal?.aborted) {
    throw new VideoMcpError("客户端已取消抖音 AI 总结请求。", "DOUYIN_AI_UNAVAILABLE");
  }

  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const preference = douyinAiPreference();
  let guestError: Error | undefined;
  let activeCdp: CdpConnection | undefined;

  const onAbort = (): void => activeCdp?.close();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    // 默认只走托管的无头游客 Chrome：不连接用户现有 Chrome，因此不会弹授权窗口。
    if (preference !== "account") {
      let guestSession: BrowserSession | undefined;
      try {
        guestSession = await openGuestBrowser();
        activeCdp = guestSession.cdp;
        if (options.signal?.aborted) {
          throw new VideoMcpError("客户端已取消抖音 AI 总结请求。", "DOUYIN_AI_UNAVAILABLE");
        }
        const parsed = await fetchInGuestContext(
          guestSession.cdp,
          ref,
          Math.min(GUEST_REQUEST_TIMEOUT_MS, timeoutMs),
        );
        return { ...parsed, mode: "guest" };
      } catch (err) {
        guestError = err instanceof Error ? err : new Error(String(err));
      } finally {
        if (guestSession) await guestSession.dispose();
        activeCdp = undefined;
      }

      if (preference === "guest" || options.signal?.aborted) {
        throw guestError ?? new VideoMcpError("游客模式启动失败。", "DOUYIN_AI_UNAVAILABLE");
      }
    }

    let accountSession: BrowserSession | undefined;
    let createdTargetId: string | undefined;
    try {
      accountSession = await openAccountBrowser();
      activeCdp = accountSession.cdp;
      if (options.signal?.aborted) {
        throw new VideoMcpError("客户端已取消抖音 AI 总结请求。", "DOUYIN_AI_UNAVAILABLE");
      }
      const account = await fetchInAccountContext(accountSession.cdp, ref, timeoutMs);
      createdTargetId = account.createdTargetId;
      return { ...account.parsed, mode: "account" };
    } catch (err) {
      const accountError = err instanceof Error ? err : new Error(String(err));
      if (guestError) {
        throw new VideoMcpError(
          `游客模式失败：${guestError.message}；登录模式也失败：${accountError.message}`,
          "DOUYIN_AI_EMPTY",
        );
      }
      throw accountError;
    } finally {
      if (createdTargetId && accountSession) {
        try {
          await accountSession.cdp.send(
            "Target.closeTarget",
            { targetId: createdTargetId },
            undefined,
            3_000,
          );
        } catch {
          // 标签页可能已经被用户关掉
        }
      }
      if (accountSession) await accountSession.dispose();
      activeCdp = undefined;
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
}
