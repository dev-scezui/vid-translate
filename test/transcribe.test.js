import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// config.js reads the environment on import, so point it at a fake server first.
let server;
let lastBody = "";
let reply = {};
before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      lastBody = body;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.TRANSCRIBE_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.TRANSCRIBE_API_KEY = "test";
});
after(() => server.close());

const load = () => import("../src/services/transcribe.js");
const sure = { avg_logprob: -0.2, compression_ratio: 1.3, no_speech_prob: 0.01 };
const seg = (start, end, text, fields = sure) => ({ start, end, text, ...fields });
const w = (word, start, end) => ({ word, start, end });

test("splitAtWords cuts at pauses and sentence ends, keeping the text's punctuation", async () => {
  const { splitAtWords } = await load();
  const segments = [seg(0, 6, " Hello there, how are you? Fine.")];
  // Some APIs strip punctuation from words...
  const bare = [w("Hello", 0.5, 0.8), w("there", 0.9, 1.2), w("how", 2.5, 2.7), w("are", 2.8, 2.9), w("you", 3.0, 3.2), w("Fine", 3.3, 3.6)];
  const expected = [
    { start: 0.5, end: 1.2, text: "Hello there," },
    { start: 2.5, end: 3.2, text: "how are you?" },
    { start: 3.3, end: 3.6, text: "Fine." },
  ];
  assert.deepEqual(splitAtWords(segments, bare), expected);
  // ...others keep it, with a leading space (faster-whisper).
  const attached = bare.map((x, i) => ({ ...x, word: " " + ["Hello", "there,", "how", "are", "you?", "Fine."][i] }));
  assert.deepEqual(splitAtWords(segments, attached), expected);
});

test("splitAtWords joins a sentence that Whisper split across segments", async () => {
  const { splitAtWords } = await load();
  const out = splitAtWords(
    [seg(0, 1, " and then"), seg(1, 3, " we went home.")],
    [w("and", 0.1, 0.3), w("then", 0.4, 0.7), w("we", 0.9, 1.1), w("went", 1.2, 1.5), w("home", 1.6, 2)],
  );
  assert.deepEqual(out, [{ start: 0.1, end: 2, text: "and then we went home." }]);
});

test("splitAtWords keeps the spacing of languages written without spaces", async () => {
  const { splitAtWords } = await load();
  const cjk = splitAtWords([seg(0, 4, "你好，世界。今天很好。")], [w("你好，", 0, 0.5), w("世界。", 0.6, 1), w("今天", 1.1, 1.4), w("很好。", 1.5, 2)]);
  assert.deepEqual(cjk.map((s) => s.text), ["你好，世界。", "今天很好。"]);
  const thai = splitAtWords([seg(0, 3, " สวัสดีครับ วันนี้")], [w("สวัสดี", 0, 0.5), w("ครับ", 0.6, 0.9), w("วันนี้", 1, 1.5)]);
  assert.deepEqual(thai.map((s) => s.text), ["สวัสดีครับ วันนี้"]);
});

test("splitAtWords leaves a segment as it is when its words don't match the text", async () => {
  const { splitAtWords } = await load();
  const segments = [seg(0, 3, " It costs five dollars."), seg(3, 5, " Okay.")];
  assert.deepEqual(splitAtWords(segments, [w("It", 0.2, 0.4), w("costs", 0.5, 0.9), w("$5", 1, 2), w("Okay", 3.5, 4)]), [
    { start: 0, end: 3, text: "It costs five dollars." },
    { start: 3.5, end: 4, text: "Okay." },
  ]);
  // No words at all: the segments come through unchanged.
  assert.deepEqual(splitAtWords(segments, []).map((s) => [s.start, s.end]), [[0, 3], [3, 5]]);
});

test("transcribe asks for word timestamps, keeps every line it heard and re-bases times", async () => {
  const { transcribe } = await load();
  reply = {
    text: " Hello there, how are you? Thanks for watching!",
    language: "english",
    segments: [seg(0, 8, " Hello there, how are you?"), seg(8, 30, " Thanks for watching!", { ...sure, no_speech_prob: 0.7 })],
    words: [w("Hello", 1, 1.4), w("there", 1.5, 1.9), w("how", 3, 3.2), w("are", 3.3, 3.4), w("you", 3.5, 3.8), w("Thanks", 20, 20.4), w("for", 20.5, 20.6), w("watching", 20.7, 21)],
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vid-translate-test-"));
  const file = path.join(dir, "chunk.mp3");
  await fs.writeFile(file, "fake audio");
  try {
    const transcriber = { provider: "whisper", model: "whisper-large-v3-turbo" };
    const out = await transcribe([{ file, offsetSec: 600, durationSec: 30 }], { transcriber });
    assert.match(lastBody, /name="model"\r\n\r\nwhisper-large-v3-turbo\r\n/);
    assert.match(lastBody, /name="timestamp_granularities\[\]"\r\n\r\nword\r\n/);
    assert.match(lastBody, /name="timestamp_granularities\[\]"\r\n\r\nsegment\r\n/);
    assert.doesNotMatch(lastBody, /name="language"/);
    assert.deepEqual(out, {
      text: "Hello there, how are you? Thanks for watching!",
      language: "english",
      segments: [
        { start: 601, end: 601.9, text: "Hello there," },
        { start: 603, end: 603.8, text: "how are you?" },
        { start: 620, end: 621, text: "Thanks for watching!" },
      ],
    });
    // Whisper takes one language, so it isn't given one of several.
    await transcribe([{ file, offsetSec: 0, durationSec: 30 }], { transcriber, languages: ["tl"] });
    assert.match(lastBody, /name="language"\r\n\r\ntl\r\n/);
    await transcribe([{ file, offsetSec: 0, durationSec: 30 }], { transcriber, languages: ["en", "tl"] });
    assert.doesNotMatch(lastBody, /name="language"/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
