import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import express from "express";

/*
 * The admin dashboard's sign-in and models API, over HTTP. The database is an
 * in-memory list of models; the provider check is mocked.
 */
const src = (path) => new URL(`../src/${path}`, import.meta.url).href;

// config.js reads the environment on import. Clear what a developer's shell might have set.
for (const name of [
  "TRANSLATE_PROVIDER", "TRANSCRIBE_PROVIDER", "TRANSCRIBE_MODEL", "CLAUDE_MODEL", "CLAUDE_EFFORT", "GEMINI_MODEL", "GEMINI_REASONING_EFFORT",
  "GEMINI_TRANSCRIBE_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "TRANSCRIBE_API_KEY", "APP_URL",
]) delete process.env[name];
Object.assign(process.env, {
  ADMIN_USERNAME: "admin",
  ADMIN_PASSWORD: "correct horse battery",
  ADMIN_PATH: "s3cret--path",
  ADMIN_TOKEN: "token-for-scripts",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
  GEMINI_API_KEY: "gemini-key",
  GROQ_API_KEY: "groq-key",
});

let rows, nextId;
const find = (id) => rows.find((r) => r.id === id) ?? null;
mock.module(src("store.js"), {
  namedExports: {
    listModels: async ({ activeOnly = false } = {}) => rows.filter((r) => !activeOnly || r.active).map((r) => ({ ...r })),
    getModel: async (id) => find(id) && { ...find(id) },
    addModel: async (m) => {
      if (rows.some((r) => r.task === m.task && r.provider === m.provider && r.model === m.model)) {
        throw Object.assign(new Error("duplicate key value"), { code: "23505", status: 500 });
      }
      const row = { ...m, id: nextId++, active: false, created_at: new Date().toISOString() };
      rows.push(row);
      return { ...row };
    },
    setModelEffort: async (id, effort) => Object.assign(find(id), { effort }),
    activateModel: async (id) => {
      const row = find(id);
      for (const r of rows) if (r.task === row.task) r.active = r.id === id;
      return { ...row };
    },
    deleteInactiveModel: async (id) => {
      const at = rows.findIndex((r) => r.id === id && !r.active);
      if (at >= 0) rows.splice(at, 1);
      return at >= 0;
    },
    signInUser: async () => assert.fail("not used"),
    supabase: {},
  },
});
mock.module(src("health.js"), { namedExports: { checkModel: async (m) => ({ status: "ok", detail: `checked ${m.model}` }) } });

const { adminRouter } = await import(src("admin.js"));
const { activeModels } = await import(src("models.js"));
const { createSession, readSession } = await import(src("adminSession.js"));

let server, base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use(adminRouter);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  rows = [
    { id: 1, task: "translation", provider: "gemini", model: "gemini-3.8-flash", effort: null, active: false },
    { id: 2, task: "transcription", provider: "whisper", model: "whisper-large-v3-turbo", effort: null, active: false },
  ];
  nextId = 3;
});

const PAGE = "/s3cret--path";
const fromPage = { "X-Admin-Request": "1", "Content-Type": "application/json" };

function call(path, { method = "GET", headers = {}, body, cookie } = {}) {
  return fetch(base + path, {
    method,
    redirect: "manual",
    headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function signIn() {
  const res = await call(`${PAGE}/login`, { method: "POST", headers: fromPage, body: { username: "admin", password: "correct horse battery" } });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie").split(";")[0];
}

test("the page is only at ADMIN_PATH, and is kept out of caches, search engines and frames", async () => {
  const bare = await call(PAGE);
  assert.equal(bare.status, 302);
  assert.equal(bare.headers.get("location"), `${PAGE}/`);

  const page = await call(`${PAGE}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Admin · Video Translate<\/title>/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal((await call(`${PAGE}/admin.js`)).status, 200);

  assert.equal((await call("/l0g1n--/")).status, 404, "the default path isn't used when ADMIN_PATH is set");
});

test("signing in sets an HttpOnly, SameSite=Strict session cookie", async () => {
  const wrong = await call(`${PAGE}/login`, { method: "POST", headers: fromPage, body: { username: "admin", password: "nope" } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("set-cookie"), null);
  const noHeader = await call(`${PAGE}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: { username: "admin", password: "correct horse battery" },
  });
  assert.equal(noHeader.status, 403);

  const res = await call(`${PAGE}/login`, { method: "POST", headers: fromPage, body: { username: "admin", password: "correct horse battery" } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).username, "admin");
  const setCookie = res.headers.get("set-cookie");
  assert.match(setCookie, /^vt_admin=[\w-]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200$/); // no Secure: APP_URL isn't https

  const cookie = setCookie.split(";")[0];
  assert.equal((await call(`${PAGE}/session`, { cookie })).status, 200);
  assert.equal((await call(`${PAGE}/session`)).status, 401);

  const out = await call(`${PAGE}/logout`, { method: "POST", headers: fromPage, cookie });
  assert.equal(out.status, 204);
  assert.match(out.headers.get("set-cookie"), /^vt_admin=; .*Max-Age=0/);
});

test("a forged or expired session is refused", async () => {
  const token = createSession();
  assert.equal(readSession(token).username, "admin");
  const [payload, signature] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ u: "admin", exp: 9_999_999_999 })).toString("base64url");
  assert.equal(readSession(`${forged}.${signature}`), null);
  assert.equal(readSession(`${payload}.${signature.slice(0, -2)}xx`), null);
  assert.equal(readSession(token, Date.now() + 13 * 3600_000), null, "sessions last 12 hours");
  assert.equal((await call("/api/admin/models", { cookie: `vt_admin=${forged}.${signature}` })).status, 401);
});

test("the models API takes a session or the ADMIN_TOKEN, and a session's changes need the dashboard's header", async () => {
  const cookie = await signIn();
  assert.equal((await call("/api/admin/models")).status, 401);
  assert.equal((await call("/api/admin/models", { cookie })).status, 200);

  const body = { task: "translation", provider: "gemini", model: "gemini-3.6-flash", effort: "Medium" };
  const csrf = await call("/api/admin/models", { method: "POST", headers: { "Content-Type": "application/json" }, body, cookie });
  assert.equal(csrf.status, 403, "a cookie alone (as another site's form would send) can't change anything");

  const added = await call("/api/admin/models", { method: "POST", headers: fromPage, body, cookie });
  assert.equal(added.status, 201);
  assert.equal((await added.json()).effort, "medium");

  const script = await call("/api/admin/models", {
    method: "POST",
    headers: { Authorization: "Bearer token-for-scripts", "Content-Type": "application/json" },
    body: { task: "transcription", provider: "gemini", model: "gemini-3.5-transcribe" },
  });
  assert.equal(script.status, 201);
});

test("activating a model makes new jobs use it at once", async () => {
  const cookie = await signIn();
  // Nothing active yet: the default for the keys that are set (only Gemini's).
  assert.deepEqual((await activeModels()).translation, { id: null, provider: "gemini", model: "gemini-3.8-flash", effort: null, source: "default" });

  const added = await (await call("/api/admin/models", {
    method: "POST", headers: fromPage, cookie, body: { task: "translation", provider: "gemini", model: "gemini-3.6-flash", effort: "medium" },
  })).json();
  const res = await call(`/api/admin/models/${added.id}/activate`, { method: "POST", headers: fromPage, cookie });
  assert.equal(res.status, 200);

  const expected = { id: added.id, provider: "gemini", model: "gemini-3.6-flash", effort: "medium", source: "dashboard" };
  assert.deepEqual((await activeModels()).translation, expected, "the cached choice was dropped");
  const listed = await (await call("/api/admin/models", { cookie })).json();
  assert.deepEqual(listed.inUse.translation, expected);
  assert.deepEqual(listed.keys, { claude: false, gemini: true, groq: true, whisper: true });

  const effort = await call(`/api/admin/models/${added.id}`, { method: "PATCH", headers: fromPage, cookie, body: { effort: "" } });
  assert.equal((await effort.json()).effort, null);
  assert.equal((await activeModels()).translation.effort, null);
});

test("a model without its API key can't be activated, and the one in use can't be removed", async () => {
  const cookie = await signIn();
  const claude = await (await call("/api/admin/models", {
    method: "POST", headers: fromPage, cookie, body: { task: "translation", provider: "claude", model: "claude-opus-5-5" },
  })).json();
  const noKey = await call(`/api/admin/models/${claude.id}/activate`, { method: "POST", headers: fromPage, cookie });
  assert.equal(noKey.status, 409);
  assert.match((await noKey.json()).error, /ANTHROPIC_API_KEY isn't set/);

  assert.equal((await call("/api/admin/models/1/activate", { method: "POST", headers: fromPage, cookie })).status, 200);
  const inUse = await call("/api/admin/models/1", { method: "DELETE", headers: fromPage, cookie });
  assert.equal(inUse.status, 409);
  assert.equal((await call(`/api/admin/models/${claude.id}`, { method: "DELETE", headers: fromPage, cookie })).status, 204);
  assert.equal((await call("/api/admin/models/999", { method: "DELETE", headers: fromPage, cookie })).status, 404);

  const duplicate = await call("/api/admin/models", {
    method: "POST", headers: fromPage, cookie, body: { task: "translation", provider: "gemini", model: "gemini-3.8-flash" },
  });
  assert.equal(duplicate.status, 409);

  const check = await call("/api/admin/models/1/check", { cookie });
  assert.deepEqual(await check.json(), { status: "ok", detail: "checked gemini-3.8-flash" });
});

test("models are checked before they reach the database", async () => {
  const cookie = await signIn();
  const add = (body) => call("/api/admin/models", { method: "POST", headers: fromPage, cookie, body });
  const cases = [
    [{ task: "translation", provider: "whisper", model: "x" }, /provider/],
    [{ task: "subtitles", provider: "gemini", model: "x" }, /task/],
    [{ task: "translation", provider: "gemini", model: "bad model id" }, /model/],
    [{ task: "transcription", provider: "gemini", model: "gemini-3.5-transcribe", effort: "low" }, /Only translation models take an effort/],
    [{ task: "translation", provider: "gemini", model: "gemini-x", effort: "very high" }, /effort/],
  ];
  for (const [body, error] of cases) {
    const res = await add(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, error);
  }
});

// Last: it leaves this client locked out.
test("after 5 sign-in attempts, even the right password is refused for a while", async () => {
  const attempt = (password) => call(`${PAGE}/login`, { method: "POST", headers: fromPage, body: { username: "admin", password } });
  for (let i = 0; i < 5; i++) assert.equal((await attempt("guess")).status, 401);
  const locked = await attempt("correct horse battery");
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
});
