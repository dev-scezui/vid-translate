import assert from "node:assert/strict";
import { test } from "node:test";
import { readSegments } from "../src/lib/transcript.js";

test("keeps only the fields a translation needs", () => {
  const out = readSegments([{ start: 0, end: 2, text: "Hola.", translation: "Hi.", extra: 1 }, { start: 2, end: 3, text: "Sí.", speaker: "A" }], 30);
  assert.deepEqual(out, [{ start: 0, end: 2, text: "Hola." }, { start: 2, end: 3, text: "Sí.", speaker: "A" }]);
});

test("rejects segments that aren't a transcript of this video", () => {
  const cases = [
    [undefined, /non-empty array/],
    [[], /non-empty array/],
    [[{ start: 2, end: 1, text: "x" }], /start and an end/],
    [[{ start: "0", end: 1, text: "x" }], /start and an end/],
    [[{ start: 0, end: 40, text: "x" }], /ends after the video/],
    [[{ start: 0, end: 1, text: 5 }], /text must be text/],
    [[{ start: 0, end: 1, text: "x", speaker: {} }], /speaker/],
    // More text than 60 seconds of speech could hold (videos under a minute get a minute's allowance).
    [Array.from({ length: 2 }, () => ({ start: 0, end: 1, text: "x".repeat(1500) })), /more text/],
    [Array.from({ length: 121 }, () => ({ start: 0, end: 1, text: "x" })), /more segments/],
  ];
  for (const [segments, message] of cases) {
    assert.throws(() => readSegments(segments, 30), (err) => err.status === 400 && message.test(err.message));
  }
});
