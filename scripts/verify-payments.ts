/**
 * Regressions for online top-ups: Waffo, PayPal and Stripe checkouts, and the
 * webhook path that credits — and refunds — a wallet.
 *
 * Runs against a throwaway database (DATA_DIR is redirected before any src
 * import), and never touches the network: outbound `fetch` to the three
 * providers is answered by stubs, which also record what was sent so the
 * checkout requests themselves can be asserted. Webhooks are signed locally
 * with keys this script owns (a Stripe HMAC secret, an RSA pair standing in for
 * Waffo's webhook key), and PayPal's verification API is a stub that approves
 * or refuses on demand.
 *
 * What matters most is asserted directly: nothing credits without a valid
 * signature, nothing credits twice, a failed delivery is processed again on
 * retry, a test payment never reaches a live order, and refunds take back the
 * matching share of the credit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, createHmac, generateKeyPairSync, sign as rsaSign, verify as rsaVerify } from "node:crypto";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-payments-"));
process.env.DATA_DIR = TEMP_DATA_DIR;
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin-pw";
// Registration + login happen many times from one process here.
process.env.RATE_LIMIT_DISABLED = "1";

const rsaPair = () =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
// The merchant's request-signing key, and the key Waffo signs webhooks with.
const merchantKeys = rsaPair();
const waffoWebhookKeys = rsaPair();

// ── Outbound fetch stub ─────────────────────────────────────────────────────

interface Call {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}
type Route = { method: string; url: RegExp; reply: (call: Call) => Response };
const calls: Call[] = [];
let routes: Route[] = [];
const realFetch = globalThis.fetch;
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!/stripe\.com|paypal\.com|waffo\.ai/.test(url)) return realFetch(input, init);
  const call: Call = {
    method: (init.method ?? "GET").toUpperCase(),
    url,
    headers: new Headers(init.headers),
    body: typeof init.body === "string" ? init.body : init.body ? String(init.body) : "",
  };
  calls.push(call);
  const route = routes.find((r) => r.method === call.method && r.url.test(url));
  return route ? route.reply(call) : reply({ message: `unstubbed ${call.method} ${url}` }, 500);
}) as typeof fetch;

const lastCall = (pattern: RegExp) => [...calls].reverse().find((c) => pattern.test(c.url));

// ── App under test ──────────────────────────────────────────────────────────

const { app } = await import("../src/index.js");
const userRepos = await import("../src/store/userRepos.js");
const { updateSetting } = await import("../src/settings.js");
const { checkStripeSignature } = await import("../src/payments/stripe.js");
const { getDb, closeDb } = await import("../src/store/db.js");

// Settings fall back to the environment, and `.env` was loaded by the imports
// above: a developer's own payment credentials must not leak into the run.
for (const key of Object.keys(process.env)) {
  if (/^(WAFFO|PAYPAL|STRIPE|PAYMENT)_/.test(key)) delete process.env[key];
}
process.env.WAFFO_WEBHOOK_TEST_PUBLIC_KEY = waffoWebhookKeys.publicKey;
updateSetting("paymentCreditPacks", "10,25,50,100,250"); // also drops any settings read before the scrub

let pass = 0;
let fail = 0;
function check(label: string, cond: unknown, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

type JsonResponse = Omit<Response, "json"> & { json(): Promise<any> };
const ADMIN = { Authorization: `Bearer ${process.env.ADMIN_PASSWORD}` };

function call(path: string, init: { method?: string; body?: string; headers?: Record<string, string>; token?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.headers ?? {}) };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  return app.request(path, { method: init.method ?? "GET", body: init.body, headers }) as Promise<JsonResponse>;
}
const checkout = (token: string, body: unknown) =>
  call("/api/payments/checkout", { method: "POST", body: JSON.stringify(body), token });
const webhook = (provider: string, body: string, headers: Record<string, string>) =>
  call(`/api/payments/${provider}/webhook`, { method: "POST", body, headers });

async function register(email: string) {
  const res = await call("/api/portal/register", {
    method: "POST",
    body: JSON.stringify({ email, password: "hunter2hunter2", displayName: email.split("@")[0] }),
  });
  let body = await res.json();
  if (!body.token) {
    // With SMTP configured, registration waits for verification; login suffices here.
    body = await (await call("/api/portal/login", { method: "POST", body: JSON.stringify({ email, password: "hunter2hunter2" }) })).json();
  }
  return { id: body.user.id as string, token: body.token as string };
}

const buyer = await register("buyer@example.com");
check("buyer registered", buyer.id && buyer.token);
const balance = () => userRepos.getWallet(buyer.id).balanceMicros;
const order = (id: string) => userRepos.getPaymentOrder(id)!;
const eventOutcome = (provider: string, eventId: string) =>
  (getDb().prepare("SELECT outcome FROM payment_events WHERE provider = ? AND eventId = ?").get(provider, eventId) as any)
    ?.outcome as string | undefined;

// ── Nothing configured: the portal is exactly as it was ─────────────────────

let res = await call("/api/payments/providers");
let body = await res.json();
check("no provider configured → payments disabled", res.status === 200 && body.enabled === false);
check("…and no provider listed", Array.isArray(body.providers) && body.providers.length === 0);
res = await checkout(buyer.token, { provider: "stripe", packId: "25" });
check("checkout refuses an unconfigured provider", res.status === 400, `got ${res.status}`);
res = await call("/api/payments/checkout", { method: "POST", body: JSON.stringify({ provider: "stripe", packId: "25" }) });
check("checkout requires a session", res.status === 401, `got ${res.status}`);

// The admin's order list must never be reachable without the admin password —
// neither at its own path nor under /api/payments, where the webhooks live.
res = await call("/api/payment-orders");
check("admin payment orders require the admin password", res.status === 401, `got ${res.status}`);
res = await call("/api/payments");
check("nothing under /api/payments lists orders without a session", res.status === 401, `got ${res.status}`);
res = await call("/api/payment-orders", { headers: ADMIN });
body = await res.json();
check("admin sees every provider as unconfigured", res.status === 200 && body.providers.length === 3 && body.providers.every((p: any) => !p.configured));
check("admin sees each provider's webhook URL", body.providers.every((p: any) => /\/api\/payments\/(waffo|paypal|stripe)\/webhook$/.test(p.webhookUrl)));

// ── Stripe ──────────────────────────────────────────────────────────────────

updateSetting("stripeSecretKey", "sk_test_abc123");
updateSetting("stripeWebhookSecret", "whsec_test_secret");

let sessionCounter = 0;
routes.push({
  method: "POST",
  url: /^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions$/,
  reply: () => {
    sessionCounter++;
    return reply({ id: `cs_test_${sessionCounter}`, url: `https://checkout.stripe.com/c/pay/cs_test_${sessionCounter}` });
  },
});

res = await call("/api/payments/providers");
body = await res.json();
check("Stripe configured → payments enabled", body.enabled === true && body.providers.some((p: any) => p.id === "stripe"));
check("every pack offers Stripe", body.packs.length > 0 && body.packs.every((p: any) => p.providers.some((x: any) => x.id === "stripe")));

res = await checkout(buyer.token, { provider: "stripe", packId: "99999" });
check("checkout refuses an amount not on the list", res.status === 400, `got ${res.status}`);

res = await checkout(buyer.token, { provider: "stripe", packId: "25", amountUsd: 1 });
body = await res.json();
check("Stripe checkout opens", res.status === 200 && body.checkoutUrl === "https://checkout.stripe.com/c/pay/cs_test_1", JSON.stringify(body));
const stripeOrder = body.orderId as string;
const sent = new URLSearchParams(lastCall(/checkout\/sessions/)!.body);
check("…priced from the server's pack, not the request", sent.get("line_items[0][price_data][unit_amount]") === "2500");
check("…carrying the order id on the session and the intent", sent.get("client_reference_id") === stripeOrder && sent.get("payment_intent_data[metadata][brouter_order_id]") === stripeOrder);
check("…with an idempotency key per order", lastCall(/checkout\/sessions/)!.headers.get("idempotency-key") === `brouter-checkout-${stripeOrder}`);
check("…returning the buyer to the portal with the order id", (sent.get("success_url") ?? "").includes(`order=${stripeOrder}`));
check("order recorded as a pending test-mode checkout", order(stripeOrder).status === "pending" && order(stripeOrder).mode === "test" && order(stripeOrder).sessionId === "cs_test_1");

const stripeEvent = (id: string, type: string, object: any, livemode = false) =>
  JSON.stringify({ id, type, livemode, created: Math.floor(Date.now() / 1000), data: { object } });
const stripeSig = (raw: string, secret = "whsec_test_secret", t = Math.floor(Date.now() / 1000)) => ({
  "Stripe-Signature": `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`,
});
const stripePost = (raw: string, headers = stripeSig(raw)) => webhook("stripe", raw, headers);

check("signature check accepts a valid signature", checkStripeSignature(stripeSig("{}")["Stripe-Signature"], "{}", "whsec_test_secret"));
check("…rejects another secret", !checkStripeSignature(stripeSig("{}")["Stripe-Signature"], "{}", "whsec_other"));
check("…rejects a stale timestamp", !checkStripeSignature(stripeSig("{}", "whsec_test_secret", Math.floor(Date.now() / 1000) - 3600)["Stripe-Signature"], "{}", "whsec_test_secret"));
check("…rejects a changed body", !checkStripeSignature(stripeSig("{}")["Stripe-Signature"], '{"a":1}', "whsec_test_secret"));

const paid = stripeEvent("evt_paid_1", "payment_intent.succeeded", {
  id: "pi_1",
  amount_received: 2500,
  currency: "usd",
  metadata: { brouter_order_id: stripeOrder },
});
res = await stripePost(paid, { "Stripe-Signature": "t=1,v1=deadbeef" });
check("unsigned webhook → 401", res.status === 401, `got ${res.status}`);
res = await stripePost(paid, stripeSig(paid, "whsec_wrong"));
check("webhook signed with another secret → 401", res.status === 401, `got ${res.status}`);
res = await stripePost(JSON.stringify(JSON.parse(paid), null, 2), stripeSig(paid));
check("re-serialized body → 401 (the raw bytes are what is signed)", res.status === 401, `got ${res.status}`);
check("…and none of them credited anything", balance() === 0, `balance ${balance()}`);

// A declined card leaves the buyer on Stripe's page to try another one.
res = await stripePost(stripeEvent("evt_declined", "payment_intent.payment_failed", { id: "pi_1", metadata: { brouter_order_id: stripeOrder } }));
check("a declined attempt does not end the checkout", res.status === 200 && order(stripeOrder).status === "pending", order(stripeOrder).status);

res = await stripePost(paid);
check("signed payment → 200", res.status === 200, `got ${res.status}`);
check("credits the pack", balance() === 25_000_000, `balance ${balance()}`);
check("order paid, intent recorded", order(stripeOrder).status === "paid" && order(stripeOrder).extOrderId === "pi_1");

res = await stripePost(paid);
check("redelivery of the same event credits nothing", res.status === 200 && balance() === 25_000_000, `balance ${balance()}`);
res = await stripePost(stripeEvent("evt_session_1", "checkout.session.completed", {
  id: "cs_test_1", payment_status: "paid", amount_total: 2500, currency: "usd", client_reference_id: stripeOrder, payment_intent: "pi_1",
}));
check("a second event for the same payment credits nothing", res.status === 200 && balance() === 25_000_000, `balance ${balance()}`);

res = await stripePost(stripeEvent("evt_orphan", "payment_intent.succeeded", { id: "pi_x", amount_received: 2500, currency: "usd", metadata: { brouter_order_id: "nope" } }));
check("a payment for no known order is acknowledged, not credited", res.status === 200 && balance() === 25_000_000);
check("…and the delivery says why", /no order matched/.test(eventOutcome("stripe", "evt_orphan") ?? ""), eventOutcome("stripe", "evt_orphan"));

// Partial refunds: charge.refunded carries the running total, and names only the intent.
res = await stripePost(stripeEvent("evt_refund_1", "charge.refunded", { id: "ch_1", payment_intent: "pi_1", amount_refunded: 1000, currency: "usd" }));
check("first partial refund takes back $10", res.status === 200 && balance() === 15_000_000, `balance ${balance()}`);
check("…found through the intent id alone", order(stripeOrder).refundedMicros === 10_000_000 && order(stripeOrder).status === "refunded");
res = await stripePost(stripeEvent("evt_refund_2", "charge.refunded", { id: "ch_1", payment_intent: "pi_1", amount_refunded: 2500, currency: "usd" }));
check("second refund (running total $25) takes back the remaining $15", balance() === 0, `balance ${balance()}`);
res = await stripePost(stripeEvent("evt_refund_2", "charge.refunded", { id: "ch_1", payment_intent: "pi_1", amount_refunded: 2500, currency: "usd" }));
check("a repeated refund takes back nothing more", balance() === 0 && order(stripeOrder).refundedMicros === 25_000_000);

// A live-mode event must never credit a test-mode order.
res = await checkout(buyer.token, { provider: "stripe", packId: "10" });
const stripeOrder2 = (await res.json()).orderId as string;
res = await stripePost(stripeEvent("evt_live", "payment_intent.succeeded", { id: "pi_live", amount_received: 1000, currency: "usd", metadata: { brouter_order_id: stripeOrder2 } }, true));
check("a live payment is not credited to a test order", res.status === 200 && order(stripeOrder2).status === "pending" && balance() === 0);

// An expired checkout is cancelled — but money that still arrives is credited.
res = await stripePost(stripeEvent("evt_expired", "checkout.session.expired", { id: "cs_test_2", client_reference_id: stripeOrder2 }));
check("an expired checkout is marked cancelled", order(stripeOrder2).status === "canceled", order(stripeOrder2).status);
res = await stripePost(stripeEvent("evt_late", "payment_intent.succeeded", { id: "pi_2", amount_received: 1000, currency: "usd", metadata: { brouter_order_id: stripeOrder2 } }));
check("a payment confirmed after that is still credited", order(stripeOrder2).status === "paid" && balance() === 10_000_000, `balance ${balance()}`);

// A delivery whose processing throws must leave no trace, so the retry is processed.
res = await checkout(buyer.token, { provider: "stripe", packId: "10" });
const stripeOrder3 = (await res.json()).orderId as string;
// Point it at an intent another order already owns: the unique index throws mid-credit.
const clash = stripeEvent("evt_clash", "payment_intent.succeeded", { id: "pi_2", amount_received: 1000, currency: "usd", metadata: { brouter_order_id: stripeOrder3 } });
res = await stripePost(clash);
check("a delivery that fails to apply → 500 (provider will retry)", res.status === 500, `got ${res.status}`);
check("…left no record and no credit", eventOutcome("stripe", "evt_clash") === undefined && order(stripeOrder3).status === "pending" && balance() === 10_000_000);
getDb().prepare("UPDATE payment_orders SET extOrderId = 'pi_2_old' WHERE id = ?").run(stripeOrder2);
res = await stripePost(clash);
check("…so the retry is processed and credits once", res.status === 200 && order(stripeOrder3).status === "paid" && balance() === 20_000_000, `balance ${balance()}`);

// ── PayPal ──────────────────────────────────────────────────────────────────

updateSetting("paypalClientId", "pp-client");
updateSetting("paypalClientSecret", "pp-secret");
updateSetting("paypalMode", "sandbox");
updateSetting("paypalWebhookId", "WH-TEST");

const PP = "https://api-m.sandbox.paypal.com";
let ppOrders = 0;
const ppVerifyBodies: string[] = [];
const capturedOrder = (paypalId: string, ours: string, captureId: string) => ({
  id: paypalId,
  status: "COMPLETED",
  purchase_units: [
    {
      reference_id: ours,
      invoice_id: ours,
      custom_id: ours,
      payments: { captures: [{ id: captureId, status: "COMPLETED", amount: { currency_code: "USD", value: "25.00" }, create_time: new Date().toISOString() }] },
    },
  ],
});
const ppOurs = new Map<string, string>(); // PayPal order id → our order id
routes.push(
  { method: "POST", url: /\/v1\/oauth2\/token$/, reply: () => reply({ access_token: "A21-token", expires_in: 3600 }) },
  {
    method: "POST",
    url: /\/v2\/checkout\/orders$/,
    reply: (c) => {
      const id = `PPORDER${++ppOrders}`;
      ppOurs.set(id, JSON.parse(c.body).purchase_units[0].invoice_id);
      return reply({
        id,
        status: "PAYER_ACTION_REQUIRED",
        links: [
          { rel: "self", href: `${PP}/v2/checkout/orders/${id}` },
          { rel: "payer-action", href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}` },
        ],
      });
    },
  },
  // PPORDER1 captures normally; any other order reports "already captured".
  {
    method: "POST",
    url: /\/v2\/checkout\/orders\/PPORDER1\/capture$/,
    reply: () => reply(capturedOrder("PPORDER1", ppOurs.get("PPORDER1")!, "CAP1"), 201),
  },
  {
    method: "POST",
    url: /\/v2\/checkout\/orders\/[^/]+\/capture$/,
    reply: () => reply({ name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_ALREADY_CAPTURED" }] }, 422),
  },
  {
    method: "GET",
    url: /\/v2\/checkout\/orders\/([^/]+)$/,
    reply: (c) => {
      const id = c.url.split("/").pop()!;
      return reply(capturedOrder(id, ppOurs.get(id)!, `CAP-${id}`));
    },
  },
  {
    method: "POST",
    url: /\/v1\/notifications\/verify-webhook-signature$/,
    reply: (c) => {
      ppVerifyBodies.push(c.body);
      return reply({ verification_status: JSON.parse(c.body).transmission_sig === "bad-sig" ? "FAILURE" : "SUCCESS" });
    },
  }
);

const ppHeaders = (sig = "good-sig") => ({
  "paypal-auth-algo": "SHA256withRSA",
  "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1",
  "paypal-transmission-id": "tx-1",
  "paypal-transmission-sig": sig,
  "paypal-transmission-time": new Date().toISOString(),
});

res = await checkout(buyer.token, { provider: "paypal", packId: "25" });
body = await res.json();
check("PayPal checkout opens on the payer-action link", res.status === 200 && body.checkoutUrl === "https://www.sandbox.paypal.com/checkoutnow?token=PPORDER1", JSON.stringify(body));
const ppOrder = body.orderId as string;
const ppCreate = JSON.parse(lastCall(/\/v2\/checkout\/orders$/)!.body);
check("…uses payment_source.paypal.experience_context (not the deprecated application_context)", ppCreate.payment_source?.paypal?.experience_context?.return_url?.includes(`order=${ppOrder}`) && !ppCreate.application_context);
check("…for the pack price, carrying the order id", ppCreate.purchase_units[0].amount.value === "25.00" && ppCreate.purchase_units[0].invoice_id === ppOrder);
check("order recorded in sandbox (test) mode", order(ppOrder).mode === "test" && order(ppOrder).sessionId === "PPORDER1");

res = await call(`/api/payments/paypal/${ppOrder}/capture`, { method: "POST", token: buyer.token });
body = await res.json();
check("capture on return credits the pack", res.status === 200 && body.status === "paid" && balance() === 45_000_000, `balance ${balance()}`);
check("…recording the capture id", order(ppOrder).extOrderId === "CAP1");
check("…with one PayPal-Request-Id for every capture of this order", lastCall(/PPORDER1\/capture$/)!.headers.get("paypal-request-id") === "brouter-capture-PPORDER1");
res = await call(`/api/payments/paypal/${ppOrder}/capture`, { method: "POST", token: buyer.token });
check("capturing again credits nothing", res.status === 200 && balance() === 45_000_000);

// The webhook for the same capture: verified by PayPal, then a no-op.
const capCompleted = `{"id":"WH-CAP-1",  "event_type":"PAYMENT.CAPTURE.COMPLETED","create_time":"${new Date().toISOString()}","resource":{"id":"CAP1","status":"COMPLETED","amount":{"currency_code":"USD","value":"25.00"},"invoice_id":"${ppOrder}","supplementary_data":{"related_ids":{"order_id":"PPORDER1"}}}}`;
res = await webhook("paypal", capCompleted, ppHeaders());
check("PayPal webhook verified → 200", res.status === 200, `got ${res.status}`);
check("…the event was sent to PayPal byte-for-byte", ppVerifyBodies.at(-1)?.includes(`"webhook_event":${capCompleted}`));
check("…and the already-captured payment credits nothing more", balance() === 45_000_000, `balance ${balance()}`);

const before = calls.length;
res = await webhook("paypal", capCompleted, { "Content-Type": "application/json" });
check("PayPal webhook without transmission headers → 401, PayPal not even asked", res.status === 401 && calls.length === before);
res = await webhook("paypal", capCompleted.replace("WH-CAP-1", "WH-CAP-2"), ppHeaders("bad-sig"));
check("PayPal webhook PayPal refuses → 401", res.status === 401, `got ${res.status}`);

// A refund names only the capture it reverses.
const refund = JSON.stringify({
  id: "WH-REF-1",
  event_type: "PAYMENT.CAPTURE.REFUNDED",
  resource: {
    id: "REF1",
    amount: { currency_code: "USD", value: "10.00" },
    links: [{ rel: "up", href: `${PP}/v2/payments/captures/CAP1`, method: "GET" }],
  },
});
res = await webhook("paypal", refund, ppHeaders());
check("PayPal refund found through the capture id takes back $10", res.status === 200 && balance() === 35_000_000, `balance ${balance()}`);

// A buyer who approves at PayPal and never comes back is still captured, by webhook.
res = await checkout(buyer.token, { provider: "paypal", packId: "25" });
const ppOrder2 = (await res.json()).orderId as string;
const approved = JSON.stringify({ id: "WH-APP-2", event_type: "CHECKOUT.ORDER.APPROVED", resource: { id: "PPORDER2", status: "APPROVED" } });
res = await webhook("paypal", approved, ppHeaders());
check("CHECKOUT.ORDER.APPROVED captures and credits", res.status === 200 && order(ppOrder2).status === "paid" && balance() === 60_000_000, `balance ${balance()}`);
check("…reading the order when PayPal says it was already captured", order(ppOrder2).extOrderId === "CAP-PPORDER2");

updateSetting("paypalWebhookId", "");
res = await webhook("paypal", approved.replace("WH-APP-2", "WH-APP-3"), ppHeaders());
check("without a webhook id PayPal webhooks cannot be checked → 503 (retry later)", res.status === 503, `got ${res.status}`);
updateSetting("paypalWebhookId", "WH-TEST");

// ── Waffo ───────────────────────────────────────────────────────────────────

const WAFFO_PRODUCT = "PROD_7J3K5L8M2N4P6Q9R";
updateSetting("waffoMerchantId", "MER_2aUyqjCzEIiEcYMKj7TZtw");
// As a single-line form field delivers it: the PEM's line breaks are gone.
updateSetting("waffoPrivateKey", merchantKeys.privateKey.replace(/\r?\n/g, ""));
updateSetting("waffoProductId", WAFFO_PRODUCT);
updateSetting("waffoEnvironment", "test");

let waffoSessions = 0;
routes.push({
  method: "POST",
  url: /^https:\/\/api\.waffo\.ai\/v1\/actions\/checkout\/create-session$/,
  reply: () => {
    const sessionId = `cs_00000000-0000-4000-8000-00000000000${++waffoSessions}`;
    return reply({ data: { sessionId, checkoutUrl: `https://checkout.waffo.ai/store/checkout/${sessionId}`, expiresAt: new Date(Date.now() + 86_400_000).toISOString() } });
  },
});

body = await (await call("/api/payments/providers")).json();
check("Waffo listed once configured", body.providers.some((p: any) => p.id === "waffo"));

res = await checkout(buyer.token, { provider: "waffo", packId: "25" });
body = await res.json();
check("Waffo checkout opens", res.status === 200 && /^https:\/\/checkout\.waffo\.ai\//.test(body.checkoutUrl), JSON.stringify(body));
const waffoOrder = body.orderId as string;
const waffoCall = lastCall(/create-session/)!;
const waffoSent = JSON.parse(waffoCall.body);
check("…one product, priced per pack through priceSnapshot", waffoSent.productId === WAFFO_PRODUCT && waffoSent.priceSnapshot?.amount === "25.00" && waffoSent.currency === "USD");
check("…carrying the order id Waffo echoes back", waffoSent.orderMerchantExternalId === waffoOrder);
check("…without an http return URL Waffo would reject", !("successUrl" in waffoSent));
const canonical = `POST\n/v1/actions/checkout/create-session\n${waffoCall.headers.get("x-timestamp")}\n${createHash("sha256").update(waffoCall.body).digest("base64")}`;
check(
  "…signed with the merchant key (restored from a single-line paste)",
  rsaVerify("sha256", Buffer.from(canonical), merchantKeys.publicKey, Buffer.from(waffoCall.headers.get("x-signature") ?? "", "base64"))
);

const waffoEvent = (eventType: string, eventId: string, data: any, mode = "test") =>
  JSON.stringify({ id: `DLV_${eventId}`, timestamp: new Date().toISOString(), eventType, eventId, storeId: "STO_1", storeName: "Test", mode, data });
const waffoSig = (raw: string, key = waffoWebhookKeys.privateKey) => {
  const t = Date.now();
  return { "X-Waffo-Signature": `t=${t},v1=${rsaSign("sha256", Buffer.from(`${t}.${raw}`), key).toString("base64")}` };
};

// Tax on top: the buyer paid $27.50 for $25 of credit.
const completed = waffoEvent("order.completed", "PAY_1", { orderId: "ORD_1", currency: "USD", chargedAmount: "27.50", orderMerchantExternalId: waffoOrder });
res = await webhook("waffo", completed, waffoSig(completed, rsaPair().privateKey));
check("Waffo webhook signed with another key → 401", res.status === 401, `got ${res.status}`);
res = await webhook("waffo", completed, waffoSig(completed));
check("Waffo signed payment → 200", res.status === 200, `got ${res.status}`);
check("credits the pack, not the tax-inclusive charge", balance() === 85_000_000 && order(waffoOrder).creditedMicros === 25_000_000, `balance ${balance()}`);
check("…while recording what was charged", order(waffoOrder).chargedMicros === 27_500_000 && order(waffoOrder).chargedCurrency === "USD");

const waffoRefund = waffoEvent("refund.succeeded", "RFD_1", { orderId: "ORD_1", currency: "USD", refundedAmount: "13.75", orderMerchantExternalId: waffoOrder });
res = await webhook("waffo", waffoRefund, waffoSig(waffoRefund));
check("refunding half the charge takes back half the credit", res.status === 200 && balance() === 72_500_000, `balance ${balance()}`);

const liveOrder = userRepos.createPaymentOrder({ userId: buyer.id, provider: "waffo", mode: "live", amountMicros: 25_000_000, currency: "USD" });
const testPaysLive = waffoEvent("order.completed", "PAY_2", { orderId: "ORD_2", currency: "USD", chargedAmount: "25.00", orderMerchantExternalId: liveOrder.id });
res = await webhook("waffo", testPaysLive, waffoSig(testPaysLive));
check("a Waffo test payment never credits a live order", res.status === 200 && order(liveOrder.id).status === "created" && balance() === 72_500_000);

// ── Other buyers, limits, and the admin view ────────────────────────────────

const other = await register("other@example.com");
res = await call("/api/payments/orders", { token: other.token });
check("a buyer sees only their own orders", res.status === 200 && (await res.json()).length === 0);
res = await call(`/api/payments/orders/${stripeOrder}`, { token: other.token });
check("…and cannot read someone else's", res.status === 404, `got ${res.status}`);
res = await call(`/api/payments/paypal/${ppOrder2}/capture`, { method: "POST", token: other.token });
check("…or capture someone else's PayPal order", res.status === 404, `got ${res.status}`);
res = await call("/api/payments/orders", { token: buyer.token });
check("the buyer sees theirs", (await res.json()).some((o: any) => o.id === waffoOrder));

for (let i = 0; i < 10; i++) {
  userRepos.createPaymentOrder({ userId: other.id, provider: "stripe", mode: "test", amountMicros: 10_000_000, currency: "USD" });
}
const beforeLimit = calls.length;
res = await checkout(other.token, { provider: "stripe", packId: "10" });
check("checkouts are rate-limited per account", res.status === 429 && calls.length === beforeLimit, `got ${res.status}`);

res = await call("/api/payment-orders", { headers: ADMIN });
body = await res.json();
check("admin sees all three providers live", res.status === 200 && body.providers.every((p: any) => p.configured));
check("admin sees orders with charged and refunded amounts", body.orders.some((o: any) => o.id === waffoOrder && o.charged?.amount === 27.5 && o.refundedUsd === 12.5));
check("admin sees what each webhook delivery did", body.events.some((e: any) => e.eventId === "evt_orphan" && /no order matched/.test(e.outcome)));

// ── Deposit bonus ("pay $1, get $4") ────────────────────────────────────────

// A fresh buyer so this section's balances start at zero.
const bonusBuyer = await register(`bonus-${Date.now()}@example.com`);
const bonusBal = () => userRepos.getWallet(bonusBuyer.id).balanceMicros;

updateSetting("paymentDepositBonus", "");
res = await call("/api/payments/providers");
body = await res.json();
check("no bonus configured → providers report null", body.depositBonus === null, JSON.stringify(body.depositBonus));

updateSetting("paymentDepositBonus", "1:4");
res = await call("/api/payments/providers");
body = await res.json();
check("bonus rule exposed to the portal", body.depositBonus?.payUsd === 1 && body.depositBonus?.bonusUsd === 4, JSON.stringify(body.depositBonus));
check("a $25 pack advertises a $100 bonus", body.packs.some((p: any) => p.creditUsd === 25 && p.bonusUsd === 100), JSON.stringify(body.packs.map((p: any) => [p.creditUsd, p.bonusUsd])));

// A paid checkout credits the pack and the bonus together.
res = await checkout(bonusBuyer.token, { provider: "stripe", packId: "10" });
body = await res.json();
const bonusStripeOrder = body.orderId as string;
const bonusPaid = stripeEvent("evt_bonus_paid", "payment_intent.succeeded", {
  id: "pi_bonus", amount_received: 1000, currency: "usd", metadata: { brouter_order_id: bonusStripeOrder },
});
res = await stripePost(bonusPaid);
check("a paid $10 pack credits $10 + $40 bonus", res.status === 200 && bonusBal() === 50_000_000, `balance ${bonusBal()}`);
check("the order records the money paid, not the bonus", order(bonusStripeOrder).creditedMicros === 10_000_000 && order(bonusStripeOrder).amountMicros === 10_000_000);
const bonusTx = userRepos.getTransactions(bonusBuyer.id, 10);
check("the bonus is a separate ledger row", bonusTx.some((t) => t.type === "bonus" && t.amountMicros === 40_000_000), bonusTx.map((t) => `${t.type}:${t.amountMicros}`).join(","));
check("…named for the payment it rewards", bonusTx.find((t) => t.type === "bonus")!.ref === `bonus:payment:stripe:${bonusStripeOrder}`);

// Refunding the payment takes back only what was paid — the bonus is not clawed back.
res = await stripePost(stripeEvent("evt_bonus_refund", "charge.refunded", {
  id: "ch_bonus", payment_intent: "pi_bonus", amount_refunded: 1000, currency: "usd",
}));
check("a full refund takes back the $10 paid, leaving the $40 bonus", bonusBal() === 40_000_000, `balance ${bonusBal()}`);

// A malformed rule switches the bonus off rather than guessing.
updateSetting("paymentDepositBonus", "free money");
check("a malformed rule earns no bonus", userRepos.depositBonusFor(10_000_000) === 0);
updateSetting("paymentDepositBonus", "");

// ── Done ────────────────────────────────────────────────────────────────────

globalThis.fetch = realFetch;
closeDb();
rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
