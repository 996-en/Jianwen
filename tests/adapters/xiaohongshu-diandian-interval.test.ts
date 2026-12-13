import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  diandianMinIntervalMs,
  noteDiandianAsk,
  waitDiandianInterval,
  XhsDiandianError,
} from "../../src/adapters/xiaohongshu-diandian.js";

async function withInterval(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.VIDEO_MCP_XHS_DIANDIAN_MIN_INTERVAL_MS;
  if (value === undefined) delete process.env.VIDEO_MCP_XHS_DIANDIAN_MIN_INTERVAL_MS;
  else process.env.VIDEO_MCP_XHS_DIANDIAN_MIN_INTERVAL_MS = value;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.VIDEO_MCP_XHS_DIANDIAN_MIN_INTERVAL_MS;
    else process.env.VIDEO_MCP_XHS_DIANDIAN_MIN_INTERVAL_MS = prev;
  }
}

describe("点点提问最小间隔", () => {
  test("默认是 1 秒", async () => {
    await withInterval(undefined, async () => {
      assert.equal(diandianMinIntervalMs(), 1000);
    });
  });

  test("可以用环境变量改成别的值", async () => {
    await withInterval("2500", async () => {
      assert.equal(diandianMinIntervalMs(), 2500);
    });
  });

  test("设为 0 表示不限制间隔", async () => {
    await withInterval("0", async () => {
      assert.equal(diandianMinIntervalMs(), 0);
    });
  });

  test("非法值回落到默认 1 秒", async () => {
    for (const bad of ["abc", "-5", "", "  "]) {
      await withInterval(bad, async () => {
        assert.equal(diandianMinIntervalMs(), 1000, `坏值 "${bad}" 应回落默认`);
      });
    }
  });

  test("从没提过问时不等", async () => {
    await withInterval("1000", async () => {
      const waited = await waitDiandianInterval();
      assert.equal(waited, 0);
    });
  });

  test("刚提过问再调用，会等到间隔用完", async () => {
    await withInterval("120", async () => {
      noteDiandianAsk();
      const started = Date.now();
      const waited = await waitDiandianInterval();
      const elapsed = Date.now() - started;
      assert.ok(waited > 0, "应该要等一会儿");
      assert.ok(elapsed >= 100, `实际等了 ${elapsed}ms，应接近 120ms`);
    });
  });

  test("间隔已过就不再等", async () => {
    await withInterval("80", async () => {
      noteDiandianAsk();
      await new Promise(r => setTimeout(r, 120));
      const waited = await waitDiandianInterval();
      assert.equal(waited, 0);
    });
  });

  test("等待过程中被取消会抛出取消错误，而不是继续提问", async () => {
    await withInterval("5000", async () => {
      noteDiandianAsk();
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      await assert.rejects(
        () => waitDiandianInterval(ac.signal),
        (e: unknown) => {
          assert.ok(e instanceof XhsDiandianError);
          assert.match(e.message, /已取消/);
          return true;
        },
      );
    });
  });

  test("已经取消的信号不会白等", async () => {
    await withInterval("5000", async () => {
      noteDiandianAsk();
      const ac = new AbortController();
      ac.abort();
      const started = Date.now();
      await assert.rejects(() => waitDiandianInterval(ac.signal), /已取消/);
      assert.ok(Date.now() - started < 1000);
    });
  });
});
