import { config } from "./config.js";

/*
 * Which model translates and which transcribes. The admin dashboard keeps a list
 * of models (the `models` table) and marks one per task as active. A task with no
 * active model uses the server's default (config.defaultModels). Jobs look the
 * choice up when they start, so a switch reaches every server within CACHE_MS.
 *
 * @typedef {{id: number|null, provider: string, model: string, effort: string|null,
 *   source: "dashboard"|"default"|"locked"}} Model
 */

export const TASKS = ["translation", "transcription"];
export const PROVIDERS = { translation: ["claude", "gemini", "groq"], transcription: ["whisper", "gemini"] };

/** The .env setting each provider needs. */
export const KEY_SETTINGS = {
  claude: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  whisper: "GROQ_API_KEY (or TRANSCRIBE_API_KEY)",
};

/** Where a task's model came from, for logs and health checks. */
export const SOURCES = {
  dashboard: "chosen in the admin dashboard",
  default: "default until one is chosen in the admin dashboard",
  locked: "fixed by TRANSCRIBE_MODEL",
};

const CACHE_MS = 30_000;

/** Whether the server has an API key for a provider. */
export const hasKey = (provider) => Boolean(config.providers[provider]?.apiKey);

/**
 * The model each task uses, given rows of the models table (only active ones are looked at).
 * @returns {{translation: Model, transcription: Model}}
 */
export function pickModels(rows) {
  const pick = (task) => {
    const row = rows.find((r) => r.task === task && r.active);
    return row
      ? { id: row.id, provider: row.provider, model: row.model, effort: row.effort, source: "dashboard" }
      : { id: null, ...config.defaultModels[task], source: "default" };
  };
  return {
    translation: pick("translation"),
    transcription: config.lockedTranscriber ? { id: null, ...config.lockedTranscriber, source: "locked" } : pick("transcription"),
  };
}

let cached = null;

/** The models new jobs use. @returns {Promise<{translation: Model, transcription: Model}>} */
export function activeModels() {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.models;
  const entry = { at: Date.now(), models: loadActiveModels() };
  cached = entry;
  // Don't keep a failed lookup: the next job asks the database again.
  entry.models.catch(() => {
    if (cached === entry) cached = null;
  });
  return entry.models;
}

async function loadActiveModels() {
  // Imported here rather than at the top: store.js needs the Supabase settings,
  // and the health check must run (and say what's missing) without them.
  const { listModels } = await import("./store.js");
  try {
    return pickModels(await listModels({ activeOnly: true }));
  } catch (err) {
    // Until the models migration has run, jobs keep the defaults instead of failing.
    // The health check still reports the missing table.
    if (err.code !== "PGRST205") throw err;
    if (!warnedNoTable) console.warn("The models table doesn't exist yet (run supabase/migrations); using the default models.");
    warnedNoTable = true;
    return pickModels([]);
  }
}
let warnedNoTable = false;

/** Call after changing the models table, so this server uses the change at once. */
export function forgetActiveModels() {
  cached = null;
}

// ---- Reading admin input ------------------------------------------------------

const MODEL_ID = /^[A-Za-z0-9._:/@-]{1,120}$/;
const EFFORT = /^[a-z]{1,16}$/;
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

/** An effort from a request body: one lowercase word such as "low", or null for the model's default. */
export function readEffort(value) {
  if (value == null || value === "") return null;
  const effort = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!EFFORT.test(effort)) throw badRequest('`effort` must be one word, such as "low", or empty for the model\'s default');
  return effort;
}

/** A model to add, from a request body: { task, provider, model, effort? }. */
export function readModel(body) {
  const { task, provider, model, effort } = body ?? {};
  if (!TASKS.includes(task)) throw badRequest('`task` must be "translation" or "transcription"');
  if (!PROVIDERS[task].includes(provider)) throw badRequest(`\`provider\` for ${task} must be "${PROVIDERS[task].join('" or "')}"`);
  const id = typeof model === "string" ? model.trim() : "";
  if (!MODEL_ID.test(id)) throw badRequest('`model` must be the provider\'s model id, such as "gemini-3.8-flash"');
  const level = readEffort(effort);
  if (level && task !== "translation") throw badRequest("Only translation models take an effort");
  return { task, provider, model: id, effort: level };
}
