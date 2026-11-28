import { createClient } from "@supabase/supabase-js";

/**
 * Data access for users, plans and jobs, backed by Supabase (Postgres).
 * Uses the service-role key, so this must only ever run server-side.
 * Account creation and quota checks run inside Postgres functions (see
 * supabase/migrations) so they stay correct with any number of app servers.
 */

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const anonKey = process.env.SUPABASE_ANON_KEY;
if (!url || !key || !anonKey) {
  throw new Error("Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY (see README: Supabase setup)");
}
// The anon key is sent to every browser, so refuse a secret key pasted in its place.
const isServiceJwt = Buffer.from(anonKey.split(".")[1] ?? "", "base64url").toString().includes('"service_role"');
if (anonKey === key || anonKey.startsWith("sb_secret_") || isServiceJwt) {
  throw new Error("SUPABASE_ANON_KEY is a secret key. Use the anon (publishable) key.");
}

/** What the web page needs to sign users in. Both values are public. */
export const publicConfig = { supabaseUrl: url, supabaseAnonKey: anonKey };

export const supabase = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const USER_COLUMNS = "id, email, plan, created_at";
const JOB_COLUMNS = "id, status, input, video, duration_sec, error, created_at, finished_at";

/** Turn a Supabase/PostgREST error into an Error with an HTTP status. */
function fail(error) {
  // Our SQL functions raise SQLSTATE 'PTxyz' to mean HTTP status xyz.
  let status = 500;
  if (/^PT\d{3}$/.test(error.code ?? "")) status = Number(error.code.slice(2));
  else if (error.code === "23503") status = 400; // foreign key, e.g. unknown plan
  throw Object.assign(new Error(error.message), { status, code: error.code });
}

async function q(promise) {
  const { data, error } = await promise;
  if (error) fail(error);
  return data;
}

// ---- Plans -----------------------------------------------------------------

export const listPlans = () =>
  q(supabase.from("plans").select("id, name, max_video_sec, monthly_translations, history_days, show_ads, stripe_price_id").order("sort"));

// ---- Users -----------------------------------------------------------------

/** The account of a signed-in Google user, created on first use. `email` must be verified by Google. */
export async function signInUser(authUserId, email) {
  const user = await q(supabase.rpc("sign_in_user", { p_auth_user_id: authUserId, p_email: email }));
  return { id: user.id, email: user.email, plan: user.plan, created_at: user.created_at };
}

export const getUserById = (id) =>
  q(supabase.from("users").select(USER_COLUMNS).eq("id", id).maybeSingle());

export const getUserByEmail = (email) =>
  q(supabase.from("users").select(USER_COLUMNS).eq("email", email.toLowerCase()).maybeSingle());

export const setPlan = (userId, plan) =>
  q(supabase.from("users").update({ plan }).eq("id", userId).select(USER_COLUMNS).maybeSingle());

export const getUsage = (userId) => q(supabase.rpc("get_usage", { p_user_id: userId }));

// ---- Jobs ------------------------------------------------------------------

/**
 * Check the user's quota and insert a queued job in one transaction.
 * Throws status 402 when the monthly limit is used up.
 * @returns {Promise<{planName: string, maxVideoSec: number}>}
 */
export const reserveJob = (userId, jobId, input) =>
  q(supabase.rpc("reserve_job", { p_user_id: userId, p_job_id: jobId, p_input: input }));

export const updateJob = (id, patch) =>
  q(supabase.from("jobs").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id));

export const getJobForUser = (id, userId) =>
  q(supabase.from("jobs").select(JOB_COLUMNS).eq("id", id).eq("user_id", userId).maybeSingle());

export const listJobsForUser = (userId, limit = 20) =>
  q(supabase.from("jobs").select(JOB_COLUMNS).eq("user_id", userId).order("created_at", { ascending: false }).limit(limit));

/** Fail (and so refund) jobs whose server died mid-run. Safe to call from every instance. */
export const failStaleJobs = () => q(supabase.rpc("fail_stale_jobs"));

// ---- Billing -----------------------------------------------------------------

const BILLING_COLUMNS = "id, email, plan, stripe_customer_id, stripe_subscription_id, subscription_status";

export const getBillingUser = (id) =>
  q(supabase.from("users").select(BILLING_COLUMNS).eq("id", id).maybeSingle());

export const getPlanById = (id) =>
  q(supabase.from("plans").select("id, name, stripe_price_id").eq("id", id).maybeSingle());

/** Save the Stripe customer id unless one is already set; returns the stored id. */
export async function saveStripeCustomer(userId, customerId) {
  await q(supabase.from("users").update({ stripe_customer_id: customerId }).eq("id", userId).is("stripe_customer_id", null));
  return (await getBillingUser(userId)).stripe_customer_id;
}

/** Apply a Stripe subscription's current state to its user (sets the plan). */
export const applySubscription = (s) =>
  q(
    supabase.rpc("apply_subscription", {
      p_user_id: s.userId ?? null,
      p_customer_id: s.customerId,
      p_subscription_id: s.subscriptionId,
      p_status: s.status,
      p_price_id: s.priceId ?? null,
      p_period_end: s.periodEnd ?? null,
      p_cancel_at_period_end: s.cancelAtPeriodEnd ?? false,
    }),
  );

// ---- Translation history (paid plans) --------------------------------------

/** Save a finished result for `days` days. */
export const saveResult = (jobId, userId, result, days) =>
  q(
    supabase.from("job_results").insert({
      job_id: jobId,
      user_id: userId,
      source_language: result.sourceLanguage ?? null,
      target_language: result.targetLanguage,
      segments: result.segments,
      expires_at: new Date(Date.now() + days * 86400_000).toISOString(),
    }),
  );

const HISTORY_COLUMNS = "job_id, source_language, target_language, created_at, expires_at, jobs(video, input)";

function historyItem(row, withSegments) {
  return {
    id: row.job_id,
    video: row.jobs?.video ?? null,
    url: row.jobs?.input?.url ?? null,
    sourceLanguage: row.source_language,
    targetLanguage: row.target_language,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(withSegments ? { segments: row.segments } : {}),
  };
}

/** Newest first. `before` is an ISO timestamp cursor (the last item's createdAt). */
export async function listHistory(userId, { limit = 20, before } = {}) {
  let query = supabase
    .from("job_results")
    .select(HISTORY_COLUMNS)
    .eq("user_id", userId)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(limit);
  if (before) query = query.lt("created_at", before);
  return (await q(query)).map((r) => historyItem(r, false));
}

export async function getHistoryItem(userId, jobId) {
  const row = await q(
    supabase
      .from("job_results")
      .select(`${HISTORY_COLUMNS}, segments`)
      .eq("user_id", userId)
      .eq("job_id", jobId)
      .gt("expires_at", new Date().toISOString())
      .maybeSingle(),
  );
  return row && historyItem(row, true);
}

/** Delete one saved result, or all of the user's when jobId is omitted. Returns how many were deleted. */
export async function deleteHistory(userId, jobId) {
  let query = supabase.from("job_results").delete().eq("user_id", userId);
  if (jobId) query = query.eq("job_id", jobId);
  const rows = await q(query.select("job_id"));
  return rows.length;
}

export const purgeExpiredHistory = () => q(supabase.rpc("purge_expired_history"));

// ---- Models (admin dashboard) ------------------------------------------------

const MODEL_COLUMNS = "id, task, provider, model, effort, active, created_at";

/** Every model in the list, oldest first; or only the active ones. */
export function listModels({ activeOnly = false } = {}) {
  let query = supabase.from("models").select(MODEL_COLUMNS).order("id");
  if (activeOnly) query = query.eq("active", true);
  return q(query);
}

export const getModel = (id) => q(supabase.from("models").select(MODEL_COLUMNS).eq("id", id).maybeSingle());

/** Throws with code 23505 if the list already has this model. */
export const addModel = ({ task, provider, model, effort }) =>
  q(supabase.from("models").insert({ task, provider, model, effort }).select(MODEL_COLUMNS).single());

export const setModelEffort = (id, effort) =>
  q(supabase.from("models").update({ effort }).eq("id", id).select(MODEL_COLUMNS).maybeSingle());

/** Make this model the one its task uses (and no other). Throws 404 if there is no such model. */
export const activateModel = (id) => q(supabase.rpc("activate_model", { p_id: id }));

/** Delete a model unless it's the active one. Returns whether a row was deleted. */
export async function deleteInactiveModel(id) {
  const rows = await q(supabase.from("models").delete().eq("id", id).eq("active", false).select("id"));
  return rows.length > 0;
}
