import assert from "node:assert/strict";
import { it } from "node:test";
import { parseFlowerSse } from "../src/douyin-ai.js";

it("解析 flower/stream：取 server_client_data 的会话信息，并以最后一次 /content 为准", () => {
  const raw = [
    "event:message",
    'type:server_client_data',
    'data:{"conversation_id":"c-1","search_id":"s-1","status_code":200}',
    "",
    "event:message",
    "type:ai_card",
    'data:{"data":[{"updateDataModel":{"path":"/content","value":"第一段"}}]}',
    "",
    "event:message",
    "type:ai_card",
    'data:{"data":[{"updateDataModel":{"path":"/content","value":"第一段，<mark>完整版</mark>"}}]}',
    "",
    "event:done",
    "data:{}",
    "",
  ].join("\n");

  assert.deepEqual(parseFlowerSse(raw), {
    text: "第一段，完整版",
    conversationId: "c-1",
    searchId: "s-1",
    events: 4,
    cards: 2,
  });
});

it("没有正文或 data 不是 JSON 时返回空文本，不抛错", () => {
  const raw = [
    "event:message",
    "type:ai_card",
    "data:{not-json}",
    "",
    "event:done",
    "data:{}",
    "",
  ].join("\n");

  assert.deepEqual(parseFlowerSse(raw), {
    text: "",
    conversationId: undefined,
    searchId: undefined,
    events: 2,
    cards: 0,
  });
});

function aiCardEvent(displayData: unknown[]): string[] {
  return [
    "event:message",
    "type:ai_card",
    `data:${JSON.stringify({ data: [{ display: { data: displayData } }] })}`,
    "",
  ];
}

/** 模拟真实结构：createSurface 建段，updateDataModel 只带 path/value，不带 surfaceId。 */
function surfaceChunks(surfaceId: string, value: string): unknown[] {
  return [
    { version: "1", createSurface: { surfaceId, catalogId: "catalog" } },
    { version: "1", updateComponents: { surfaceId, components: [] } },
    { version: "1", updateDataModel: { path: "/content", value } },
  ];
}

it("答案拆成多个 surface 时按顺序拼接，不丢前面段落", () => {
  const raw = [
    "event:message",
    "type:server_client_data",
    'data:{"conversation_id":"c-9","search_id":"s-9"}',
    "",
    ...aiCardEvent(surfaceChunks("turn-1:first_round", "开头引导段。")),
    ...aiCardEvent(surfaceChunks("turn-1:first_round:text:1", "第一段时间点。")),
    ...aiCardEvent(surfaceChunks("turn-1:first_round:text:2", "第二段时间点。")),
    // 同一段内容会被重复推送（真实流里也有），不能重复进正文
    ...aiCardEvent(surfaceChunks("turn-1:first_round:text:2", "第二段时间点。")),
  ].join("\n");

  const parsed = parseFlowerSse(raw);
  assert.equal(parsed.text, "开头引导段。\n\n第一段时间点。\n\n第二段时间点。");
  assert.equal(parsed.cards, 4);
  assert.equal(parsed.conversationId, "c-9");
  assert.equal(parsed.searchId, "s-9");
});

it("后一段整体包含前一段时替换，不重复输出", () => {
  const raw = [
    ...aiCardEvent(surfaceChunks("turn-2:first_round", "前半句。")),
    ...aiCardEvent(surfaceChunks("turn-2:first_round", "前半句。后半句。")),
  ].join("\n");

  assert.equal(parseFlowerSse(raw).text, "前半句。后半句。");
});

it("清洗时间点小标题、高亮标记和结尾推荐追问", () => {
  const first =
    "\n\n<timestamp-title timestamp=\"00:55\" title=\"英伟达遭股东集体诉讼\"></timestamp-title>\n\n" +
    "正文<mark>重点</mark>内容<mark>标记</mark>。\n\n";
  const second =
    "<timestamp-title timestamp=\"01:10\" title=\"结论\"/>\n\n结尾。\n\n" +
    "想知道平时看直播怎么一眼辨别真假人气吗？我可以教你几个实用小技巧。\n\n";
  const raw = [
    ...aiCardEvent(surfaceChunks("turn-3:text:1", first)),
    ...aiCardEvent(surfaceChunks("turn-3:text:2", second)),
  ].join("\n");

  assert.equal(
    parseFlowerSse(raw).text,
    "[00:55] 英伟达遭股东集体诉讼\n\n正文重点内容标记。\n\n[01:10] 结论\n\n结尾。",
  );
});
