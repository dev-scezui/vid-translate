import assert from "node:assert/strict";
import { test } from "node:test";
import { toSegments } from "../src/lib/segments.js";

const word = (text, start, end, speaker) => ({ text, start, end, speaker });

test("keeps one speaker's words together and starts a new segment for another speaker", () => {
  const out = toSegments([word("Hi", 0, 0.3, "A"), word("there", 0.4, 0.7, "A"), word("Hello", 0.8, 1.1, "B")]);
  assert.deepEqual(out, [
    { start: 0, end: 0.7, text: "Hi there", speaker: "A" },
    { start: 0.8, end: 1.1, text: "Hello", speaker: "B" },
  ]);
});

test("cuts at pauses and sentence ends", () => {
  const out = toSegments([word("One.", 0, 0.5), word("Two", 0.6, 0.9), word("three", 2, 2.4)]);
  assert.deepEqual(out.map((s) => s.text), ["One.", "Two", "three"]);
});

test("joins Chinese and Japanese without spaces, and clamps an end before the start", () => {
  const out = toSegments([word("你好", 0, 0.4), word("世界", 0.5, 0.3)]);
  assert.deepEqual(out, [{ start: 0, end: 0.5, text: "你好世界", speaker: undefined }]);
});

test("uses a word's own separator when it has one", () => {
  const out = toSegments([word("abc", 0, 0.2), { ...word("def", 0.3, 0.5), sep: "" }]);
  assert.equal(out[0].text, "abcdef");
});
