// What the app's pages (index, plans, billing) share: the Google session, calls to
// the API as that user, and a few DOM helpers. Each page loads /lib/supabase.js first,
// and has a #sign-out button in its header, shown while someone is signed in.

let sb = null; // the Supabase client, which keeps the Google session

/**
 * Restore the session in this browser, and follow it. onAccount(account, config) runs
 * once at the start and again when someone signs in or out: account is { id, email }
 * or null, config is GET /api/config. Returns the error if a Google sign-in just failed.
 */
export async function startSession(onAccount) {
  const r = await fetch("/api/config");
  if (!r.ok) throw new Error("The server didn't send its sign-in settings");
  const config = await r.json();
  // Links to the plans and billing pages, hidden until it's known that payments are on.
  for (const link of document.querySelectorAll("[data-payments]")) link.hidden = !config.payments;
  sb = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, { auth: { flowType: "pkce" } });
  const signOutButton = document.getElementById("sign-out");
  signOutButton.onclick = signOut;
  let shown; // the account id on screen; undefined until the first event
  sb.auth.onAuthStateChange((_event, session) => {
    const account = session ? { id: session.user.id, email: session.user.email } : null;
    // Also fires on token renewals and tab focus; only a change of account matters.
    if ((account?.id ?? null) === shown) return;
    shown = account?.id ?? null;
    signOutButton.hidden = !account;
    // Supabase calls can't be made from inside this callback, so continue after it.
    setTimeout(() => onAccount(account, config));
  });
  return (await sb.auth.initialize()).error;
}

export async function signInWithGoogle() {
  const { error } = await sb.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: location.origin + "/", queryParams: { prompt: "select_account" } },
  });
  if (error) notify("Sign-in didn't start", error.message);
}

/** Forget this browser's session. Other devices stay signed in. */
export async function signOut() {
  const { error } = await sb.auth.signOut({ scope: "local" });
  if (error) notify("Couldn't sign out", error.message);
}

/** fetch() as the signed-in user. getSession() renews an expired token first. */
export async function api(path, options = {}) {
  const { data } = await sb.auth.getSession();
  const token = data.session?.access_token;
  return fetch(path, { ...options, headers: { ...options.headers, ...(token && { Authorization: "Bearer " + token }) } });
}

export function el(tag, props = {}, ...kids) { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; }
export function button(label, onclick, className = "") { return el("button", { type: "button", textContent: label, className, onclick }); }

// ---- Dialogs ----
let dialogCount = 0;
/** A modal dialog. Resolves true if the confirm button was used. */
export function ask({ title, body = [], confirm = "OK", cancel, danger = false }) {
  return new Promise((resolve) => {
    const heading = el("h1", { id: "dialog-title-" + ++dialogCount, textContent: title });
    const ok = el("button", { value: "ok", textContent: confirm, className: danger ? "danger solid" : "primary" });
    const actions = el("form", { method: "dialog", className: "actions" });
    // The safe choice gets focus first.
    if (cancel) actions.append(el("button", { value: "cancel", textContent: cancel, autofocus: true }));
    else ok.autofocus = true;
    actions.append(ok);
    const dialog = el("dialog", {}, heading, ...body, actions);
    dialog.setAttribute("aria-labelledby", heading.id);
    dialog.addEventListener("close", () => { dialog.remove(); resolve(dialog.returnValue === "ok"); });
    document.body.append(dialog);
    dialog.showModal();
  });
}
export const notify = (title, message) => ask({ title, body: [el("p", { textContent: message })] });
export async function goTo(endpoint, body) {
  const r = await api(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const j = await r.json(); if (!r.ok) { notify("Billing didn't open", j.error); return; }
  location.href = j.url;
}

/** Stripe amounts are in the currency's smallest unit: cents, or whole yen. */
export function fmtMoney(amount, currency) {
  const format = new Intl.NumberFormat(undefined, { style: "currency", currency });
  return format.format(amount / 10 ** format.resolvedOptions().maximumFractionDigits);
}
