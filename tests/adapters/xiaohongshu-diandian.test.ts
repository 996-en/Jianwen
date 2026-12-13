import assert from "node:assert/strict";
import { describe, it } from "node:test";
import path from "node:path";
import {
  parseDiandianReply,
  buildDiandianCacheKey,
  XhsDiandianError,
  diandianBrowserMode,
  xhsDiandianProfileDir,
  randomInt,
  mousePath,
  keyStrokeFor,
  planTyping,
  groupTypingActions,
  buildDiandianStealthScript,
  diandianHumanizeEnabled,
  diandianShowWindow,
  chromeLaunchArgs,
} from "../../src/adapters/xiaohongshu-diandian.js";

/** 临时改环境变量，用完恢复，避免测试之间互相影响。 */
function withEnv<T>(key: string, value: string | undefined, fn: () => T): T {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

describe("点点回复解析", () => {
  it("从 markdown 块提取正文", () => {
    const html = `<div class="chat-container"><div class="round-item">
      <div class="user-message__text">6b1cbe41000000000401e007</div>
      <div class="ai-message ai-message-finished"><div class="markdown-block"><p>这是分析结果。</p><p>第二段。</p></div></div>
    </div></div>`;
    const result = parseDiandianReply(html, "6b1cbe41000000000401e007");
    assert.ok(result);
    assert.ok(result.text.includes("这是分析结果。"));
    assert.ok(result.text.includes("第二段。"));
    assert.equal(result.finished, true);
  });

  it("问题不匹配时返回 null", () => {
    const html = `<div class="round-item"><div class="user-message__text">other-id</div><div class="ai-message ai-message-finished"><div class="markdown-block">答案</div></div></div>`;
    assert.equal(parseDiandianReply(html, "6b1cbe41000000000401e007"), null);
  });

  it("没有完成标志时 finished 为 false", () => {
    const html = `<div class="round-item"><div class="user-message__text">6b1cbe41000000000401e007</div><div class="ai-message"><div class="markdown-block">正在生成…</div></div></div>`;
    const result = parseDiandianReply(html, "6b1cbe41000000000401e007");
    assert.ok(result);
    assert.equal(result.finished, false);
  });
});

describe("缓存键", () => {
  it("同一笔记生成稳定键", () => {
    const a = buildDiandianCacheKey("6b1cbe41000000000401e007");
    const b = buildDiandianCacheKey("6b1cbe41000000000401e007");
    assert.equal(a, b);
    assert.ok(a.length > 0);
  });

  it("大小写不影响键，不同笔记键不同", () => {
    const a = buildDiandianCacheKey("6B1CBE41000000000401E007");
    const b = buildDiandianCacheKey("6b1cbe41000000000401e007");
    const c = buildDiandianCacheKey("6b1ab0b5000000000202d7d8");
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

describe("错误类型", () => {
  it("登录过期错误有明确提示", () => {
    const err = new XhsDiandianError("login_expired", "登录已过期");
    assert.equal(err.kind, "login_expired");
    assert.ok(err.message.includes("登录已过期"));
  });
});

describe("浏览器模式", () => {
  it("默认由程序自己开浏览器（profile）", () => {
    withEnv("VIDEO_MCP_XHS_DIANDIAN_MODE", undefined, () => {
      assert.equal(diandianBrowserMode(), "profile");
    });
  });

  it("只有显式设 cdp 才连用户自己的 Chrome", () => {
    withEnv("VIDEO_MCP_XHS_DIANDIAN_MODE", "cdp", () => {
      assert.equal(diandianBrowserMode(), "cdp");
    });
    withEnv("VIDEO_MCP_XHS_DIANDIAN_MODE", " CDP ", () => {
      assert.equal(diandianBrowserMode(), "cdp");
    });
  });

  it("其它值一律回落到 profile", () => {
    withEnv("VIDEO_MCP_XHS_DIANDIAN_MODE", "profile", () => {
      assert.equal(diandianBrowserMode(), "profile");
    });
    withEnv("VIDEO_MCP_XHS_DIANDIAN_MODE", "nonsense", () => {
      assert.equal(diandianBrowserMode(), "profile");
    });
  });
});

describe("拟人化输入", () => {
  it("随机数落在给定区间内", () => {
    for (const rand of [() => 0, () => 0.5, () => 1]) {
      const v = randomInt(10, 20, rand);
      assert.ok(v >= 10 && v <= 20, `越界：${v}`);
    }
  });

  it("鼠标轨迹不抬起、终点精确落在目标点", () => {
    const from = { x: 100, y: 200 };
    const to = { x: 700, y: 500 };
    // 第一次取步数，第二次取弯曲程度，后面取抖动
    const seq = [0.5, 0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5];
    let i = 0;
    const rand = () => seq[Math.min(i++, seq.length - 1)];
    const path = mousePath(from, to, rand);

    assert.ok(path.length >= 6, `轨迹点太少：${path.length}`);
    assert.deepEqual(path[path.length - 1], to);

    // 中间点不能全部落在起点到终点的连线上，否则就成了一条机器画的直线
    const collinear = path.slice(0, -1).every(p =>
      Math.abs((p.x - from.x) * (to.y - from.y) - (p.y - from.y) * (to.x - from.x)) < 1);
    assert.equal(collinear, false);
  });

  it("按键信息带 code 和虚拟键码，浏览器才能生成 keypress", () => {
    const letter = keyStrokeFor("a");
    assert.equal(letter.code, "KeyA");
    assert.equal(letter.windowsVirtualKeyCode, 65);
    assert.equal(letter.text, "a");

    const upper = keyStrokeFor("F");
    assert.equal(upper.code, "KeyF");
    assert.equal(upper.windowsVirtualKeyCode, 70);
    assert.equal(upper.text, "F");

    const digit = keyStrokeFor("7");
    assert.equal(digit.code, "Digit7");
    assert.equal(digit.windowsVirtualKeyCode, 55);
    assert.equal(digit.text, "7");
  });

  it("不打错时逐字输出原文", () => {
    const text = "6b1cbe41000000000401e007";
    const actions = planTyping(text, 0);
    assert.equal(actions.length, text.length);
    assert.equal(actions.every(a => a.kind === "char"), true);
    assert.equal(actions.map(a => (a.kind === "char" ? a.ch : "")).join(""), text);
  });

  it("打错时会退格改正，最终内容仍是原文", () => {
    const text = "6b1cbe41000000000401e007";
    const actions = planTyping(text, 1, () => 0.5);
    assert.equal(actions.filter(a => a.kind === "backspace").length, 1);

    const buffer: string[] = [];
    for (const action of actions) {
      if (action.kind === "backspace") buffer.pop();
      else buffer.push(action.ch);
    }
    assert.equal(buffer.join(""), text);
  });

  it("分段输入：每段 3~5 个字，拼起来仍是原文", () => {
    const text = "6b1cbe41000000000401e007";
    const groups = groupTypingActions(planTyping(text, 0));
    const flat = groups.flat().map(a => (a.kind === "char" ? a.ch : ""));

    assert.equal(flat.join(""), text);
    for (const group of groups) {
      const chars = group.filter(a => a.kind === "char").length;
      assert.ok(chars >= 1 && chars <= 5, `每段字数应在 1~5：${chars}`);
    }
    // 除了最后一段可能不满，前面每段都应该是 3~5 个字
    for (const group of groups.slice(0, -1)) {
      const chars = group.filter(a => a.kind === "char").length;
      assert.ok(chars >= 3, `中间段落不该只有 ${chars} 个字`);
    }
  });

  it("分段输入：打错、退格、重打留在同一段", () => {
    const text = "6b1cbe41000000000401e007";
    const groups = groupTypingActions(planTyping(text, 1, () => 0.5));

    const withBackspace = groups.filter(g => g.some(a => a.kind === "backspace"));
    assert.equal(withBackspace.length, 1, "应该只有一处打错");

    const group = withBackspace[0];
    const at = group.findIndex(a => a.kind === "backspace");
    assert.ok(at > 0, "退格前面必须有打错的字符");
    assert.ok(at < group.length - 1, "退格后面必须紧跟着重打");
    assert.equal(group[at + 1].kind, "char");

    for (const g of groups) assert.notEqual(g[0].kind, "backspace", "段落不该从退格开始");
  });

  it("注入脚本语法正确，且处理了 navigator.webdriver", () => {
    const script = buildDiandianStealthScript();
    assert.ok(script.includes("webdriver"));
    assert.ok(script.includes("Navigator.prototype"));
    assert.doesNotThrow(() => {
      new Function(script);
    });
  });
});

describe("拟人化开关", () => {
  it("默认开启", () => {
    withEnv("VIDEO_MCP_XHS_DIANDIAN_HUMAN", undefined, () => {
      assert.equal(diandianHumanizeEnabled(), true);
    });
  });

  it("设为 0/false/off 关闭，其它值仍开启", () => {
    for (const value of ["0", "false", "OFF", " off "]) {
      withEnv("VIDEO_MCP_XHS_DIANDIAN_HUMAN", value, () => {
        assert.equal(diandianHumanizeEnabled(), false, `应该关闭：${value}`);
      });
    }
    withEnv("VIDEO_MCP_XHS_DIANDIAN_HUMAN", "1", () => {
      assert.equal(diandianHumanizeEnabled(), true);
    });
  });
});

describe("程序专用 profile 目录", () => {
  it("放在用户数据目录，不跟项目缓存一起被清", () => {
    withEnv("VIDEO_MCP_XHS_DIANDIAN_PROFILE", undefined, () => {
      const dir = xhsDiandianProfileDir();
      assert.ok(dir.includes("xhs-diandian-profile"), `目录名不对：${dir}`);
      assert.ok(path.isAbsolute(dir), `应该是绝对路径：${dir}`);
      assert.ok(
        !path.resolve(dir).startsWith(path.resolve("cache")),
        `不应该放在项目缓存里：${dir}`,
      );
    });
  });

  it("可以用环境变量指定到别处", () => {
    const custom = path.join(path.sep, "tmp", "custom-xhs-profile");
    withEnv("VIDEO_MCP_XHS_DIANDIAN_PROFILE", custom, () => {
      assert.equal(xhsDiandianProfileDir(), custom);
    });
  });
});

describe("浏览器窗口位置", () => {
  it("默认把窗口放到屏幕外，不弹出遮挡视线", () => {
    withEnv("VIDEO_MCP_XHS_DIANDIAN_SHOW", undefined, () => {
      const args = chromeLaunchArgs("C:/tmp/xhs-profile");
      assert.ok(
        args.includes("--window-position=-32000,-32000"),
        `缺少屏幕外参数：${args.join(" ")}`,
      );
    });
  });

  it("设了 VIDEO_MCP_XHS_DIANDIAN_SHOW=1 就放在屏幕内", () => {
    const args = chromeLaunchArgs("C:/tmp/xhs-profile", true);
    assert.ok(!args.some((a) => a.startsWith("--window-position")), `不该有屏幕外参数：${args.join(" ")}`);
  });

  it("移到屏幕外不影响反自动化与后台节流参数", () => {
    const args = chromeLaunchArgs("C:/tmp/xhs-profile");
    assert.ok(args.includes("--disable-blink-features=AutomationControlled"));
    assert.ok(args.includes("--disable-background-timer-throttling"));
    assert.ok(args.includes("--disable-renderer-backgrounding"));
    assert.ok(args.includes("--window-size=1280,860"));
    assert.equal(args.at(-1), "about:blank");
  });

  it("窗口显示开关按环境变量变化", () => {
    withEnv("VIDEO_MCP_XHS_DIANDIAN_SHOW", "1", () => assert.equal(diandianShowWindow(), true));
    withEnv("VIDEO_MCP_XHS_DIANDIAN_SHOW", " on ", () => assert.equal(diandianShowWindow(), true));
    withEnv("VIDEO_MCP_XHS_DIANDIAN_SHOW", "0", () => assert.equal(diandianShowWindow(), false));
    withEnv("VIDEO_MCP_XHS_DIANDIAN_SHOW", undefined, () => assert.equal(diandianShowWindow(), false));
  });
});
