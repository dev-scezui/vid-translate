import crypto from "node:crypto";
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

const GROQ_URL = "https://api.groq.com/openai/v1";

/**
 * API keys and endpoints for each provider. Which model each task uses is chosen
 * in the admin dashboard (see models.js); the keys stay here, out of the database.
 */
function providerSettings(env) {
  return {
    // The Anthropic SDK reads the key itself; it's kept here to tell whether one is set.
    claude: { apiKey: env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN },
    // Google's OpenAI-compatible endpoint. Transcription uses the native API on the same host.
    gemini: { apiKey: env.GEMINI_API_KEY, baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/" },
    // Groq's language models, for translation. Its Whisper models are under `whisper`.
    groq: { apiKey: env.GROQ_API_KEY, baseURL: GROQ_URL },
    // Any OpenAI-compatible /audio/transcriptions endpoint: Groq's hosted Whisper by
    // default, or OpenAI, or the self-hosted server in compose.whisper.yaml.
    whisper: {
      apiKey: env.TRANSCRIBE_API_KEY ?? env.GROQ_API_KEY,
      baseURL: env.TRANSCRIBE_BASE_URL || GROQ_URL,
      // Extra form fields some servers need, as JSON. The self-hosted speaches
      // server needs {"without_timestamps":"false"} to return segment timestamps.
      extraFields: parseJson(env.TRANSCRIBE_EXTRA_FIELDS, "TRANSCRIBE_EXTRA_FIELDS"),
      // Most hosted endpoints cap uploads at 25 MB; chunks are cut below this.
      maxUploadBytes: Number(env.TRANSCRIBE_MAX_BYTES ?? 24 * 1024 * 1024),
    },
  };
}

function oneOf(env, name, allowed) {
  const value = env[name]?.trim().toLowerCase();
  if (value && !allowed.includes(value)) throw new Error(`${name} must be "${allowed.join('" or "')}", not "${value}"`);
  return value || null;
}

/** The .env settings that pick each default model, which older setups use. They apply until a model is chosen in the dashboard. */
const MODEL_SETTINGS = {
  translation: {
    claude: ["TRANSLATE_PROVIDER", "CLAUDE_MODEL", "CLAUDE_EFFORT"],
    gemini: ["TRANSLATE_PROVIDER", "GEMINI_MODEL", "GEMINI_REASONING_EFFORT"],
  },
  transcription: { whisper: ["TRANSCRIBE_PROVIDER"], gemini: ["TRANSCRIBE_PROVIDER", "GEMINI_TRANSCRIBE_MODEL"] },
};

/**
 * The model for each task until one is chosen in the admin dashboard: what the
 * MODEL_SETTINGS say, otherwise a default for the key that is set. For
 * translation, Claude wins when both keys are set (or neither is).
 * @returns {{translation: Model, transcription: Model}} where Model is { provider, model, effort }
 */
function defaultModels(env, providers) {
  const translator =
    oneOf(env, "TRANSLATE_PROVIDER", ["claude", "gemini"]) ?? (providers.gemini.apiKey && !providers.claude.apiKey ? "gemini" : "claude");
  const transcriber = oneOf(env, "TRANSCRIBE_PROVIDER", ["whisper", "gemini"]) ?? "whisper";
  return {
    translation:
      translator === "claude"
        ? { provider: "claude", model: env.CLAUDE_MODEL || "claude-opus-5-5", effort: env.CLAUDE_EFFORT || "medium" }
        : { provider: "gemini", model: env.GEMINI_MODEL || "gemini-3.8-flash", effort: env.GEMINI_REASONING_EFFORT || null },
    transcription:
      transcriber === "gemini"
        ? { provider: "gemini", model: env.GEMINI_TRANSCRIBE_MODEL || "gemini-3.5-transcribe", effort: null }
        : { provider: "whisper", model: "whisper-large-v3-turbo", effort: null },
  };
}

/**
 * TRANSCRIBE_MODEL ties transcription to one Whisper model on TRANSCRIBE_BASE_URL,
 * whatever the dashboard says. compose.whisper.yaml sets it, so audio stays on the
 * self-hosted server.
 */
function lockedTranscriber(env, defaults) {
  const model = env.TRANSCRIBE_MODEL?.trim();
  return model && defaults.transcription.provider === "whisper" ? { provider: "whisper", model, effort: null } : null;
}

/**
 * The admin dashboard, served at a path that isn't linked from anywhere. Off unless
 * ADMIN_USERNAME and ADMIN_PASSWORD are both set. The path only keeps the page out
 * of sight: the password and the login rate limit are what protect it.
 */
function adminSettings(env) {
  const username = env.ADMIN_USERNAME?.trim();
  const password = env.ADMIN_PASSWORD;
  if (!username && !password) return null;
  if (!username || !password) throw new Error("Set both ADMIN_USERNAME and ADMIN_PASSWORD to turn on the admin dashboard");
  if (password.length < 12) throw new Error("ADMIN_PASSWORD must be at least 12 characters");
  const slug = (env.ADMIN_PATH ?? "l0g1n--").trim().replace(/^\/+|\/+$/g, "");
  if (!/^[\w.~-]{4,64}$/.test(slug)) throw new Error('ADMIN_PATH must be 4 to 64 letters, digits or the characters _ . ~ -, e.g. "l0g1n--"');
  // The key that signs session cookies. The service-role key is a long secret every
  // server has (without it, a random key: sessions then end when the server restarts).
  // Mixing in the credentials means changing the password signs every session out.
  const secret = env.SUPABASE_SERVICE_ROLE_KEY || crypto.randomBytes(32);
  return {
    path: `/${slug}`,
    username,
    password,
    sessionKey: crypto.createHmac("sha256", secret).update(`admin-session\0${username}\0${password}`).digest(),
    // Browsers only send a Secure cookie over HTTPS, so it's set when the app is served that way.
    secureCookie: /^https:/i.test(env.APP_URL ?? ""),
  };
}

/** How the audio is cleaned up before transcription (filters in services/audio.js). */
function audioCleanupSetting(env) {
  const level = env.AUDIO_CLEANUP?.trim().toLowerCase() || "light";
  if (["off", "light", "denoise"].includes(level)) return level;
  throw new Error(`AUDIO_CLEANUP must be "off", "light" or "denoise", not "${level}"`);
}

/**
 * Google AdSense, shown to users on plans with show_ads. Off unless both values are set;
 * ADSENSE_CLIENT alone is enough for /ads.txt, which AdSense can check before it approves the site.
 * ADS_PREVIEW=1 instead shows a placeholder where the ad goes, without loading AdSense,
 * to check the layout locally (real ads don't serve on localhost).
 */
function adsSettings(env) {
  if (/^(1|true|yes)$/i.test(env.ADS_PREVIEW?.trim() ?? "")) return { preview: true };
  const client = env.ADSENSE_CLIENT?.trim(), slot = env.ADSENSE_SLOT?.trim();
  if (!client && !slot) return null;
  if (!/^ca-pub-\d{10,20}$/.test(client ?? "")) throw new Error('ADSENSE_CLIENT must look like "ca-pub-1234567890123456"');
  if (!slot) return null; // no ad unit yet: waiting for AdSense to approve the site
  if (!/^\d{5,20}$/.test(slot)) throw new Error('ADSENSE_SLOT must be the ad unit\'s numeric id, e.g. "1234567890"');
  return { client, slot };
}

/** How many reverse proxies sit in front of the server, so req.ip is the visitor's address and not the proxy's. */
function trustProxySetting(env) {
  const hops = env.TRUST_PROXY?.trim() || "0";
  if (!/^\d$/.test(hops)) throw new Error(`TRUST_PROXY must be the number of proxies in front of the server, e.g. 1, not "${hops}"`);
  return Number(hops);
}

const providers = providerSettings(process.env);
const defaults = defaultModels(process.env, providers);

/** The longest video accepted: a plan's limit, or MAX_DURATION_SEC when that is lower. */
export const capVideoSec = (planSec) => (config.maxDurationSec ? Math.min(planSec, config.maxDurationSec) : planSec);

/** While someone has pack minutes, their videos can be this long, even on a plan with a lower limit. */
export const PACK_MAX_VIDEO_SEC = 60 * 60;

export const config = {
  port: Number(process.env.PORT ?? 3000),
  tmpDir: process.env.TMP_DIR ?? path.join(os.tmpdir(), "vid-translate"),

  ytDlpPath: process.env.YT_DLP_PATH ?? "yt-dlp",
  // Proxy for YouTube links only: YouTube often refuses requests from hosting providers' addresses.
  youtubeProxy: process.env.YOUTUBE_PROXY || null,
  ffmpegPath: process.env.FFMPEG_PATH ?? "ffmpeg",
  ffprobePath: process.env.FFPROBE_PATH ?? "ffprobe",
  // Reject videos longer than this (seconds). 0 = no limit.
  maxDurationSec: Number(process.env.MAX_DURATION_SEC ?? 60 * 60),

  audioCleanup: audioCleanupSetting(process.env),

  // API keys and endpoints: { claude, gemini, groq, whisper }
  providers,

  // Models used until the dashboard chooses one, and the .env settings they came from
  defaultModels: defaults,
  modelSettingsInEnv: Object.fromEntries(
    Object.entries(MODEL_SETTINGS).map(([task, byProvider]) => [
      task,
      byProvider[defaults[task].provider].filter((name) => process.env[name]),
    ]),
  ),
  // Transcription fixed by TRANSCRIBE_MODEL, or null
  lockedTranscriber: lockedTranscriber(process.env, defaults),

  // Ads on the free plan: { client, slot } or null
  ads: adsSettings(process.env),
  // The AdSense account named in /ads.txt.
  adsenseClient: process.env.ADSENSE_CLIENT?.trim() || null,

  // Selling plans and minute packs. Off by default: the pages and links for it are then hidden.
  payments: /^(1|true|yes)$/i.test(process.env.PAYMENTS_ENABLED?.trim() ?? ""),

  // Proxies in front of the server (Express's "trust proxy")
  trustProxy: trustProxySetting(process.env),

  // Makes the daily visitor codes in analytics.js. From the service-role key, so every server makes the same ones.
  visitorKey: crypto.createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY || crypto.randomBytes(32)).update("visitors").digest(),

  // Signs results so that only unchanged ones can be shared (share.js). The same on every server, like visitorKey.
  shareKey: crypto.createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY || crypto.randomBytes(32)).update("shares").digest(),

  // The admin dashboard: { path, username, ... } or null when it's off
  admin: adminSettings(process.env),
};
