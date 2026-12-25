import assert from "node:assert/strict";
import { test } from "node:test";
import { callWithRetry } from "../src/lib/apiRetry.js";
import { publicError, publicWarning } from "../src/lib/publicMessages.js";

const TOOLS = /yt-?dlp|ffmpeg|whisper|gemini|groq|claude|gpt|llama|_API_KEY|ERROR/i;
const say = (message, stage, extra) => publicError(Object.assign(new Error(message), extra), stage);

test("link errors say what to do, without the downloader's output", () => {
  const failed = (text) => say(`yt-dlp failed (exit 1): ERROR: ${text}`, "fetching_info");
  assert.match(failed("Unsupported URL: https://example.com/"), /isn't supported/);
  assert.match(failed("[Instagram] abc: Requested content is not available, rate-limit reached or login required"), /Only public videos/);
  assert.match(failed("[youtube] abc: Video unavailable"), /isn't available/);
  assert.match(failed("[youtube] abc: Private video. Sign in if you've been granted access to this video"), /is private/);
  assert.match(failed("[TikTok] abc: Unable to extract webpage data"), /Couldn't read this link/);
});

test("a site limiting our requests isn't reported as a private or deleted video", () => {
  for (const text of [
    "[youtube] abc: Sign in to confirm you\u2019re not a bot. Use --cookies-from-browser or --cookies for the authentication.",
    "[youtube] abc: Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube for up to an hour.",
    "[youtube] abc: Unable to download webpage: HTTP Error 429: Too Many Requests",
  ]) {
    assert.match(say(`yt-dlp failed (exit 1): ERROR: ${text}`, "fetching_info"), /limiting our requests/);
  }
});

test("no stage's error names a tool or model", () => {
  for (const stage of ["queued", "fetching_info", "downloading", "extracting_audio", "transcribing", "translating"]) {
    for (const message of ['"yt-dlp" not found - is it installed and on PATH?', "ffmpeg failed (exit 1): bad", "Set GROQ_API_KEY to translate with Groq", "gemini-3.6-flash failed after 6 attempts: 503 overloaded"]) {
      assert.doesNotMatch(say(message, stage), TOOLS);
    }
  }
});

test("messages written for the user are kept", () => {
  assert.equal(say("Video is 5m00s long; upgrade", "fetching_info", { expected: true }), "Video is 5m00s long; upgrade");
  assert.equal(say("not enough minutes left", "fetching_info", { status: 402 }), "not enough minutes left");
  assert.equal(say("detail", "fetching_info", { publicMessage: "Shown" }), "Shown");
});

test("a used-up quota keeps the time to try again", async () => {
  const limit = (message) => callWithRetry(() => Promise.reject(Object.assign(new Error(message), { status: 429 })), { service: "gemini-3.6-flash" }).catch((err) => err);
  assert.equal(publicError(await limit("Rate limit. Please try again in 2h5m10s."), "translating"), "Translating is at its limit right now. Try again in 2h 6m.");
  assert.equal(publicError(await limit("Requests per day exceeded"), "transcribing"), "Transcribing is at its limit right now. Try again later.");
});

test("retry warnings keep the wait but not the service", async () => {
  const warnings = [];
  let calls = 0;
  await callWithRetry(
    async () => { if (++calls === 1) throw Object.assign(new Error("Slow down, try again in 10ms"), { status: 429 }); },
    { service: "whisper-large-v3-turbo", onRetry: (w) => warnings.push(w) },
  );
  assert.match(warnings[0], TOOLS);
  assert.equal(publicWarning(warnings[0]), "This is taking longer than usual. Retrying in 1s (attempt 2 of 5)");
  assert.doesNotMatch(publicWarning("Translating without notes on the whole video: gemini-3.6-flash failed"), TOOLS);
});
