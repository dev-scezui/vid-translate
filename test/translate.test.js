import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";

/*
 * Runs translateSegments with the Claude provider against a fake Anthropic API
 * that streams back a translation of each line ("T:" + text), or notes. The same
 * server also stands in for Groq, which answers without streaming.
 */
let server;
let requests = [];
let notesStatus = 200;
let groqFinish = "stop";

function sse(res, text) {
  const events = [
    ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", { type: "message_stop" }],
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""));
}

function groqReply(res, json) {
  requests.push(json);
  const [system, user] = json.messages.map((m) => m.content);
  const reply = system.startsWith("You prepare")
    ? { notes: "Call the host Ana." }
    : { translations: JSON.parse(/<segments>\n(.*)\n<\/segments>/s.exec(user)[1]).map((s) => ({ id: s.id, text: `G:${s.text}` })) };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: groqFinish, message: { role: "assistant", content: JSON.stringify(reply) } }] }));
}

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const json = JSON.parse(body);
      if (req.url === "/groq/chat/completions") return groqReply(res, json);
      const user = json.messages[0].content;
      requests.push({ system: json.system, user });
      if (json.system.startsWith("You prepare")) {
        if (notesStatus !== 200) {
          res.writeHead(notesStatus, { "content-type": "application/json" });
          return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad request" } }));
        }
        return sse(res, JSON.stringify({ notes: "Call the host Ana. Use informal you." }));
      }
      const segments = JSON.parse(/<segments>\n(.*)\n<\/segments>/s.exec(user)[1]);
      sse(res, JSON.stringify({ translations: segments.map((s) => ({ id: s.id, text: `T:${s.text}` })) }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.ANTHROPIC_API_KEY = "test";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  const { config } = await import("../src/config.js");
  config.providers.groq = { apiKey: "test", baseURL: `${process.env.ANTHROPIC_BASE_URL}/groq` };
});
after(() => server.close());
beforeEach(() => {
  requests = [];
  notesStatus = 200;
  groqFinish = "stop";
});

const lines = (n) => Array.from({ length: n }, (_, i) => ({ start: i, end: i + 1, text: `line ${i}` }));
const translate = async (segments, extra = {}) => {
  const { translateSegments } = await import("../src/services/translate.js");
  const progress = [];
  const translator = { provider: "claude", model: "claude-opus-5-5", effort: "medium" };
  const out = await translateSegments(segments, { translator, targetLanguage: "English", onProgress: (p) => progress.push(p), ...extra });
  return { out, progress };
};

test("a short video is translated in one request, without notes", async () => {
  const { out } = await translate(lines(3));
  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0].user, /<notes>/);
  assert.deepEqual(out.map((s) => s.translation), ["T:line 0", "T:line 1", "T:line 2"]);
});

test("a long video gets notes from the whole transcript, and every part gets them", async () => {
  const { out } = await translate(lines(150), { video: { title: "Ana cooks" } });
  const [notes, ...parts] = requests;
  assert.match(notes.system, /^You prepare/);
  assert.match(notes.user, /Title: Ana cooks/);
  assert.match(notes.user, /line 0\n[\s\S]*line 149\n<\/transcript>$/);
  assert.equal(parts.length, 2);
  for (const part of parts) assert.match(part.user, /<notes>\nCall the host Ana\. Use informal you\.\n<\/notes>/);
  // The first part sees the lines after it; the second, the lines before it.
  const first = parts.find((p) => p.user.includes('"id":0,'));
  const second = parts.find((p) => p.user.includes('"id":100,'));
  assert.match(first.user, /<following>\nline 100\nline 101\nline 102\nline 103\nline 104\n<\/following>$/);
  assert.match(second.user, /<context>\nline 95\nline 96\nline 97\nline 98\nline 99\n<\/context>/);
  assert.equal(out[149].translation, "T:line 149");
});

test("if the notes request fails, the video is still translated, with a warning", async () => {
  notesStatus = 400;
  const { out, progress } = await translate(lines(150));
  assert.ok(progress.some((p) => /^Translating without notes on the whole video:/.test(p.warning ?? "")));
  assert.equal(requests.filter((r) => /<notes>/.test(r.user)).length, 0);
  assert.equal(out.filter((s) => s.translation.startsWith("T:")).length, 150);
});

const groqModel = { provider: "groq", model: "openai/gpt-oss-120b", effort: null };

test("Groq translates a long video in parts, with a schema, no streaming and room for the reply", async () => {
  const { out } = await translate(lines(150), { translator: groqModel });
  assert.equal(requests.length, 3); // the notes and two parts
  for (const r of requests) {
    assert.equal(r.model, "openai/gpt-oss-120b");
    assert.equal(r.response_format.json_schema.strict, true);
    assert.ok(!r.stream);
    assert.ok(!("reasoning_effort" in r));
    assert.ok(r.max_completion_tokens >= 4096 && r.max_completion_tokens <= 16_384);
  }
  assert.match(requests[1].messages[1].content, /<notes>\nCall the host Ana\.\n<\/notes>/);
  assert.deepEqual(out.map((s) => s.translation), lines(150).map((s) => `G:${s.text}`));
});

test("Groq gets the model's effort, and a cut-off reply is an error", async () => {
  groqFinish = "length";
  await assert.rejects(translate(lines(3), { translator: { ...groqModel, effort: "low" } }), /cut off/);
  assert.equal(requests[0].reasoning_effort, "low");
});
