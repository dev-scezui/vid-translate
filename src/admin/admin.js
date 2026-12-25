// The admin dashboard. Served from ADMIN_PATH/, so "session", "login" and "logout"
// resolve under that path. Every request carries X-Admin-Request, which the
// server requires before a session cookie may change anything.
import { renderAnalytics } from "./analytics.js";
import { $, h } from "./dom.js";

const TASKS = ["translation", "transcription"];
const PROVIDER_NAMES = { claude: "Claude (Anthropic)", gemini: "Gemini (Google)", groq: "Groq", whisper: "Whisper" };
const HEADERS = { "X-Admin-Request": "1" };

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

let clearStatus;

/** Show a message at the bottom of the page. Errors stay until the next message; the rest go away by themselves. */
function announce(message, kind = "ok") {
  clearTimeout(clearStatus);
  status.dataset.kind = kind;
  status.textContent = message;
  if (message && kind !== "error") clearStatus = setTimeout(() => announce(""), 8000);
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
  await showView();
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

// ---- Views ----------------------------------------------------------------------

const VIEWS = { analytics: loadAnalytics, models: load };

/** Show the view the address names (#models), or Analytics, and load it afresh. */
async function showView() {
  const name = Object.hasOwn(VIEWS, location.hash.slice(1)) ? location.hash.slice(1) : "analytics";
  for (const view of Object.keys(VIEWS)) {
    $(`#${view}-view`).hidden = view !== name;
    const link = $(`.views a[href="#${view}"]`);
    if (view === name) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  announce("");
  await attempt(VIEWS[name]);
}

addEventListener("hashchange", () => {
  if (!dashboard.hidden) showView();
});

// ---- Analytics ------------------------------------------------------------------

const range = $("#range");
const report = $("#report");
let latestRequest = 0;

async function loadAnalytics() {
  const request = ++latestRequest;
  // The previous numbers stay on screen, dimmed, until the new ones arrive.
  report.ariaBusy = "true";
  try {
    const data = await api(`/api/admin/analytics?days=${range.value}`);
    if (request !== latestRequest) return; // the range changed again meanwhile
    report.hidden = false;
    renderAnalytics(report, data);
  } finally {
    if (request === latestRequest) report.ariaBusy = "false";
  }
}

range.addEventListener("change", () => {
  announce("");
  attempt(loadAnalytics);
});

// ---- Models -------------------------------------------------------------------

const EFFORTS = { "": "Model's default", low: "Low", medium: "Medium", high: "High" };

/** For the form that adds a model: an example id, and where the provider lists its ids. */
const MODEL_IDS = {
  translation: {
    claude: { example: "claude-opus-5-5", list: "https://platform.claude.com/docs/en/about-claude/models/overview" },
    gemini: { example: "gemini-3.8-flash", list: "https://ai.google.dev/gemini-api/docs/models" },
    groq: { example: "openai/gpt-oss-120b", list: "https://console.groq.com/docs/models", note: "Include the maker's name before the slash. The model must support strict structured outputs." },
  },
  transcription: {
    whisper: { example: "whisper-large-v3-turbo", list: "https://console.groq.com/docs/models", note: "Runs on Groq, unless TRANSCRIBE_BASE_URL on the server points somewhere else." },
    gemini: { example: "gemini-3.5-transcribe", list: "https://ai.google.dev/gemini-api/docs/models" },
  },
};

const results = new Map(); // model id -> its last test, { status, detail }

async function load() {
  state = await api("/api/admin/models");
  for (const task of TASKS) render(task);
  $("#tasks").hidden = false;
}

const section = (task) => $(`section[data-task="${task}"]`);
const effortName = (effort) => EFFORTS[effort ?? ""] ?? effort;

function render(task) {
  const root = section(task);
  const inUse = state.inUse[task];
  const rows = state.models.filter((m) => m.task === task);
  // A default or locked model has no id, but may be in the list too. It's shown once, as the one in use.
  const current = rows.find((m) => (inUse.id ? m.id === inUse.id : m.provider === inUse.provider && m.model === inUse.model));
  const others = rows.filter((m) => m !== current).sort((a, b) => state.keys[b.provider] - state.keys[a.provider]);

  $("[data-current]", root).replaceChildren(...currentModel(task, inUse, current));
  $("[data-others-title]", root).textContent = inUse.source === "locked" ? "Other models" : "Switch to another model";
  $("[data-others]", root).replaceChildren(
    ...(others.length ? others.map((m) => otherModel(m, inUse.source === "locked")) : [h("li", { class: "model empty" }, "No other models yet. Add one below.")]),
  );
  for (const option of $("form", root).provider.options) {
    option.textContent = PROVIDER_NAMES[option.value] + (state.keys[option.value] ? "" : ", no API key yet");
  }
}

/** The highlighted box: the model in use, and why it's this one if it wasn't chosen here. `row` is its row in the list, if it has one. */
function currentModel(task, inUse, row) {
  const hasKey = state.keys[inUse.provider];
  const chosenHere = inUse.source === "dashboard";
  const canKeep = inUse.source === "default" && row && hasKey;
  const settings = state.envSettings[task];
  const why = {
    locked: "TRANSCRIBE_MODEL on the server fixes this model. To choose one here, remove that setting and restart the server.",
    default:
      (settings.length ? `Nobody has chosen a model here yet, so the server uses its .env settings (${settings.join(", ")}). ` : "Nobody has chosen a model here yet, so the server picked this one. ") +
      (canKeep ? "Keep it, or switch to another below." : "Choose one below to manage it here."),
  }[inUse.source];
  return [
    h(
      "div",
      { class: "row" },
      h(
        "div",
        { class: "title" },
        h("span", { class: "chip" }, "In use now"),
        h("strong", { class: "name" }, inUse.model),
        h("span", { class: "by" }, PROVIDER_NAMES[inUse.provider], task === "translation" && !chosenHere && ` · Thinking level: ${effortName(inUse.effort)}`),
      ),
      chosenHere && task === "translation" && effortSelect(row),
      h(
        "div",
        { class: "actions" },
        canKeep && h("button", { type: "button", class: "small primary", onclick: () => attempt(() => keep(row, inUse)) }, "Keep this model"),
        row && hasKey && testButton(row),
      ),
    ),
    !hasKey && h("p", { class: "note", "data-status": "fail" }, `New videos will fail: ${state.keySettings[inUse.provider]} isn't set on the server.`),
    why && h("p", { class: "note" }, why),
    row && resultLine(row),
  ].filter(Boolean);
}

function otherModel(m, locked) {
  const hasKey = state.keys[m.provider];
  return h(
    "li",
    { class: "model", "data-model": m.id, tabindex: "-1" },
    h(
      "div",
      { class: "row" },
      h("div", { class: "title" }, h("span", { class: "name" }, m.model), h("span", { class: "by" }, PROVIDER_NAMES[m.provider])),
      m.task === "translation" && effortSelect(m),
      h(
        "div",
        { class: "actions" },
        hasKey && !locked && h("button", { type: "button", class: "small primary", "aria-label": `Use this model: ${m.model}`, onclick: () => attempt(() => activate(m)) }, "Use this model"),
        hasKey && testButton(m),
        // Only while TRANSCRIBE_MODEL overrides it can the chosen model be in this list. The server won't remove it.
        !m.active && h("button", { type: "button", class: "small danger", "aria-label": `Remove ${m.model}`, onclick: () => askToRemove(m) }, "Remove"),
      ),
    ),
    m.active && h("p", { class: "note muted" }, "Chosen here, but TRANSCRIBE_MODEL overrides it."),
    !hasKey && h("p", { class: "note", "data-status": "warn" }, `To use it, set ${state.keySettings[m.provider]} in the server's .env and restart the server.`),
    resultLine(m),
  );
}

let saving = Promise.resolve(); // one save at a time, so quick changes are stored in order

function effortSelect(m) {
  // A level set through the API may be another word than the usual ones.
  const levels = Object.entries({ ...EFFORTS, [m.effort ?? ""]: effortName(m.effort) });
  const select = h(
    "select",
    { "aria-label": `Thinking level for ${m.model}`, autocomplete: "off" },
    ...levels.map(([value, name]) => h("option", { value, selected: value === (m.effort ?? "") }, name)),
  );
  select.addEventListener("change", () => {
    const effort = select.value;
    saving = saving.then(() =>
      attempt(async () => {
        try {
          Object.assign(m, await api(`/api/admin/models/${m.id}`, { method: "PATCH", body: { effort } }));
        } catch (err) {
          select.value = m.effort ?? "";
          throw err;
        }
        announce(`Saved. Thinking level for ${m.model}: ${effortName(m.effort)}.`);
      }),
    );
  });
  return h("label", { class: "level" }, "Thinking level", select);
}

async function activate(m) {
  await api(`/api/admin/models/${m.id}/activate`, { method: "POST" });
  await load();
  announce(`Done. New videos use ${m.model} for ${m.task}.`);
  // The button is gone; keep keyboard focus nearby, on the box that names the new model.
  $("[data-current]", section(m.task)).focus();
}

/** Choose the model the server already uses by default, with the thinking level it has now. */
async function keep(m, inUse) {
  if (m.effort !== inUse.effort) await api(`/api/admin/models/${m.id}`, { method: "PATCH", body: { effort: inUse.effort } });
  await activate(m);
}

// ---- Testing a model

const TEST_RESULTS = { ok: "Test passed", warn: "Might not work", fail: "Test failed" };

function testButton(m) {
  const button = h("button", { type: "button", class: "small", "aria-label": `Test ${m.model}` }, "Test");
  button.addEventListener("click", () =>
    attempt(async () => {
      button.disabled = true;
      button.textContent = "Testing…";
      try {
        const { status: outcome } = await test(m);
        announce(`${m.model}: ${TEST_RESULTS[outcome].toLowerCase()}.`, outcome === "ok" ? "ok" : "error");
      } finally {
        button.disabled = false;
        button.textContent = "Test";
      }
    }),
  );
  return button;
}

function showResult(line, m) {
  const result = results.get(m.id);
  if (!result) return;
  line.dataset.status = result.status;
  line.textContent = `${TEST_RESULTS[result.status]}: ${result.detail}`;
}

function resultLine(m) {
  const line = h("p", { class: "note", "data-result": m.id });
  showResult(line, m);
  return line;
}

/** Ask the provider about a model, and show the answer under it. */
async function test(m) {
  const result = await api(`/api/admin/models/${m.id}/check`);
  results.set(m.id, result);
  const line = $(`[data-result="${m.id}"]`); // looked up now: the list may have been drawn again meanwhile
  if (line) showResult(line, m);
  return result;
}

// ---- Removing a model

const removeDialog = $("#remove-dialog");
let removing = null;

function askToRemove(m) {
  removing = m;
  $("[data-name]", removeDialog).textContent = m.model;
  removeDialog.showModal();
}

removeDialog.addEventListener("close", () => {
  const confirmed = removeDialog.returnValue === "remove";
  removeDialog.returnValue = ""; // Esc doesn't set one, so an old answer could be read again
  if (confirmed) attempt(() => remove(removing));
});

async function remove(m) {
  await api(`/api/admin/models/${m.id}`, { method: "DELETE" });
  await load();
  announce(`Removed ${m.model}.`);
  $("[data-others-title]", section(m.task)).focus();
}

// ---- Adding a model

for (const form of document.querySelectorAll(".add form")) {
  const { task } = form.dataset;
  const showHint = () => {
    const { example, list, note } = MODEL_IDS[task][form.provider.value];
    $("[data-hint]", form).replaceChildren(
      "For example ", h("code", {}, example), ". ", note ? `${note} ` : "",
      h("a", { href: list, target: "_blank", rel: "noreferrer" }, "Find model ids (opens a new tab)"),
    );
  };
  form.provider.addEventListener("change", showHint);
  showHint();

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const button = $("button[type=submit]", form);
    const error = $("[data-error]", form);
    button.disabled = true;
    announce("");
    error.textContent = "";
    attempt(async () => {
      let added;
      try {
        added = await api("/api/admin/models", { method: "POST", body: readForm(form) });
      } catch (err) {
        if (err instanceof SignedOut) throw err;
        error.textContent = err.message; // next to the button, where a pop-up could cover it
        form.model.focus();
        return;
      }
      await showAdded(added, form, showHint);
    }).finally(() => (button.disabled = false));
  });
}

function readForm(form) {
  const body = { task: form.dataset.task, provider: form.provider.value, model: form.model.value.trim() };
  if (form.effort) body.effort = form.effort.value;
  return body;
}

/** Put a model that was just added on the page, and test it. */
async function showAdded(added, form, showHint) {
  // reset() (unlike emptying the field) also clears :user-invalid, so the empty field isn't shown as an error.
  form.reset();
  showHint();
  await load();
  form.closest("details").open = false;
  // A model the server already uses by default moves to the box at the top instead of the list.
  ($(`[data-model="${added.id}"]`) ?? $("[data-current]", section(added.task))).focus();
  if (!state.keys[added.provider]) return announce(`Added ${added.model}. It needs an API key before you can use it.`);
  announce(`Added ${added.model}. Testing it…`);
  const { status: outcome } = await test(added);
  if (outcome === "ok") announce(`Added ${added.model}, and the test passed. It isn't used until you choose it.`);
  else announce(`Added ${added.model}, but it ${outcome === "warn" ? "might not work" : "failed the test"}. See the note under it.`, "error");
}

// ---- Start ----------------------------------------------------------------------

const session = await fetch("session", { headers: HEADERS }).then((res) => (res.ok ? res.json() : null), () => null);
if (session) await showDashboard(session);
else showLogin();
