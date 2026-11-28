// The admin dashboard. Served from ADMIN_PATH/, so "session", "login" and "logout"
// resolve under that path. Every request carries X-Admin-Request, which the
// server requires before a session cookie may change anything.

const TASKS = ["translation", "transcription"];
const PROVIDER_NAMES = { claude: "Claude", gemini: "Gemini", whisper: "Whisper" };
const HEADERS = { "X-Admin-Request": "1" };

const $ = (selector, root = document) => root.querySelector(selector);
const loginView = $("#login-view");
const dashboard = $("#dashboard");
const loginForm = $("#login");
const loginError = $("#login-error");
const status = $("#status");

let state = null; // the last GET /api/admin/models

class SignedOut extends Error {}

/** Call the server. Throws SignedOut (after showing the sign-in form) when the session has ended. */
async function api(url, { method = "GET", body } = {}) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? HEADERS : { ...HEADERS, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    showLogin("Your session has ended. Sign in again.");
    throw new SignedOut();
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `The server answered ${res.status}`);
  return data;
}

/**
 * Build an element: h("button", { class: "small", onclick }, "Use"). Props are
 * attributes (true = present; null or false = left out) or on* listeners.
 * Falsy children are skipped.
 */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  el.append(...children.filter((c) => c != null && c !== false));
  return el;
}

function announce(message, kind = "ok") {
  status.dataset.kind = kind;
  status.textContent = message;
}

/** Run an action, and report its error (if any) in the status line. */
async function attempt(action) {
  try {
    await action();
  } catch (err) {
    if (!(err instanceof SignedOut)) announce(err.message, "error");
  }
}

// ---- Signing in ---------------------------------------------------------------

function showLogin(message = "") {
  state = null;
  dashboard.hidden = true;
  $("#who").hidden = true;
  loginView.hidden = false;
  loginError.textContent = message;
  $("#username").focus();
}

async function showDashboard(session) {
  loginView.hidden = true;
  $("#who-name").textContent = session.username;
  $("#who").hidden = false;
  dashboard.hidden = false;
  announce("");
  await attempt(load);
}

$("#show-password").addEventListener("change", (event) => {
  $("#current-password").type = event.target.checked ? "text" : "password";
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("button[type=submit]", loginForm);
  button.disabled = true;
  loginError.textContent = "";
  try {
    const res = await fetch("login", {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ username: loginForm.username.value, password: loginForm.password.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      loginError.textContent = data.error ?? `Sign-in failed (${res.status})`;
      loginForm.password.select();
      return;
    }
    loginForm.reset();
    $("#current-password").type = "password";
    await showDashboard(data);
  } catch {
    loginError.textContent = "Couldn't reach the server. Check your connection and try again.";
  } finally {
    button.disabled = false;
  }
});

$("#sign-out").addEventListener("click", async () => {
  await fetch("logout", { method: "POST", headers: HEADERS }).catch(() => {});
  showLogin("You're signed out.");
});

// ---- Models -------------------------------------------------------------------

async function load() {
  state = await api("/api/admin/models");
  for (const task of TASKS) render(task);
}

const section = (task) => $(`section[data-task="${task}"]`);
const describe = (m) => [m.model, m.effort && `effort ${m.effort}`].filter(Boolean).join(", ");

function inUseText(task, inUse) {
  const verb = task === "translation" ? "Translating" : "Transcribing";
  const what = [`${verb} with `, h("strong", {}, describe(inUse)), ` (${PROVIDER_NAMES[inUse.provider]}). `];
  if (inUse.source === "locked") {
    return [...what, "TRANSCRIBE_MODEL in the server's environment fixes this model, so the list below can't change it."];
  }
  if (inUse.source === "default") {
    const settings = state.envSettings[task];
    const from = settings.length ? `the server's .env (${settings.join(", ")})` : "the server's default for the API keys that are set";
    return [...what, `This comes from ${from}. Choose a model below to manage it here.`];
  }
  return what;
}

function render(task) {
  const root = section(task);
  const inUse = state.inUse[task];
  $("[data-in-use]", root).replaceChildren(...inUseText(task, inUse));
  const rows = state.models.filter((m) => m.task === task);
  const columns = task === "translation" ? 5 : 4;
  $("tbody", root).replaceChildren(
    ...(rows.length ? rows.map((m) => modelRow(m, inUse.source === "locked")) : [h("tr", {}, h("td", { colspan: columns, class: "empty" }, "No models yet. Add one below."))]),
  );
}

function modelRow(m, locked) {
  const hasKey = state.keys[m.provider];
  const result = h("span", { class: "result" });
  const useReason = locked ? "Fixed by TRANSCRIBE_MODEL" : !hasKey ? `${state.keySettings[m.provider]} isn't set` : null;
  return h(
    "tr",
    {},
    h("th", { scope: "row" }, h("code", {}, m.model)),
    h(
      "td",
      { "data-label": "Provider" },
      PROVIDER_NAMES[m.provider],
      !hasKey && h("span", { class: "no-key" }, `${state.keySettings[m.provider]} not set`),
    ),
    m.task === "translation" && h("td", { "data-label": "Effort" }, effortInput(m)),
    h(
      "td",
      { "data-label": "Status" },
      m.active
        ? h("span", { class: "chip" }, "In use")
        : h("button", { type: "button", class: "small primary", disabled: Boolean(useReason), title: useReason, onclick: () => attempt(() => activate(m)) }, "Use"),
    ),
    h(
      "td",
      { "data-label": "Actions" },
      h(
        "div",
        { class: "actions" },
        h("button", { type: "button", class: "small", onclick: (e) => { const button = e.currentTarget; attempt(() => check(m, button, result)); } }, "Check"),
        h(
          "button",
          { type: "button", class: "small danger", disabled: m.active, title: m.active ? "Choose another model first" : null, onclick: () => attempt(() => remove(m)) },
          "Remove",
        ),
        result,
      ),
    ),
  );
}

function effortInput(m) {
  const input = h("input", {
    value: m.effort ?? "",
    placeholder: "default",
    list: "efforts",
    pattern: "[a-zA-Z]{1,16}",
    autocomplete: "off",
    spellcheck: "false",
    autocapitalize: "none",
    "aria-label": `Effort for ${m.model}`,
  });
  input.addEventListener("change", () =>
    attempt(async () => {
      if (!input.checkValidity()) {
        input.value = m.effort ?? "";
        throw new Error("Effort is one word, such as low, or empty for the model's default.");
      }
      const updated = await api(`/api/admin/models/${m.id}`, { method: "PATCH", body: { effort: input.value } });
      Object.assign(m, updated);
      if (m.active) Object.assign(state.inUse[m.task], { effort: updated.effort });
      $("[data-in-use]", section(m.task)).replaceChildren(...inUseText(m.task, state.inUse[m.task]));
      announce(`${m.model} now uses ${updated.effort ? `effort ${updated.effort}` : "the model's default effort"}.`);
    }),
  );
  return input;
}

async function activate(m) {
  await api(`/api/admin/models/${m.id}/activate`, { method: "POST" });
  await load();
  announce(`New ${m.task} jobs use ${m.model}.`);
  // The Use button is gone; keep keyboard focus nearby, on the line that names the new model.
  $("[data-in-use]", section(m.task)).focus();
}

async function check(m, button, result) {
  button.disabled = true;
  button.textContent = "Checking…";
  result.textContent = "";
  try {
    const { status: outcome, detail } = await api(`/api/admin/models/${m.id}/check`);
    result.dataset.status = outcome;
    result.textContent = detail;
    announce(`${m.model}: ${detail}`, outcome === "fail" ? "error" : "ok");
  } finally {
    button.disabled = false;
    button.textContent = "Check";
  }
}

async function remove(m) {
  await api(`/api/admin/models/${m.id}`, { method: "DELETE" });
  await load();
  announce(`Removed ${m.model}.`);
  $(".table-wrap", section(m.task)).focus();
}

for (const form of document.querySelectorAll("form.add")) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    attempt(async () => {
      const body = { task: form.dataset.task, provider: form.provider.value, model: form.model.value.trim() };
      if (form.effort) body.effort = form.effort.value.trim().toLowerCase();
      const added = await api("/api/admin/models", { method: "POST", body });
      // reset() (unlike emptying the field) also clears :user-invalid, so the empty field isn't shown as an error.
      form.reset();
      form.provider.value = body.provider;
      await load();
      announce(`Added ${added.model}. Choose Use to switch to it.`);
      form.model.focus();
    });
  });
}

// ---- Start ----------------------------------------------------------------------

const session = await fetch("session", { headers: HEADERS }).then((res) => (res.ok ? res.json() : null), () => null);
if (session) await showDashboard(session);
else showLogin();
