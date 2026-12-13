import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  assertDiandianBreakerClosed,
  clearDiandianBreaker,
  recordDiandianFailure,
  recordDiandianSuccess,
  xhsDiandianBreakerPath,
} from "../../src/adapters/xiaohongshu-diandian.js";
import { XhsDiandianError } from "../../src/adapters/xiaohongshu-diandian.js";

/** 每个用例用独立临时文件，互不干扰。 */
async function withBreakerFile(fn: (file: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jianwen-breaker-"));
  const file = path.join(dir, "breaker.json");
  const prev = process.env.VIDEO_MCP_XHS_DIANDIAN_BREAKER;
  process.env.VIDEO_MCP_XHS_DIANDIAN_BREAKER = file;
  try {
    await fn(file);
  } finally {
    if (prev === undefined) delete process.env.VIDEO_MCP_XHS_DIANDIAN_BREAKER;
    else process.env.VIDEO_MCP_XHS_DIANDIAN_BREAKER = prev;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("点点连续失败熔断", () => {
  test("熔断文件路径可被环境变量覆盖", async () => {
    await withBreakerFile(async file => {
      assert.equal(xhsDiandianBreakerPath(), file);
    });
  });

  test("没有任何失败记录时放行", async () => {
    await withBreakerFile(async () => {
      await assertDiandianBreakerClosed();
    });
  });

  test("只失败过一次时仍然放行", async () => {
    await withBreakerFile(async () => {
      await recordDiandianFailure("unavailable", "找不到输入框");
      await assertDiandianBreakerClosed();
    });
  });

  test("连续两次失败后拒绝继续，并说明原因和恢复方式", async () => {
    await withBreakerFile(async file => {
      await recordDiandianFailure("unavailable", "找不到输入框");
      await recordDiandianFailure("timeout", "等回答超时");

      await assert.rejects(
        () => assertDiandianBreakerClosed(),
        (e: unknown) => {
          assert.ok(e instanceof XhsDiandianError);
          assert.match(e.message, /连续 2 次/);
          assert.match(e.message, /暂停/);
          assert.match(e.message, /等回答超时/);
          assert.ok(e.message.includes(file), "错误里要给出可以删掉的文件路径");
          return true;
        },
      );
    });
  });

  test("成功一次就把失败计数清零", async () => {
    await withBreakerFile(async () => {
      await recordDiandianFailure("unavailable", "找不到输入框");
      await recordDiandianSuccess();
      await recordDiandianFailure("unavailable", "找不到输入框");
      // 若不是清零，这里已经是第二次连续失败
      await assertDiandianBreakerClosed();
    });
  });

  test("登录过期不参与计数：那是用户该去登录，不是脚本异常", async () => {
    await withBreakerFile(async () => {
      await recordDiandianFailure("login_expired", "未登录");
      await recordDiandianFailure("login_expired", "未登录");
      await assertDiandianBreakerClosed();
    });
  });

  test("冷却期过后自动放行并清空计数", async () => {
    await withBreakerFile(async file => {
      await recordDiandianFailure("unavailable", "找不到输入框");
      await recordDiandianFailure("unavailable", "找不到输入框");
      await assert.rejects(() => assertDiandianBreakerClosed());

      // 把最后失败时间改成 30 分钟前
      const state = JSON.parse(await fs.readFile(file, "utf8")) as { lastFailureAt: string };
      state.lastFailureAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      await fs.writeFile(file, JSON.stringify(state), "utf8");

      await assertDiandianBreakerClosed();
      // 放行后计数应已清空：再失败一次不应立刻熔断
      await recordDiandianFailure("unavailable", "又失败了");
      await assertDiandianBreakerClosed();
    });
  });

  test("clearDiandianBreaker 可以手动解除熔断", async () => {
    await withBreakerFile(async () => {
      await recordDiandianFailure("unavailable", "a");
      await recordDiandianFailure("unavailable", "b");
      await assert.rejects(() => assertDiandianBreakerClosed());
      await clearDiandianBreaker();
      await assertDiandianBreakerClosed();
    });
  });

  test("状态文件损坏时按未熔断处理，不阻塞用户", async () => {
    await withBreakerFile(async file => {
      await fs.writeFile(file, "{ 这不是 json", "utf8");
      await assertDiandianBreakerClosed();
    });
  });
});
