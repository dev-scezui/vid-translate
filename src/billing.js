import express from "express";
import Stripe from "stripe";
import { requireUser } from "./auth.js";
import { capVideoSec, config, PACK_MAX_VIDEO_SEC } from "./config.js";
import {
  applySubscription, getBillingUser, getPackById, getPlanById, listPacks, listPlans, savePackPurchase, saveStripeCustomer,
} from "./store.js";

/*
 * Stripe subscriptions:
 *  1. POST /api/billing/checkout { plan } -> Stripe Checkout URL (new subscribers)
 *  2. Stripe calls POST /api/stripe/webhook -> we fetch the subscription and set the user's plan
 *  3. POST /api/billing/portal -> Stripe Customer Portal URL (upgrade, downgrade, cancel, update card)
 * Minute packs are one-time payments through the same checkout ({ pack } instead of
 * { plan }). The webhook records each paid session, and any refund of it.
 * Prices and amounts live in Stripe; each paid row in `plans` and `packs` points at a Stripe Price id.
 *
 * All of it is off unless PAYMENTS_ENABLED is set. Only the webhook always answers,
 * so what someone already paid for keeps being recorded.
 */

const secretKey = process.env.STRIPE_SECRET_KEY;
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const appUrl = (process.env.APP_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, "");

export const stripe = secretKey
  ? new Stripe(secretKey, {
      // Optional: point at stripe-mock (github.com/stripe/stripe-mock) for offline tests.
      ...(process.env.STRIPE_API_HOST && {
        host: process.env.STRIPE_API_HOST,
        port: process.env.STRIPE_API_PORT,
        protocol: process.env.STRIPE_API_PROTOCOL ?? "https",
      }),
    })
  : null;

const ACTIVE = new Set(["active", "trialing", "past_due"]);

function requireStripe(_req, res, next) {
  if (!config.payments) return res.status(503).json({ error: "Payments are turned off" });
  if (!stripe) return res.status(503).json({ error: "Billing is not configured (set STRIPE_SECRET_KEY)" });
  next();
}

/** Fetch a subscription from Stripe and apply its current state. Safe to repeat. */
async function syncSubscription(subscriptionId, userId) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const item = sub.items.data[0];
  return applySubscription({
    userId: userId ?? sub.metadata?.user_id ?? null,
    customerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
    subscriptionId: sub.id,
    status: sub.status,
    priceId: item?.price?.id,
    periodEnd: item?.current_period_end ? new Date(item.current_period_end * 1000).toISOString() : null,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end || sub.cancel_at),
  });
}

/**
 * Record a minute pack from its Checkout session, as Stripe has it now: only once
 * it's paid, and less what was refunded. Safe to repeat.
 */
async function syncPackPurchase(sessionId) {
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent.latest_charge"] });
  // Written by our checkout below. The minutes are the ones on offer when the user paid.
  const { user_id: userId, pack_id: packId, minutes } = session.metadata ?? {};
  if (session.mode !== "payment" || !packId || session.payment_status === "unpaid") return;
  const charge = session.payment_intent?.latest_charge; // none if a promotion code made it free
  const refunded = charge?.amount ? charge.amount_refunded / charge.amount : 0;
  await savePackPurchase({
    userId, packId, minutes: Number(minutes), minutesRefunded: Number((minutes * refunded).toFixed(2)), sessionId: session.id,
  });
}

async function getOrCreateCustomer(user) {
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await stripe.customers.create(
    { email: user.email, metadata: { user_id: user.id } },
    // Two concurrent checkouts for one user create a single customer.
    { idempotencyKey: `customer-${user.id}` },
  );
  return saveStripeCustomer(user.id, customer.id);
}

// Prices from Stripe, each cached briefly. A price that couldn't be loaded is null.
const PRICE_CACHE_MS = 10 * 60 * 1000;
const priceCache = new Map();
async function priceDetails(id) {
  if (!stripe || !id) return null;
  const cached = priceCache.get(id);
  if (cached && Date.now() - cached.at < PRICE_CACHE_MS) return cached.price;
  let price = null;
  try {
    const p = await stripe.prices.retrieve(id);
    price = { amount: p.unit_amount, currency: p.currency, interval: p.recurring?.interval ?? null };
  } catch (err) {
    console.error(`Could not load Stripe price ${id}:`, err.message);
  }
  priceCache.set(id, { at: Date.now(), price });
  return price;
}

/** A plan or pack as the API shows it: its Stripe price instead of the price's id. */
const withPrice = async ({ stripe_price_id, ...item }) => ({
  ...item,
  paid: Boolean(stripe_price_id),
  purchasable: Boolean(config.payments && stripe && stripe_price_id),
  price: await priceDetails(stripe_price_id),
});

export const billingRouter = express.Router();

/** While payments are off, old links to their pages lead home. Mounted before the static files. */
billingRouter.get(["/plans", "/plans.html", "/billing", "/billing.html"], (_req, res, next) => (config.payments ? next() : res.redirect("/")));

/** Stripe webhook. Needs the raw body for signature checks, so mount this router before express.json(). */
billingRouter.post("/api/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!stripe || !webhookSecret) return res.status(503).send("Billing is not configured");

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.get("stripe-signature"), webhookSecret);
  } catch (err) {
    return res.status(400).send(`Webhook signature verification failed: ${err.message}`);
  }

  try {
    const obj = event.data.object;
    switch (event.type) {
      case "checkout.session.completed":
        if (obj.mode === "subscription" && obj.subscription) {
          await syncSubscription(obj.subscription, obj.client_reference_id);
        } else if (obj.mode === "payment") {
          await syncPackPurchase(obj.id);
        }
        break;
      case "checkout.session.async_payment_succeeded": // slower payment methods, e.g. bank debits
        if (obj.mode === "payment") await syncPackPurchase(obj.id);
        break;
      case "charge.refunded": {
        // Also sent for subscription payments, whose refunds don't change the plan.
        if (!obj.payment_intent) break;
        const { data } = await stripe.checkout.sessions.list({ payment_intent: obj.payment_intent, limit: 1 });
        if (data[0]?.mode === "payment") await syncPackPurchase(data[0].id);
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
      case "customer.subscription.paused":
      case "customer.subscription.resumed":
        await syncSubscription(obj.id);
        break;
      default:
        break; // not subscribed to anything else
    }
    res.json({ received: true });
  } catch (err) {
    // A non-2xx makes Stripe retry with backoff for up to 3 days.
    console.error(`[stripe ${event.type} ${event.id}]`, err);
    res.status(500).send("Webhook handler failed");
  }
});

billingRouter.get("/api/plans", async (_req, res) => {
  res.json(await Promise.all((await listPlans()).map(withPrice)));
});

billingRouter.get("/api/packs", async (_req, res) => {
  const packs = await Promise.all((await listPacks()).map(withPrice));
  res.json(packs.map((p) => ({ ...p, max_video_sec: capVideoSec(PACK_MAX_VIDEO_SEC) })));
});

/** POST /api/billing/checkout { plan } or { pack } -> { url } of a Stripe Checkout page. */
billingRouter.post("/api/billing/checkout", express.json(), requireStripe, requireUser, async (req, res) => {
  if (req.body?.pack) return checkoutPack(req, res);
  const plan = await getPlanById(String(req.body?.plan ?? ""));
  if (!plan?.stripe_price_id) return res.status(400).json({ error: "That plan can't be purchased" });

  const user = await getBillingUser(req.user.id);
  if (ACTIVE.has(user.subscription_status)) {
    return res.status(409).json({ error: "You already have a subscription. Use the billing portal to change plans.", portal: "/api/billing/portal" });
  }

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: await getOrCreateCustomer(user),
    line_items: [{ price: plan.stripe_price_id, quantity: 1 }],
    client_reference_id: user.id,
    subscription_data: { metadata: { user_id: user.id } },
    allow_promotion_codes: true,
    success_url: `${appUrl}/?checkout=success`,
    cancel_url: `${appUrl}/plans?checkout=cancelled`,
  });
  res.json({ url: session.url });
});

/** A minute pack is paid once, whatever plan the user is on. */
async function checkoutPack(req, res) {
  const pack = await getPackById(String(req.body.pack));
  if (!pack?.stripe_price_id) return res.status(400).json({ error: "That minute pack can't be purchased" });

  const user = await getBillingUser(req.user.id);
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    customer: await getOrCreateCustomer(user),
    line_items: [{ price: pack.stripe_price_id, quantity: 1 }],
    client_reference_id: user.id,
    metadata: { user_id: user.id, pack_id: pack.id, minutes: String(pack.minutes) },
    allow_promotion_codes: true,
    success_url: `${appUrl}/?checkout=success&pack=1`,
    cancel_url: `${appUrl}/plans?checkout=cancelled`,
  });
  res.json({ url: session.url });
}

/** POST /api/billing/portal -> { url } of the Stripe Customer Portal. */
billingRouter.post("/api/billing/portal", requireStripe, requireUser, async (req, res) => {
  const user = await getBillingUser(req.user.id);
  if (!user.stripe_customer_id) return res.status(400).json({ error: "No billing account yet. Subscribe to a plan first." });
  const session = await stripe.billingPortal.sessions.create({ customer: user.stripe_customer_id, return_url: `${appUrl}/billing` });
  res.json({ url: session.url });
});

const HISTORY_PAGE = 20;

/** What a payment was for. `packs` maps a payment to the metadata of the checkout that sold a pack. */
function paymentTitle(charge, packs) {
  const pack = packs.get(charge.payment_intent);
  if (pack) return `${pack.minutes}-minute pack`;
  return /^subscription/i.test(charge.description ?? "") ? "Subscription" : charge.description || "Payment";
}

/**
 * GET /api/billing/history?after=<next> -> { payments, next }: the user's own payments, newest
 * first, read from Stripe. `next` fetches the following page; null on the last one.
 */
billingRouter.get("/api/billing/history", requireStripe, requireUser, async (req, res) => {
  const after = req.query.after === undefined ? undefined : String(req.query.after);
  if (after !== undefined && !/^(ch|py)_\w{1,100}$/.test(after)) return res.status(400).json({ error: "`after` must be the `next` of an earlier page" });
  const { stripe_customer_id: customer } = await getBillingUser(req.user.id);
  if (!customer) return res.json({ payments: [], next: null });

  const [charges, sessions] = await Promise.all([
    stripe.charges.list({ customer, limit: HISTORY_PAGE, ...(after && { starting_after: after }) }),
    // A charge doesn't say which pack it paid for; its checkout does.
    stripe.checkout.sessions.list({ customer, status: "complete", limit: 100 }),
  ]).catch((err) => {
    // A customer from the other mode (saved while testing, then live keys) has no payments here.
    if (err.code === "resource_missing" && err.param === "customer") return [{ data: [], has_more: false }, { data: [] }];
    throw err;
  });
  const packs = new Map(sessions.data.filter((s) => s.metadata?.pack_id).map((s) => [s.payment_intent, s.metadata]));
  res.json({
    payments: charges.data.filter((c) => c.status === "succeeded").map((c) => ({
      id: c.id,
      title: paymentTitle(c, packs),
      amount: c.amount,
      refunded: c.amount_refunded,
      currency: c.currency,
      createdAt: new Date(c.created * 1000).toISOString(),
      receiptUrl: c.receipt_url ?? null,
    })),
    next: charges.has_more ? charges.data.at(-1).id : null,
  });
});
