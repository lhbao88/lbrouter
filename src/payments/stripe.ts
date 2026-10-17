/**
 * Stripe — hosted Checkout (redirect), webhooks as the source of truth.
 *
 * A checkout session carries our order id as `client_reference_id` and in the
 * PaymentIntent's metadata, so either paid event — `checkout.session.completed`
 * or `payment_intent.succeeded` — names its order, and whichever arrives first
 * credits it. The PaymentIntent id is recorded on the order when it is paid,
 * which is how `charge.refunded` (a charge names only its intent) finds its way
 * back.
 *
 * Implemented against Stripe's form-encoded REST API directly: one POST per
 * checkout does not justify an SDK dependency, and a webhook signature is a
 * plain HMAC.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { CheckoutRequest, CheckoutResult, PaymentProvider, WebhookFact } from "./types.js";
import { clean, describeFailure, postForm } from "./http.js";
import { getSettings } from "../settings.js";

interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
}

/** Read per call: the admin form can change the key without a restart. */
function readConfig(): StripeConfig | null {
  const settings = getSettings();
  const secretKey = clean(settings.stripeSecretKey);
  if (!secretKey) return null;
  return { secretKey, webhookSecret: clean(settings.stripeWebhookSecret) };
}

function requireConfig(): StripeConfig {
  const cfg = readConfig();
  if (!cfg) throw new Error("Stripe is not configured");
  return cfg;
}

/** Stripe's default replay window; older signatures are refused outright. */
const TOLERANCE_SECONDS = 300;

/**
 * The `Stripe-Signature` header is `t=<unix>,v1=<hex>[,v1=<hex>…]` and the
 * signed payload is `<t>.<raw body>`. Several `v1` values appear while a secret
 * is being rolled, so any one match is accepted.
 */
export function checkStripeSignature(
  header: string | null,
  rawBody: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  if (!header || !secret) return false;
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t") timestamp = v;
    else if (k === "v1" && v) signatures.push(v);
  }
  const t = Number(timestamp);
  if (!timestamp || !Number.isFinite(t) || Math.abs(nowSec - t) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex"));
  return signatures.some((sig) => {
    const given = Buffer.from(sig);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/**
 * Stripe amounts are integers in the currency's smallest unit, and for
 * zero-decimal currencies (VND, JPY, KRW, …) that unit *is* the whole unit.
 */
const ZERO_DECIMAL = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

function stripeMicros(amount: unknown, currency: unknown): number | undefined {
  const n = Number(amount);
  if (!Number.isFinite(n)) return undefined;
  return n * (ZERO_DECIMAL.has(String(currency ?? "").toLowerCase()) ? 1_000_000 : 10_000);
}

/** Our order id, wherever this object carries it. */
function ourIds(obj: any): string[] {
  return [obj?.client_reference_id, obj?.metadata?.brouter_order_id].filter(Boolean).map(String);
}

/** An expandable field is an id string, or the object itself when expanded. */
function idOf(field: unknown): string | null {
  if (typeof field === "string") return field;
  const id = (field as any)?.id;
  return typeof id === "string" ? id : null;
}

export function createStripeProvider(): PaymentProvider {
  return {
    info: {
      id: "stripe",
      label: "Stripe",
      minUsd: 0.5,
      setupHint:
        "dashboard.stripe.com → Developers → API keys: enter the secret key (sk_test_… to test, sk_live_… to take money). Add a webhook endpoint for the URL below with the events checkout.session.completed, checkout.session.expired, payment_intent.succeeded and charge.refunded, and enter its signing secret (whsec_…). Without it, no payment is credited.",
    },

    isConfigured: () => readConfig() !== null,
    // The key decides the mode: a test key's payments are test payments.
    mode: () => (/^(sk|rk)_test_/.test(readConfig()?.secretKey ?? "") ? "test" : "live"),

    async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
      const cfg = requireConfig();
      const order = req.order;
      const form = new URLSearchParams({
        mode: "payment",
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": order.currency.toLowerCase(),
        "line_items[0][price_data][unit_amount]": String(Math.round(order.amountMicros / 10_000)),
        "line_items[0][price_data][product_data][name]": "Account credit",
        // The order id rides on the session and on the PaymentIntent, so both
        // paid events can be attributed without anything kept in memory.
        client_reference_id: order.id,
        "metadata[brouter_order_id]": order.id,
        "payment_intent_data[metadata][brouter_order_id]": order.id,
        success_url: req.successUrl,
        cancel_url: req.cancelUrl,
      });
      if (req.buyerEmail) form.set("customer_email", req.buyerEmail);

      // One key per order: a retried create (double-click, timeout) returns the
      // same session rather than opening a second one.
      const res = await postForm("https://api.stripe.com/v1/checkout/sessions", form, {
        Authorization: `Bearer ${cfg.secretKey}`,
        "Idempotency-Key": `brouter-checkout-${order.id}`,
      });
      if (!res.ok) throw new Error(await describeFailure(res, "Stripe checkout creation"));
      const json: any = await res.json();
      if (!json?.id || !json?.url) throw new Error("Stripe returned no checkout URL");
      return { sessionId: String(json.id), checkoutUrl: String(json.url) };
    },

    async readWebhook(headers: Headers, rawBody: string): Promise<WebhookFact | null> {
      const cfg = requireConfig();
      if (!cfg.webhookSecret) throw new Error("the Stripe webhook signing secret is not set, so Stripe's signature cannot be checked");
      if (!checkStripeSignature(headers.get("stripe-signature"), rawBody, cfg.webhookSecret)) return null;

      let event: any;
      try {
        event = JSON.parse(rawBody);
      } catch {
        return null;
      }
      const type = String(event?.type ?? "");
      const obj = event?.data?.object ?? {};
      const eventKey = String(event?.id || `${type}:${obj?.id ?? ""}`);
      const mode = event?.livemode ? "live" : "test";
      const at = (Number(event?.created) || Math.floor(Date.now() / 1000)) * 1000;

      switch (type) {
        case "payment_intent.succeeded":
          return {
            kind: "paid",
            refs: [...ourIds(obj), obj?.id].filter(Boolean).map(String),
            eventKey,
            eventType: type,
            extOrderId: obj?.id ? String(obj.id) : null,
            amountMicros: stripeMicros(obj?.amount_received, obj?.currency),
            currency: obj?.currency ? String(obj.currency).toUpperCase() : undefined,
            mode,
            at,
          };

        // A session can complete before its money has (bank debits and other
        // delayed methods): only `paid` credits, and the async event follows
        // when the money lands.
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded":
          if (obj?.payment_status !== "paid") return { kind: "ignored", eventKey, eventType: type };
          return {
            kind: "paid",
            refs: [...ourIds(obj), obj?.id].filter(Boolean).map(String),
            eventKey,
            eventType: type,
            extOrderId: idOf(obj?.payment_intent),
            amountMicros: stripeMicros(obj?.amount_total, obj?.currency),
            currency: obj?.currency ? String(obj.currency).toUpperCase() : undefined,
            mode,
            at,
          };

        // Terminal outcomes only. `payment_intent.payment_failed` is not one: a
        // declined card leaves the buyer on the checkout page to try another,
        // so marking the order failed then would tell them so while they pay.
        case "checkout.session.expired":
          return {
            kind: "failed",
            refs: [...ourIds(obj), obj?.id].filter(Boolean).map(String),
            eventKey,
            eventType: type,
            status: "canceled",
            reason: "The checkout expired without a payment",
          };
        case "checkout.session.async_payment_failed":
          return {
            kind: "failed",
            refs: [...ourIds(obj), obj?.id].filter(Boolean).map(String),
            eventKey,
            eventType: type,
            status: "failed",
            reason: "The delayed payment failed",
          };

        // `amount_refunded` is the running total for the charge, so a second
        // partial refund reports both together.
        case "charge.refunded":
          return {
            kind: "refunded",
            refs: [obj?.metadata?.brouter_order_id, idOf(obj?.payment_intent)].filter(Boolean).map(String),
            eventKey,
            eventType: type,
            amountMicros: stripeMicros(obj?.amount_refunded, obj?.currency) ?? null,
            currency: obj?.currency ? String(obj.currency).toUpperCase() : undefined,
            cumulative: true,
          };

        default:
          return { kind: "ignored", eventKey, eventType: type };
      }
    },
  };
}
