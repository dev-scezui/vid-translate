import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { createClient } from "@supabase/supabase-js";
import OpenAI from "openai";
import Stripe from "stripe";
import { config } from "./config.js";
import { run } from "./lib/exec.js";
import { transcribe } from "./services/transcribe.js";
import * as claude from "./services/translators/claude.js";
import * as gemini from "./services/translators/gemini.js";

/*
 * Checks whether each service the app depends on actually works.
 * By default every API check is a read-only request (no tokens or audio are
 * billed). `live` also sends one tiny translation and one second of audio, which
 * is the only way to catch an exhausted quota or a rejected request.
 *
 * Statuses: ok, warn (works, with a problem), fail, off (not set up, not needed).
 */

const TIMEOUT_MS = 15_000;
const LIVE_TIMEOUT_MS = 60_000;
const TABLES = ["plans", "users", "jobs", "job_results"];
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

const ok = (detail) => ({ status: "ok", detail });
const warn = (detail) => ({ status: "warn", detail });
const fail = (detail) => ({ status: "fail", detail });
const off = (detail) => ({ status: "off", detail });
const clientOptions = { timeout: TIMEOUT_MS, maxRetries: 0 };

async function checkCommand(cmd, versionFlag) {
  const out = await run(cmd, [versionFlag], { timeoutMs: TIMEOUT_MS });
  return ok(out.split("\n")[0].trim().slice(0, 60));
}

function database() {
  const { SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  return url && key ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
}

async function checkDatabase() {
  const db = database();
  if (!db) return fail("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  const problems = [];
  for (const table of TABLES) {
    // Naming the column catches a database that is missing the Google sign-in migration.
    const columns = table === "users" ? "auth_user_id" : "*";
    const { error } = await db.from(table).select(columns).limit(0).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
    if (error) problems.push(`${table}: ${error.message}`);
  }
  return problems.length ? fail(problems.join("; ")) : ok(`tables reachable: ${TABLES.join(", ")}`);
}

async function checkGoogleSignIn() {
  const { SUPABASE_URL: url, SUPABASE_ANON_KEY: key } = process.env;
  if (!url || !key) return fail("Set SUPABASE_URL and SUPABASE_ANON_KEY");
  const res = await fetch(new URL("/auth/v1/settings", url), { headers: { apikey: key }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return fail(`Supabase Auth answered ${res.status}; check SUPABASE_ANON_KEY`);
  const { external = {} } = await res.json();
  if (!external.google) return fail("Turn on the Google provider in Supabase (Authentication -> Sign In / Providers)");
  return external.email
    ? warn("Google is on. Turn off the Email provider too: the app only accepts Google sign-ins")
    : ok("Google provider is on");
}

/** Does an OpenAI-compatible API accept the key and offer the model? */
async function checkModelList({ apiKey, baseURL, model }) {
  const client = new OpenAI({ apiKey, baseURL, ...clientOptions });
  const ids = [];
  for await (const m of client.models.list()) ids.push(m.id.replace(/^models\//, ""));
  return ids.includes(model) ? ok(`key accepted, ${model} available`) : warn(`key accepted, but ${model} is not in the model list`);
}

const missingTranscriptionKey = () =>
  config.transcription.provider === "gemini" ? "Set GEMINI_API_KEY" : "Set GROQ_API_KEY (or TRANSCRIBE_API_KEY)";

async function checkTranscription() {
  const { apiKey, baseURL, model } = config.transcription;
  if (!apiKey) return fail(missingTranscriptionKey());
  return checkModelList({ apiKey, baseURL, model });
}

async function checkClaude() {
  const { provider, model } = config.translation;
  const inUse = provider === "claude";
  const hasKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  if (!hasKey) return inUse ? fail("Set ANTHROPIC_API_KEY") : off("no key set (not in use)");
  const client = new Anthropic(clientOptions);
  if (inUse) {
    await client.models.retrieve(model);
    return ok(`key accepted, ${model} available`);
  }
  await client.models.list({ limit: 1 });
  return ok("key accepted (not in use)");
}

async function checkGemini() {
  const inUse = config.translation.provider === "gemini";
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return inUse ? fail("Set GEMINI_API_KEY") : off("no key set (not in use)");
  const model = inUse ? config.translation.model : process.env.GEMINI_MODEL || "gemini-3.8-flash";
  const result = await checkModelList({ apiKey, baseURL: GEMINI_URL, model });
  return inUse ? result : { ...result, detail: `${result.detail} (not in use)` };
}

async function checkStripe() {
  const { STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: webhookSecret } = process.env;
  if (!key) return off("no key set; paid plans can't be bought");
  const stripe = new Stripe(key, { timeout: TIMEOUT_MS, maxNetworkRetries: 0 });
  const db = database();
  const { data: plans, error } = db
    ? await db.from("plans").select("id, stripe_price_id").abortSignal(AbortSignal.timeout(TIMEOUT_MS))
    : { data: null, error: true };
  const linked = (plans ?? []).filter((p) => p.stripe_price_id);

  const problems = [];
  if (linked.length) {
    for (const p of linked) {
      await stripe.prices.retrieve(p.stripe_price_id).catch((err) => problems.push(`${p.id} price: ${err.message}`));
    }
  } else {
    await stripe.prices.list({ limit: 1 }); // still proves the key works
  }
  if (problems.length) return fail(problems.join("; "));

  if (error) problems.push("couldn't read plan prices from the database");
  else if (!linked.length) problems.push("no plan has a stripe_price_id");
  if (!webhookSecret) problems.push("STRIPE_WEBHOOK_SECRET is not set, so payments won't update plans");
  const mode = /^(sk|rk)_test_/.test(key) ? "test mode" : "live mode";
  return problems.length ? warn(`key accepted (${mode}), but ${problems.join("; ")}`) : ok(`key and ${linked.length} plan price(s) accepted (${mode})`);
}

async function liveTranslation() {
  const { provider, model } = config.translation;
  const { translateChunk } = provider === "gemini" ? gemini : claude;
  const signal = AbortSignal.timeout(LIVE_TIMEOUT_MS);
  const out = await translateChunk([{ id: 0, text: "Hola a todos." }], [], {
    targetLanguage: "English",
    sourceLanguage: "es",
    signal,
  }).catch((err) => {
    if (!signal.aborted) throw err;
    throw new Error(`${model} gave no answer in ${LIVE_TIMEOUT_MS / 1000} s; it may be overloaded or rate-limited`);
  });
  return out.get(0) ? ok(`${model} translated "Hola a todos." as "${out.get(0)}"`) : fail(`${model} returned no translation`);
}

/** One second of silence as a 16 kHz mono WAV file. */
function silentWav() {
  const dataBytes = 32_000;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); // fmt chunk size
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(16_000, 24); // sample rate
  wav.writeUInt32LE(32_000, 28); // bytes per second
  wav.writeUInt16LE(2, 32); // block align
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);
  return wav;
}

async function liveTranscription() {
  if (!config.transcription.apiKey) return fail(missingTranscriptionKey());
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vid-translate-health-"));
  try {
    const file = path.join(dir, "silence.wav");
    await fs.writeFile(file, silentWav());
    await transcribe([{ file, offsetSec: 0, durationSec: 1 }], { signal: AbortSignal.timeout(LIVE_TIMEOUT_MS) });
    return ok(`${config.transcription.model} accepted a test clip`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** @returns {Promise<{ok: boolean, checks: {name: string, status: string, detail: string, ms: number}[]}>} */
export async function runHealthChecks({ live = false } = {}) {
  const list = [
    ["yt-dlp", () => checkCommand(config.ytDlpPath, "--version")],
    ["ffmpeg", () => checkCommand(config.ffmpegPath, "-version")],
    ["ffprobe", () => checkCommand(config.ffprobePath, "-version")],
    ["Database (Supabase)", checkDatabase],
    ["Google sign-in", checkGoogleSignIn],
    [`Transcription (${new URL(config.transcription.baseURL).host})`, checkTranscription],
    ["Claude", checkClaude],
    ["Gemini", checkGemini],
    ["Stripe", checkStripe],
    ...(live
      ? [
          ["Live transcription", liveTranscription],
          [`Live translation (${config.translation.provider})`, liveTranslation],
        ]
      : []),
  ];

  // Checks run together; one failing or hanging service doesn't hide the others.
  const checks = await Promise.all(
    list.map(async ([name, check]) => {
      const started = Date.now();
      const result = await check().catch((err) => fail(String(err.message).replace(/\s+/g, " ").slice(0, 300)));
      return { name, ...result, ms: Date.now() - started };
    }),
  );
  return { ok: checks.every((c) => c.status !== "fail"), checks };
}
