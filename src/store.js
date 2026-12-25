import { createClient } from "@supabase/supabase-js";
import { capVideoSec, config, PACK_MAX_VIDEO_SEC } from "./config.js";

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
  // The limit messages suggest paying, which only helps while something is for sale.
  const message = config.payments ? error.message : error.message.replace("Upgrade, buy a minute pack or wait until", "Wait until");
  throw Object.assign(new Error(message), { status, code: error.code });
}

async function q(promise) {
  const { data, error } = await promise;
  if (error) fail(error);
  return data;
}

// ---- Plans -----------------------------------------------------------------

/** Every plan. max_video_sec is what this server accepts, so the plan cards never promise more. */
export async function listPlans() {
  const plans = await q(
    supabase.from("plans").select("id, name, max_video_sec, daily_minutes, monthly_minutes, history_days, show_ads, stripe_price_id").order("sort"),
  );
  return plans.map((p) => ({ ...p, max_video_sec: capVideoSec(p.max_video_sec) }));
}

/** The minute packs on sale. */
export const listPacks = () => q(supabase.from("packs").select("id, name, minutes, stripe_price_id").order("sort"));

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

export async function getUsage(userId) {
  const usage = await q(supabase.rpc("get_usage", { p_user_id: userId }));
  if (!usage) return usage;
  const allowed = usage.packMinutes > 0 ? Math.max(usage.maxVideoSec, PACK_MAX_VIDEO_SEC) : usage.maxVideoSec;
  return { ...usage, maxVideoSec: capVideoSec(allowed) };
}

// ---- Jobs ------------------------------------------------------------------

/**
 * Check the user's quota and insert a queued job in one transaction.
 * Throws status 402 when the plan's minutes for the day or month are used up and no pack minutes are
 * left, and 429 when the user has too many unfinished jobs.
 * @returns {Promise<{planName: string, maxVideoSec: number, historyDays: number|null, hasPack: boolean}>}
 */
export const reserveJob = (userId, jobId, input) =>
  q(supabase.rpc("reserve_job", { p_user_id: userId, p_job_id: jobId, p_input: input }));

/**
 * Take a job's video length from the plan's minutes for the day and month, then from their packs,
 * and record it on the job. Throws status 402 when it doesn't fit in what's left.
 */
export const chargeMinutes = (jobId, seconds) =>
  q(supabase.rpc("charge_minutes", { p_job_id: jobId, p_seconds: seconds }));

export const updateJob = (id, patch) =>
  q(supabase.from("jobs").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id));

/** A job as its user sees it: only the first line of an error is meant for them (see pipeline.js). */
const forUser = (job) => job && { ...job, error: job.error?.split("\n")[0] ?? null };

export const getJobForUser = async (id, userId) =>
  forUser(await q(supabase.from("jobs").select(JOB_COLUMNS).eq("id", id).eq("user_id", userId).maybeSingle()));

export const listJobsForUser = async (userId, limit = 20) =>
  (await q(supabase.from("jobs").select(JOB_COLUMNS).eq("user_id", userId).order("created_at", { ascending: false }).limit(limit))).map(forUser);

/** Fail (and so refund) jobs whose server died mid-run. Safe to call from every instance. */
export const failStaleJobs = () => q(supabase.rpc("fail_stale_jobs"));

// ---- Billing -----------------------------------------------------------------

const BILLING_COLUMNS = "id, email, plan, stripe_customer_id, stripe_subscription_id, subscription_status";

export const getBillingUser = (id) =>
  q(supabase.from("users").select(BILLING_COLUMNS).eq("id", id).maybeSingle());

export const getPlanById = (id) =>
  q(supabase.from("plans").select("id, name, stripe_price_id").eq("id", id).maybeSingle());

export const getPackById = (id) =>
  q(supabase.from("packs").select("id, name, minutes, stripe_price_id").eq("id", id).maybeSingle());

/** Record a paid minute pack, or update how much of it was refunded. One row per Stripe Checkout session, so repeats are safe. */
export const savePackPurchase = ({ userId, packId, minutes, minutesRefunded, sessionId }) =>
  q(
    supabase.from("pack_purchases").upsert(
      { user_id: userId, pack_id: packId, minutes, minutes_refunded: minutesRefunded, stripe_session_id: sessionId },
      { onConflict: "stripe_session_id" },
    ),
  );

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

// ---- Translation history (plans with history_days) --------------------------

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

/** Delete one saved result and its shared link, or all of the user's when jobId is omitted. Returns how many results were deleted. */
export async function deleteHistory(userId, jobId) {
  const deleteFrom = (table) => {
    const query = supabase.from(table).delete().eq("user_id", userId);
    return q((jobId ? query.eq("job_id", jobId) : query).select("job_id"));
  };
  await deleteFrom("shared_links"); // first, so a failure can't leave a link to something that looks deleted
  return (await deleteFrom("job_results")).length;
}

export const purgeExpiredHistory = () => q(supabase.rpc("purge_expired_history"));

// ---- Shared links -----------------------------------------------------------

const SHARE_COLUMNS = "id, job_id, user_id, source_language, target_language, created_at, expires_at, jobs(video, input)";

const shareItem = (row) => ({ ...historyItem(row, Boolean(row.segments)), id: row.id, jobId: row.job_id, userId: row.user_id });

/** Share a result, or return the link it already has (one per job). */
export async function addShare({ id, jobId, userId, sourceLanguage, targetLanguage, segments, expiresAt }) {
  const links = () => supabase.from("shared_links");
  await q(links().delete().eq("job_id", jobId).lt("expires_at", new Date().toISOString()));
  const row = {
    id, job_id: jobId, user_id: userId, source_language: sourceLanguage, target_language: targetLanguage, segments, expires_at: expiresAt,
  };
  try {
    return shareItem(await q(links().insert(row).select(SHARE_COLUMNS).single()));
  } catch (err) {
    if (err.code !== "23505") throw err; // unique: this job is already shared
    return shareItem(await q(links().select(SHARE_COLUMNS).eq("job_id", jobId).single()));
  }
}

/** Newest first, without segments. */
export const listShares = async (userId) =>
  (await q(
    supabase.from("shared_links").select(SHARE_COLUMNS).eq("user_id", userId)
      .gt("expires_at", new Date().toISOString()).order("created_at", { ascending: false }).limit(100),
  )).map(shareItem);

/** Anyone's link, for its public page; null once it has expired. */
export async function getShare(id) {
  const row = await q(
    supabase.from("shared_links").select(`${SHARE_COLUMNS}, segments`).eq("id", id)
      .gt("expires_at", new Date().toISOString()).maybeSingle(),
  );
  return row && shareItem(row);
}

/** Delete a link: the user's own, or anyone's when userId is omitted (admin). Returns whether there was one. */
export async function deleteShare(id, userId) {
  let query = supabase.from("shared_links").delete().eq("id", id);
  if (userId) query = query.eq("user_id", userId);
  return (await q(query.select("id"))).length > 0;
}

export const purgeExpiredShares = () =>
  q(supabase.from("shared_links").delete().lt("expires_at", new Date().toISOString()));

// ---- Analytics (admin dashboard) ---------------------------------------------

export const addPageView = (view) => q(supabase.from("page_views").insert(view));

/** Visits, sign-ups and jobs over the last `days` days, summed up in Postgres. */
export const getAnalytics = (days) => q(supabase.rpc("get_analytics", { p_days: days }));

/** The IP addresses seen most recently: [{ ip, views, lastSeen, device, source }]. */
export const getVisitors = (days) => q(supabase.rpc("get_visitors", { p_days: days }));

export const purgeOldPageViews = () => q(supabase.rpc("purge_old_page_views"));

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
