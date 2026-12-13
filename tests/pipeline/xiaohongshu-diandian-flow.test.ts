import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CacheStore } from "../../src/cache/store.js";
import { fetchAssets } from "../../src/pipeline/assets.js";
import type { PlatformAdapter } from "../../src/adapters/types.js";
import type { VideoRef } from "../../src/types.js";

function makeRef(id = "6b1cbe41000000000401e007"): VideoRef {
  return {
    platform: "xiaohongshu",
    id,
    title: "测试笔记",
    author: "测试作者",
    durationSec: 0,
    pageUrl: `https://www.xiaohongshu.com/explore/${id}`,
  };
}

describe("小红书点点优先流程", () => {
  it("点点成功时跳过媒体下载", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-diandian-test-"));
    const ref = makeRef();
    let mediaCalled = false;
    const adapter: PlatformAdapter = {
      platform: "xiaohongshu",
      supportsDiandianSummary: true,
      canHandle: () => true,
      resolve: async () => ref,
      fetchMedia: async () => { mediaCalled = true; return {}; },
      fetchDiandianSummary: async () => ({
        text: "这是点点的分析结果。",
        source: "diandian",
      }),
    };
    try {
      const cache = new CacheStore(root);
      const manifest = await fetchAssets(adapter, ref, cache, { wantAsr: false });
      assert.equal(manifest.aiSummaryText, "这是点点的分析结果。");
      assert.equal(manifest.aiSummarySource, "xiaohongshu_diandian");
      assert.equal(mediaCalled, false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("点点返回下架提示时写入 notes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-diandian-test-"));
    const ref = makeRef();
    const adapter: PlatformAdapter = {
      platform: "xiaohongshu",
      supportsDiandianSummary: true,
      canHandle: () => true,
      resolve: async () => ref,
      fetchMedia: async () => ({}),
      fetchDiandianSummary: async () => ({
        text: "该作品已被下架或不可见。",
        source: "diandian",
      }),
    };
    try {
      const cache = new CacheStore(root);
      const manifest = await fetchAssets(adapter, ref, cache, { wantAsr: false });
      assert.ok(manifest.aiSummaryText?.includes("下架"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("点点普通失败时回退到原有媒体流程", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-diandian-test-"));
    const ref = makeRef();
    let mediaCalled = false;
    const adapter: PlatformAdapter = {
      platform: "xiaohongshu",
      supportsDiandianSummary: true,
      canHandle: () => true,
      resolve: async () => ref,
      fetchMedia: async () => { mediaCalled = true; return { articleText: "正文", articlePath: "article.md" }; },
      fetchDiandianSummary: async () => { throw new Error("网络超时"); },
    };
    try {
      const cache = new CacheStore(root);
      const manifest = await fetchAssets(adapter, ref, cache, { wantAsr: false });
      assert.equal(mediaCalled, true);
      assert.equal(manifest.articleText, "正文");
      assert.ok(manifest.notes?.some(n => n.includes("点点") || n.includes("回退")));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("点点登录过期时抛出明确错误而非静默回退", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-diandian-test-"));
    const ref = makeRef();
    const adapter: PlatformAdapter = {
      platform: "xiaohongshu",
      supportsDiandianSummary: true,
      canHandle: () => true,
      resolve: async () => ref,
      fetchMedia: async () => ({}),
      fetchDiandianSummary: async () => {
        const { XhsDiandianError } = await import("../../src/adapters/xiaohongshu-diandian.js");
        throw new XhsDiandianError("login_expired", "登录已过期");
      },
    };
    try {
      const cache = new CacheStore(root);
      await assert.rejects(
        fetchAssets(adapter, ref, cache, { wantAsr: false }),
        /登录已过期/,
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("显式 wantAsr=true 时跳过点点直接走媒体流程", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-diandian-test-"));
    const ref = makeRef();
    let diandianCalled = false;
    let mediaCalled = false;
    const adapter: PlatformAdapter = {
      platform: "xiaohongshu",
      canHandle: () => true,
      resolve: async () => ref,
      fetchMedia: async () => { mediaCalled = true; return { articleText: "正文", articlePath: "article.md" }; },
      fetchDiandianSummary: async () => { diandianCalled = true; return { text: "点点", source: "diandian" }; },
    };
    try {
      const cache = new CacheStore(root);
      await fetchAssets(adapter, ref, cache, { wantAsr: true });
      assert.equal(diandianCalled, false);
      assert.equal(mediaCalled, true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("同一个笔记第二次调用直接复用缓存，不再问点点", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-diandian-test-"));
    const ref = makeRef();
    let diandianCalls = 0;
    let mediaCalled = false;
    const adapter: PlatformAdapter = {
      platform: "xiaohongshu",
      supportsDiandianSummary: true,
      canHandle: () => true,
      resolve: async () => ref,
      fetchMedia: async () => { mediaCalled = true; return {}; },
      fetchDiandianSummary: async () => {
        diandianCalls++;
        return { text: "第一次问到的分析结果。", source: "diandian" };
      },
    };
    try {
      const cache = new CacheStore(root);
      const first = await fetchAssets(adapter, ref, cache, { wantAsr: false });
      assert.equal(diandianCalls, 1);
      assert.equal(first.aiSummaryText, "第一次问到的分析结果。");

      const second = await fetchAssets(adapter, ref, cache, { wantAsr: false });
      assert.equal(diandianCalls, 1, "第二次不应该再向点点提问");
      assert.equal(mediaCalled, false, "复用缓存时也不应该下载媒体");
      assert.equal(second.aiSummaryText, "第一次问到的分析结果。");
      assert.ok(
        second.notes?.some(n => n.includes("缓存")),
        `应该说明结果是复用的：${JSON.stringify(second.notes)}`,
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("缓存里只有媒体结果（没有点点分析）时仍然去问点点", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-diandian-test-"));
    const ref = makeRef();
    let diandianCalls = 0;
    const adapter: PlatformAdapter = {
      platform: "xiaohongshu",
      supportsDiandianSummary: true,
      canHandle: () => true,
      resolve: async () => ref,
      fetchMedia: async () => ({}),
      fetchDiandianSummary: async () => {
        diandianCalls++;
        return { text: "点点分析", source: "diandian" };
      },
    };
    try {
      const cache = new CacheStore(root);
      // 先放一份旧的、只有媒体转写的缓存
      await cache.writeManifest({
        ref,
        createdAt: new Date(0).toISOString(),
        cacheDir: cache.dirFor(ref),
        asrText: "旧的语音转写",
      });

      const manifest = await fetchAssets(adapter, ref, cache, { wantAsr: false });
      assert.equal(diandianCalls, 1, "没有点点分析时应该去问");
      assert.equal(manifest.aiSummaryText, "点点分析");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
