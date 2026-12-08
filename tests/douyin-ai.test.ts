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
