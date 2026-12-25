import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  checkCredentials, clearedSessionCookie, createSession, forgetSignIns, fromAdminPage, limitSignIn, readSession, sessionCookie,
  sessionFromRequest,
} from "./adminSession.js";
import { requireAdmin } from "./auth.js";
import { config } from "./config.js";
import { checkModel } from "./health.js";
import { forgetActiveModels, hasKey, KEY_SETTINGS, pickModels, PROVIDERS, readEffort, readModel } from "./models.js";
import { activateModel, addModel, deleteInactiveModel, getModel, listModels, setModelEffort } from "./store.js";

/*
 * The admin dashboard: a page at ADMIN_PATH (only when ADMIN_USERNAME and
 * ADMIN_PASSWORD are set) and the /api/admin/models endpoints it calls. Those
 * endpoints also take the ADMIN_TOKEN, like the other admin endpoints.
 */
export const adminRouter = express.Router();

const httpError = (status, message) => Object.assign(new Error(message), { status });
const pageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "admin");

// ---- The page and signing in, at ADMIN_PATH -------------------------------------

if (config.admin) {
  const base = config.admin.path;
  const page = express.Router();

  page.use((_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      // Keep the path out of the Referer header of anything the page links to.
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      // Only the page's own script runs, and no other site can frame it.
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    next();
  });

  page.get("/", (req, res) => {
    // The page loads admin.js relative to itself, which needs the trailing slash.
    if (!req.originalUrl.split("?")[0].endsWith("/")) return res.redirect(302, `${base}/`);
    res.sendFile(path.join(pageDir, "index.html"));
  });
  for (const script of ["admin.js", "analytics.js", "dom.js"]) {
    page.get(`/${script}`, (_req, res) => res.sendFile(path.join(pageDir, script)));
  }

  /** GET {ADMIN_PATH}/session -> { username, expiresAt }, or 401 when not signed in. */
  page.get("/session", (req, res) => {
    const session = sessionFromRequest(req);
    if (!session) return res.status(401).json({ error: "Not signed in" });
    res.json(session);
  });

  /** POST {ADMIN_PATH}/login { username, password } -> sets the session cookie. */
  page.post("/login", (req, res) => {
    if (!fromAdminPage(req)) return res.status(403).json({ error: "Sign in from the dashboard page" });
    const wait = limitSignIn(req.ip);
    if (wait) {
      res.set("Retry-After", String(wait));
      return res.status(429).json({ error: `Too many sign-in attempts. Try again in ${Math.ceil(wait / 60)} min.` });
    }
    const { username, password } = req.body ?? {};
    if (!checkCredentials(username, password)) return res.status(401).json({ error: "Wrong username or password" });
    forgetSignIns(req.ip);
    const token = createSession();
    res.set("Set-Cookie", sessionCookie(token)).json(readSession(token));
  });

  page.post("/logout", (req, res) => {
    if (!fromAdminPage(req)) return res.status(403).json({ error: "Sign out from the dashboard page" });
    res.set("Set-Cookie", clearedSessionCookie()).status(204).end();
  });

  adminRouter.use(base, page);
}

// ---- Models (Authorization: Bearer $ADMIN_TOKEN, or a dashboard session) --------

const models = express.Router();
models.use(requireAdmin, (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

async function modelFromParams(req) {
  const row = /^\d{1,15}$/.test(req.params.id) ? await getModel(Number(req.params.id)) : null;
  if (!row) throw httpError(404, "No model with this id");
  return row;
}

/**
 * GET /api/admin/models -> { models, inUse, providers, keys, envSettings }
 * The list, the model each task uses now (inUse.*.source: "dashboard", "default"
 * or "locked"), the providers each task can use, which providers have an API key,
 * and the .env settings that pick each task's default.
 */
models.get("/", async (_req, res) => {
  const rows = await listModels();
  res.json({
    models: rows,
    inUse: pickModels(rows),
    providers: PROVIDERS,
    keys: Object.fromEntries(Object.keys(KEY_SETTINGS).map((provider) => [provider, hasKey(provider)])),
    keySettings: KEY_SETTINGS,
    envSettings: config.modelSettingsInEnv,
  });
});

/** POST /api/admin/models { task, provider, model, effort? } -> 201 with the new row. Nothing uses it until it's activated. */
models.post("/", async (req, res) => {
  const input = readModel(req.body);
  try {
    res.status(201).json(await addModel(input));
  } catch (err) {
    if (err.code === "23505") throw httpError(409, `${input.model} is already in the list`);
    throw err;
  }
});

/** PATCH /api/admin/models/:id { effort } -> the updated row. An empty effort means the model's default. */
models.patch("/:id", async (req, res) => {
  const row = await modelFromParams(req);
  const effort = readEffort(req.body?.effort);
  if (effort && row.task !== "translation") throw httpError(400, "Only translation models take an effort");
  const updated = await setModelEffort(row.id, effort);
  forgetActiveModels();
  res.json(updated);
});

/** POST /api/admin/models/:id/activate -> the row. New jobs use this model for its task. */
models.post("/:id/activate", async (req, res) => {
  const row = await modelFromParams(req);
  if (row.task === "transcription" && config.lockedTranscriber) {
    throw httpError(409, "TRANSCRIBE_MODEL is set on the server, which fixes the transcription model. Remove it to choose one here.");
  }
  if (!hasKey(row.provider)) throw httpError(409, `${KEY_SETTINGS[row.provider]} isn't set on the server, so ${row.model} can't run.`);
  const active = await activateModel(row.id);
  forgetActiveModels();
  res.json(active);
});

/** GET /api/admin/models/:id/check -> { status, detail }: whether the provider accepts the key and offers the model. Nothing is billed. */
models.get("/:id/check", async (req, res) => {
  res.json(await checkModel(await modelFromParams(req)));
});

/** DELETE /api/admin/models/:id -> 204. The model in use can't be deleted. */
models.delete("/:id", async (req, res) => {
  if (/^\d{1,15}$/.test(req.params.id) && (await deleteInactiveModel(Number(req.params.id)))) return res.status(204).end();
  await modelFromParams(req); // 404 if there's no such model
  throw httpError(409, "This model is in use. Choose another one first.");
});

adminRouter.use("/api/admin/models", models);
