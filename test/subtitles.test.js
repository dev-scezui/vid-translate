import assert from "node:assert/strict";
import { test } from "node:test";
import { toCues } from "../src/lib/subtitles.js";

const seg = (start, end, text) => ({ start, end, text, translation: text });

test("a very short cue stays up long enough to read, without running into the next", () => {
  assert.deepEqual(toCues([seg(0, 0.3, "Hi."), seg(2, 3, "Bye.")]).map((c) => [c.start, c.end]), [[0, 0.8], [2, 3]]);
  assert.deepEqual(toCues([seg(0, 0.3, "Hi."), seg(0.5, 1.5, "Bye.")]).map((c) => [c.start, c.end]), [[0, 0.5], [0.5, 1.5]]);
});

test("cues that are long enough keep their timing", () => {
  assert.deepEqual(toCues([seg(0, 2, "Hello there."), seg(2, 4, "How are you?")]).map((c) => [c.start, c.end]), [[0, 2], [2, 4]]);
});
