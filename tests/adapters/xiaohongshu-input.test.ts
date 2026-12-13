import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isXhsInput, xhsNoteIdFromInput, XIAOHONGSHU_ID_RE } from "../../src/adapters/xiaohongshu.js";
import { findAdapter } from "../../src/adapters/registry.js";

describe("小红书裸 ID 与输入识别", () => {
  it("接受 24 位十六进制裸 ID", () => {
    const id = "6b1cbe41000000000401e007";
    assert.ok(XIAOHONGSHU_ID_RE.test(id));
    assert.ok(isXhsInput(id));
    assert.equal(xhsNoteIdFromInput(id), id);
    assert.equal(findAdapter(id).platform, "xiaohongshu");
  });

  it("裸 ID 大小写不敏感，返回小写", () => {
    const id = "6B1CBE41000000000401E007";
    assert.equal(xhsNoteIdFromInput(id), id.toLowerCase());
  });

  it("拒绝长度不对或含非十六进制字符的 ID", () => {
    assert.equal(xhsNoteIdFromInput("6b1cbe41000000000401e00"), null);
    assert.equal(xhsNoteIdFromInput("6b1cbe41000000000401e0077"), null);
    assert.equal(xhsNoteIdFromInput("zb1cbe41000000000401e007"), null);
  });

  it("长链和短链仍然识别", () => {
    assert.ok(isXhsInput("https://www.xiaohongshu.com/explore/6b1cbe41000000000401e007"));
    assert.ok(isXhsInput("https://www.xiaohongshu.com/discovery/item/6b1cbe41000000000401e007"));
    assert.ok(isXhsInput("https://xhslink.com/o/90Ek0oO2g8y"));
    assert.ok(isXhsInput("复制打开小红书 http://xhslink.com/o/abc ，看看"));
  });

  it("不误判其他平台", () => {
    assert.ok(!isXhsInput("7703519881974648083"));
    assert.ok(!isXhsInput("BV1xx411c7XX"));
    assert.ok(!isXhsInput("https://www.douyin.com/video/7703519881974648083"));
  });

  it("从长链提取笔记 ID", () => {
    assert.equal(
      xhsNoteIdFromInput("https://www.xiaohongshu.com/explore/6b1cbe41000000000401e007?xsec_token=abc"),
      "6b1cbe41000000000401e007",
    );
  });
});
