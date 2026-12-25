import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.GEMINI_API_KEY = "test"; // config.js reads it on import
const { transcribe, uploadLimits } = await import("../src/services/transcribe.js");

/** Transcribe with Google's API replaced by a fake. Returns the request it got and the result. */
async function run(t, languages) {
  let sent;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === "/upload/v1beta/files") return new Response("{}", { headers: { "x-goog-upload-url": "https://upload.invalid/put" } });
    if (pathname === "/put") return Response.json({ file: { name: "files/1", uri: "https://files.invalid/1" } });
    if (init.method === "DELETE") return Response.json({});
    assert.equal(pathname, "/v1beta/interactions");
    sent = JSON.parse(init.body);
    const word = (text, start, end) => ({ type: "word_info", text, start_offset: `${start}s`, end_offset: `${end}s`, speaker: "spk:0" });
    return Response.json({ status: "completed", steps: [{ content: [{ text: "Hey, kumusta ka?", annotations: [word("Hey,", 0, 0.3), word("kumusta", 0.4, 0.8), word("ka?", 0.9, 1)] }] }] });
  });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vid-translate-test-"));
  try {
    const file = path.join(dir, "audio.mp3");
    await fs.writeFile(file, "fake audio");
    const transcriber = { provider: "gemini", model: "gemini-3.5-transcribe" };
    const result = await transcribe([{ file, offsetSec: 0, durationSec: 5 }], { transcriber, languages });
    return { sent, result };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
const mode = { type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] };

test("Gemini gets every language the video is said to be in", async (t) => {
  const { sent, result } = await run(t, ["en", "tl"]);
  assert.deepEqual(sent.generation_config.transcription_config, { language_codes: ["en-US", "fil-PH"], mode });
  assert.deepEqual(result.segments.map((s) => s.text), ["Hey, kumusta ka?"]);
});

test("without languages, Gemini is left to detect them", async (t) => {
  assert.deepEqual((await run(t, undefined)).sent.generation_config.transcription_config, { mode });
});

test("parts sent to Gemini stay under the 15 minutes that speaker labels allow", () => {
  assert.ok(uploadLimits("gemini").maxSec < 15 * 60);
});
