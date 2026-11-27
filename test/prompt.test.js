import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNotesPrompt, buildUserPrompt } from "../src/services/translators/shared.js";

const chunk = [{ id: 0, text: "hola" }];

test("the prompt gives the video's title, uploader and a shortened description as background", () => {
  const prompt = buildUserPrompt(chunk, {}, {
    targetLanguage: "English",
    video: { title: "Tacos en CDMX", uploader: "Chef Ana", description: "x".repeat(5000) },
  });
  assert.match(prompt, /^About the video \(background only, do not translate\):\n<video>\nTitle: Tacos en CDMX\nUploader: Chef Ana\nDescription: x{1000}\n<\/video>\n\nTranslate /);
});

test("the prompt has no video block without video details", () => {
  for (const video of [undefined, { title: null, uploader: null, description: "  " }]) {
    assert.match(buildUserPrompt(chunk, {}, { targetLanguage: "English", video }), /^Translate these 1 transcript segments into English\./);
  }
});

test("the prompt shows the notes and the lines on both sides of the part", () => {
  const prompt = buildUserPrompt(chunk, { before: [{ text: "antes" }], after: [{ text: "después" }] }, { targetLanguage: "English", notes: "Use informal you." });
  assert.match(prompt, /^Notes on the whole video:\n<notes>\nUse informal you\.\n<\/notes>\n\nFor context only .*\n<context>\nantes\n<\/context>\n\nTranslate /);
  assert.match(prompt, /<\/segments>\n\nFor context only \(translated separately, do not include in your output\), the segments right after these are:\n<following>\ndespués\n<\/following>$/);
});

test("the notes prompt has the whole transcript, with speakers when known", () => {
  const prompt = buildNotesPrompt([{ text: "hola", speaker: "A" }, { text: "qué tal" }], { targetLanguage: "English", sourceLanguage: "es", video: { title: "Tacos" } });
  assert.match(prompt, /<video>\nTitle: Tacos\n<\/video>\n\nWrite the notes for translating this transcript from es into English\.\n<transcript>\n\[A\] hola\nqué tal\n<\/transcript>$/);
});
