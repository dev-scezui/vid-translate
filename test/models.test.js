import assert from "node:assert/strict";
import { test } from "node:test";

/*
 * Which model each task uses: an active row of the models table, otherwise the
 * older .env settings, and TRANSCRIBE_MODEL fixes transcription whatever the table says.
 * config.js reads the environment on import, so it's set first.
 */
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_MODEL", "CLAUDE_EFFORT", "GEMINI_TRANSCRIBE_MODEL", "ADMIN_USERNAME", "ADMIN_PASSWORD"]) {
  delete process.env[name];
}
Object.assign(process.env, {
  TRANSLATE_PROVIDER: "gemini",
  GEMINI_MODEL: "gemini-3.6-flash",
  GEMINI_REASONING_EFFORT: "medium",
  TRANSCRIBE_PROVIDER: "whisper",
  TRANSCRIBE_MODEL: "Systran/faster-whisper-small",
});
const { pickModels, readModel } = await import("../src/models.js");
const { config } = await import("../src/config.js");

const row = (task, provider, model, active, effort = null) => ({ id: Math.random(), task, provider, model, effort, active });

test("with no active row, a task uses the older .env settings", () => {
  const { translation } = pickModels([row("translation", "claude", "claude-opus-5-5", false)]);
  assert.deepEqual(translation, { id: null, provider: "gemini", model: "gemini-3.6-flash", effort: "medium", source: "default" });
  assert.deepEqual(config.modelSettingsInEnv.translation, ["TRANSLATE_PROVIDER", "GEMINI_MODEL", "GEMINI_REASONING_EFFORT"]);
});

test("an active row wins over the .env settings", () => {
  const active = row("translation", "claude", "claude-opus-5-5", true, "low");
  assert.deepEqual(pickModels([active]).translation, { id: active.id, provider: "claude", model: "claude-opus-5-5", effort: "low", source: "dashboard" });
});

test("TRANSCRIBE_MODEL fixes transcription, even over an active row", () => {
  const { transcription } = pickModels([row("transcription", "gemini", "gemini-3.5-transcribe", true)]);
  assert.deepEqual(transcription, { id: null, provider: "whisper", model: "Systran/faster-whisper-small", effort: null, source: "locked" });
});

test("readModel trims and lower-cases what the form sends", () => {
  assert.deepEqual(readModel({ task: "translation", provider: "gemini", model: " gemini-3.6-flash ", effort: " High " }), {
    task: "translation", provider: "gemini", model: "gemini-3.6-flash", effort: "high",
  });
  assert.equal(readModel({ task: "transcription", provider: "whisper", model: "Systran/faster-whisper-small", effort: "" }).effort, null);
});
