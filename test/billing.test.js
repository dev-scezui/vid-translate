import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import express from "express";

/*
 * Minute packs through checkout and the Stripe webhook. Stripe and the database
 * are faked: `sessions` holds what Stripe would answer, `saved` what we stored.
 */
process.env.PAYMENTS_ENABLED = "1";
process.env.STRIPE_SECRET_KEY = "sk_test_fake";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_fake";
const src = (path) => new URL(`../src/${path}`, import.meta.url).href;
let sessions, saved, created, synced, charges, listed, customer;

mock.module("stripe", {
  defaultExport: class {
    webhooks = {
      constructEvent: (body, signature) => {
        if (signature !== "good") throw new Error("bad signature");
        return JSON.parse(body);
      },
    };
    prices = { retrieve: async (id) => ({ unit_amount: id === "price_100" ? 500 : 999, currency: "usd", recurring: id === "price_100" ? null : { interval: "month" } }) };
    subscriptions = { retrieve: async (id) => { synced.push(id); return { id, status: "active", customer: "cus_1", items: { data: [] } }; } };
    charges = { list: async (params) => { listed.push(params); if (charges instanceof Error) throw charges; return charges; } };
    checkout = {
      sessions: {
        create: async (params) => { created.push(params); return { url: "https://stripe.test/pay" }; },
        retrieve: async (id) => sessions[id],
        list: async ({ payment_intent, customer }) =>
          customer
            ? { data: Object.values(sessions).map((s) => ({ ...s, payment_intent: s.payment_intent?.id })) } // not expanded in a list
            : { data: Object.values(sessions).filter((s) => s.payment_intent?.id === payment_intent) },
      },
    };
  },
});
mock.module(src("auth.js"), { namedExports: { requireUser: (req, _res, next) => { req.user = { id: "user-1" }; next(); } } });
const pack = { id: "pack100", name: "100 minutes", minutes: 100, stripe_price_id: "price_100" };
mock.module(src("store.js"), {
  namedExports: {
    applySubscription: async () => {},
    getBillingUser: async (id) => ({ id, email: "a@example.com", stripe_customer_id: customer, subscription_status: "active" }),
    getPackById: async (id) => (id === "pack100" ? pack : id === "unpriced" ? { ...pack, stripe_price_id: null } : null),
    getPlanById: async () => null,
    listPacks: async () => [pack, { ...pack, id: "unpriced", stripe_price_id: null }],
    listPlans: async () => [{ id: "pro", stripe_price_id: "price_pro" }],
    savePackPurchase: async (purchase) => { saved.push(purchase); },
    saveStripeCustomer: async () => {},
  },
});
const { billingRouter } = await import(src("billing.js"));
const { config } = await import(src("config.js"));

let server, base;
before(async () => {
  server = express().use(billingRouter).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  config.payments = true;
  saved = []; created = []; synced = []; listed = []; customer = "cus_1";
  sessions = {
    cs_1: {
      id: "cs_1", mode: "payment", payment_status: "paid", metadata: { user_id: "user-1", pack_id: "pack100", minutes: "100" },
      payment_intent: { id: "pi_1", latest_charge: { amount: 500, amount_refunded: 0 } },
    },
  };
});

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const event = (type, object, signature = "good") => post("/api/stripe/webhook", { id: "evt", type, data: { object } }, { "stripe-signature": signature });
const purchase = { userId: "user-1", packId: "pack100", minutes: 100, minutesRefunded: 0, sessionId: "cs_1" };

test("a pack is a one-time payment, also for someone with a subscription", async () => {
  const r = await post("/api/billing/checkout", { pack: "pack100" });
  assert.deepEqual([r.status, await r.json()], [200, { url: "https://stripe.test/pay" }]);
  assert.equal(created[0].mode, "payment");
  assert.deepEqual(created[0].line_items, [{ price: "price_100", quantity: 1 }]);
  assert.deepEqual(created[0].metadata, { user_id: "user-1", pack_id: "pack100", minutes: "100" });
});

test("a pack without a price, or that doesn't exist, can't be bought", async () => {
  for (const id of ["unpriced", "nope"]) assert.equal((await post("/api/billing/checkout", { pack: id })).status, 400);
  assert.equal(created.length, 0);
});

test("packs are listed with their price, and never the price id", async () => {
  const [listed, unpriced] = await (await fetch(base + "/api/packs")).json();
  assert.deepEqual(listed.price, { amount: 500, currency: "usd", interval: null });
  assert.equal(listed.purchasable, true);
  assert.equal(unpriced.purchasable, false);
  assert.ok(!("stripe_price_id" in listed));
  const [pro] = await (await fetch(base + "/api/plans")).json();
  assert.equal(pro.price.amount, 999); // prices are cached one by one, not per list
});

test("a paid session adds the minutes", async () => {
  assert.equal((await event("checkout.session.completed", { id: "cs_1", mode: "payment" })).status, 200);
  assert.deepEqual(saved, [purchase]);
});

test("an unpaid session adds nothing until the payment succeeds", async () => {
  sessions.cs_1.payment_status = "unpaid";
  await event("checkout.session.completed", { id: "cs_1", mode: "payment" });
  assert.deepEqual(saved, []);
  sessions.cs_1.payment_status = "paid";
  await event("checkout.session.async_payment_succeeded", { id: "cs_1", mode: "payment" });
  assert.deepEqual(saved, [purchase]);
});

test("a refund takes back the same share of the minutes", async () => {
  sessions.cs_1.payment_intent.latest_charge.amount_refunded = 200;
  await event("charge.refunded", { id: "ch_1", payment_intent: "pi_1" });
  assert.deepEqual(saved, [{ ...purchase, minutesRefunded: 40 }]);
});

test("other payments and forged events add nothing", async () => {
  sessions.cs_2 = { id: "cs_2", mode: "payment", payment_status: "paid", metadata: {}, payment_intent: null };
  assert.equal((await event("checkout.session.completed", { id: "cs_2", mode: "payment" })).status, 200);
  assert.equal((await event("charge.refunded", { id: "ch_9", payment_intent: "pi_subscription" })).status, 200);
  assert.equal((await event("checkout.session.completed", { id: "cs_1", mode: "payment" }, "forged")).status, 400);
  assert.deepEqual(saved, []);
});

test("a subscription checkout still goes to the subscription", async () => {
  await event("checkout.session.completed", { id: "cs_3", mode: "subscription", subscription: "sub_1", client_reference_id: "user-1" });
  assert.deepEqual([synced, saved], [["sub_1"], []]);
});

test("billing history lists the user's own payments, named after what they paid for", async () => {
  const charge = { status: "succeeded", amount: 500, amount_refunded: 0, currency: "usd", created: 1_766_636_653, receipt_url: "https://pay.stripe.test/r", description: null };
  charges = {
    has_more: true,
    data: [
      { ...charge, id: "ch_1", payment_intent: "pi_1", amount_refunded: 200 },
      { ...charge, id: "ch_2", payment_intent: "pi_2", status: "failed" },
      { ...charge, id: "ch_3", payment_intent: "pi_3", description: "Subscription creation" },
    ],
  };
  const { payments, next } = await (await fetch(base + "/api/billing/history")).json();
  assert.deepEqual(payments.map((p) => [p.id, p.title, p.amount, p.refunded]), [["ch_1", "100-minute pack", 500, 200], ["ch_3", "Subscription", 500, 0]]);
  assert.equal(payments[0].createdAt, new Date(1_766_636_653_000).toISOString());
  assert.equal(next, "ch_3");

  charges = { has_more: false, data: [] };
  assert.deepEqual(await (await fetch(`${base}/api/billing/history?after=ch_3&customer=cus_2`)).json(), { payments: [], next: null });
  assert.deepEqual(listed.map((l) => [l.customer, l.starting_after]), [["cus_1", undefined], ["cus_1", "ch_3"]], "always the signed-in user's customer");
  assert.equal((await fetch(`${base}/api/billing/history?after=cus_2`)).status, 400);
});

test("someone who never paid has an empty history, without asking Stripe", async () => {
  customer = null;
  assert.deepEqual(await (await fetch(base + "/api/billing/history")).json(), { payments: [], next: null });
  assert.equal(listed.length, 0);

  // Saved in test mode, and unknown to Stripe since the switch to live keys.
  customer = "cus_test";
  charges = Object.assign(new Error("No such customer"), { code: "resource_missing", param: "customer" });
  assert.deepEqual(await (await fetch(base + "/api/billing/history")).json(), { payments: [], next: null });
});

test("while payments are off, nothing is for sale and the pages lead home", async () => {
  config.payments = false;
  for (const path of ["/plans", "/billing", "/plans.html"]) {
    const r = await fetch(base + path, { redirect: "manual" });
    assert.deepEqual([r.status, r.headers.get("location")], [302, "/"], path);
  }
  assert.equal((await post("/api/billing/checkout", { pack: "pack100" })).status, 503);
  assert.equal((await post("/api/billing/portal")).status, 503);
  assert.equal((await fetch(base + "/api/billing/history")).status, 503);
  assert.equal(created.length, 0);
  assert.ok((await (await fetch(base + "/api/packs")).json()).every((p) => !p.purchasable));

  // What was paid before is still recorded.
  assert.equal((await event("checkout.session.completed", { id: "cs_1", mode: "payment" })).status, 200);
  assert.deepEqual(saved, [purchase]);
});
