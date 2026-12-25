import assert from "node:assert/strict";
import { test } from "node:test";
import { geminiLocales, languageNames, MAX_SPOKEN, readSpokenLanguages, SPOKEN_LANGUAGES } from "../src/lib/languages.js";

test("reads one language, a list, or nothing", () => {
  assert.deepEqual(readSpokenLanguages("ES"), ["es"]);
  assert.deepEqual(readSpokenLanguages(["en", "TL", "en"]), ["en", "tl"]);
  for (const none of [undefined, null, []]) assert.deepEqual(readSpokenLanguages(none), []);
  for (const bad of ["", "english", "fil", 5, {}, ["en", 5], [["en"]]]) {
    assert.throws(() => readSpokenLanguages(bad), { status: 400, message: /ISO-639-1/ });
  }
  assert.throws(() => readSpokenLanguages(["en", "tl", "es", "fr"]), { status: 400, message: /at most 3/ });
});

test("every language on the page has a Gemini locale, and one without turns the hint off", () => {
  for (const code of SPOKEN_LANGUAGES) assert.equal(geminiLocales([code]).length, 1, code);
  assert.deepEqual(geminiLocales(["en", "tl"]), ["en-US", "fil-PH"]);
  assert.deepEqual(geminiLocales(["en", "ta"]), []);
});

test("names fit the 50 characters that translating again allows", () => {
  assert.equal(languageNames([]), null);
  assert.equal(languageNames(["en", "tl"]), "English and Filipino");
  const longest = [...SPOKEN_LANGUAGES].sort((a, b) => languageNames([b]).length - languageNames([a]).length).slice(0, MAX_SPOKEN);
  assert.ok(languageNames(longest).length <= 50, languageNames(longest));
});
