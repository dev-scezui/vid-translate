import os from "node:os";
import path from "node:path";

function parseJson(value, name) {
  if (!value) return {};
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${name} must be valid JSON, e.g. {"without_timestamps":"false"}`);
  }
}

/**
 * Which API translates. TRANSLATE_PROVIDER forces one; otherwise it follows the
 * credentials that are set, and Claude wins when both are (or neither is).
 */
function translationSettings(env) {
  const claudeKey = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
  const forced = env.TRANSLATE_PROVIDER?.trim().toLowerCase();
  const provider = forced || (env.GEMINI_API_KEY && !claudeKey ? "gemini" : "claude");

  if (provider === "claude") {
    return {
      provider,
      apiKey: claudeKey, // read by the Anthropic SDK itself; kept here for /health
      model: env.CLAUDE_MODEL || "claude-opus-5-5",
      effort: env.CLAUDE_EFFORT || "medium",
    };
  }
  if (provider === "gemini") {
    return {
      provider,
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL || "gemini-3.8-flash",
      effort: env.GEMINI_REASONING_EFFORT || null, // null = the model's default
    };
  }
  throw new Error(`TRANSLATE_PROVIDER must be "claude" or "gemini", not "${forced}"`);
}

/**
 * Speech-to-text. "whisper" (the default) is any OpenAI-compatible
 * /audio/transcriptions endpoint. "gemini" also labels who is speaking.
 */
function transcriptionSettings(env) {
  const provider = env.TRANSCRIBE_PROVIDER?.trim().toLowerCase() || "whisper";

  if (provider === "whisper") {
    return {
      provider,
      // Defaults to Groq's hosted Whisper; point it at OpenAI or the self-hosted
      // server in compose.whisper.yaml instead by changing these.
      apiKey: env.TRANSCRIBE_API_KEY ?? env.GROQ_API_KEY,
      baseURL: env.TRANSCRIBE_BASE_URL || "https://api.groq.com/openai/v1",
      model: env.TRANSCRIBE_MODEL ?? "whisper-large-v3-turbo",
      // Extra form fields some servers need, as JSON. The self-hosted speaches
      // server needs {"without_timestamps":"false"} to return segment timestamps.
      extraFields: parseJson(env.TRANSCRIBE_EXTRA_FIELDS, "TRANSCRIBE_EXTRA_FIELDS"),
      // Most hosted endpoints cap uploads at 25 MB; chunks are cut below this.
      maxUploadBytes: Number(env.TRANSCRIBE_MAX_BYTES ?? 24 * 1024 * 1024),
    };
  }
  if (provider === "gemini") {
    return {
      provider,
      apiKey: env.GEMINI_API_KEY,
      // Used to list models for /health; transcription uses the native API on the same host.
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
      model: env.GEMINI_TRANSCRIBE_MODEL || "gemini-3.5-transcribe",
      // Limited by length rather than size.
      maxUploadBytes: Infinity,
      // With speaker labels on, the API takes at most 30 minutes of audio per request.
      maxChunkSec: 25 * 60,
    };
  }
  throw new Error(`TRANSCRIBE_PROVIDER must be "whisper" or "gemini", not "${provider}"`);
}

/** How the audio is cleaned up before transcription (filters in services/audio.js). */
function audioCleanupSetting(env) {
  const level = env.AUDIO_CLEANUP?.trim().toLowerCase() || "light";
  if (["off", "light", "denoise"].includes(level)) return level;
  throw new Error(`AUDIO_CLEANUP must be "off", "light" or "denoise", not "${level}"`);
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  tmpDir: process.env.TMP_DIR ?? path.join(os.tmpdir(), "vid-translate"),

  ytDlpPath: process.env.YT_DLP_PATH ?? "yt-dlp",
  ffmpegPath: process.env.FFMPEG_PATH ?? "ffmpeg",
  ffprobePath: process.env.FFPROBE_PATH ?? "ffprobe",
  // Reject videos longer than this (seconds). 0 = no limit.
  maxDurationSec: Number(process.env.MAX_DURATION_SEC ?? 60 * 60),

  audioCleanup: audioCleanupSetting(process.env),

  // Speech-to-text: Whisper or Gemini
  transcription: transcriptionSettings(process.env),

  // Translation: Claude or Gemini
  translation: translationSettings(process.env),
};
