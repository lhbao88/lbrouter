/**
 * PayPal — Orders v2, redirect flow.
 *
 * The buyer is sent to PayPal for an order created here, approves it, and is
 * sent back to our `return_url`. Approval moves no money: the order has to be
 * *captured*. Two paths capture, and either one is enough:
 *
 *  - the portal, on return, asks the server to capture (`capturePaypalOrder`);
 *  - the `CHECKOUT.ORDER.APPROVED` webhook captures too, so a buyer who closes
 *    the tab at PayPal instead of coming back still gets their credit.
 *
 * Both send the same `PayPal-Request-Id`, so PayPal performs one capture and
 * answers both with it. A capture response is a server-to-server confirmation
 * from PayPal, so — like a verified webhook — it may credit the wallet; the
 * order's state transition makes the second one a no-op.
 *
 * Credentials are one REST app's client id and secret (developer.paypal.com →
 * Apps & Credentials), which belong to one environment, so a single mode —
 * sandbox or live — is configured at a time.
 */
import type { CheckoutRequest, CheckoutResult, PaymentProvider, WebhookFact } from "./types.js";
import { clean, describeFailure, formatMicros, getJson, parseDecimalMicros, postForm, postJson } from "./http.js";
import { getSettings } from "../settings.js";

interface PaypalConfig {
  clientId: string;
  clientSecret: string;
  mode: "sandbox" | "live";
  webhookId: string;
}

const API = {
  sandbox: "https://api-m.sandbox.paypal.com",
  live: "https://api-m.paypal.com",
};

/** Read per call: the admin form can change the credentials without a restart. */
function readConfig(): PaypalConfig | null {
  const settings = getSettings();
  const clientId = clean(settings.paypalClientId);
  const clientSecret = clean(settings.paypalClientSecret);
  if (!clientId || !clientSecret) return null;
  return {
    clientId,
    clientSecret,
    mode: settings.paypalMode === "sandbox" ? "sandbox" : "live",
    webhookId: clean(settings.paypalWebhookId),
  };
}

function requireConfig(): PaypalConfig {
  const cfg = readConfig();
  if (!cfg) throw new Error("PayPal is not configured");
  return cfg;
}

function walletMode(cfg: PaypalConfig): "test" | "live" {
  return cfg.mode === "sandbox" ? "test" : "live";
}

/**
 * Access tokens, cached per credential set so that changing the client id (or
 * switching sandbox/live) takes effect on the next call instead of serving a
 * token minted for the old app until it expires.
 */
const tokenCache = new Map<string, { value: string; expiresAt: number }>();

async function authHeader(cfg: PaypalConfig): Promise<Record<string, string>> {
  const cacheKey = `${cfg.mode}:${cfg.clientId}:${cfg.clientSecret.length}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return { Authorization: `Bearer ${cached.value}` };

  const res = await postForm(`${API[cfg.mode]}/v1/oauth2/token`, "grant_type=client_credentials", {
    Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`,
  });
  if (!res.ok) throw new Error(await describeFailure(res, "PayPal authorization"));
  const json: any = await res.json();
  const value = String(json?.access_token ?? "");
  if (!value) throw new Error("PayPal authorization returned no access token");
  tokenCache.set(cacheKey, { value, expiresAt: Date.now() + (Number(json.expires_in) || 300) * 1000 });
  return { Authorization: `Bearer ${value}` };
}

/** Every id on a PayPal resource that could be ours: we set all three to the order id. */
function ourIds(unit: any): string[] {
  return [unit?.invoice_id, unit?.custom_id, unit?.reference_id].filter(Boolean).map(String);
}

/** The capture a refund or reversal points back to, from its `up` link. */
function captureIdFromLinks(resource: any): string | null {
  for (const link of resource?.links ?? []) {
    const match = String(link?.href ?? "").match(/\/v2\/payments\/captures\/([^/?#]+)/);
    if (match && link?.rel === "up") return match[1];
  }
  return null;
}

/**
 * The paid fact for a captured order, or null when nothing has been captured
 * yet — or the capture is still `PENDING` (an eCheck, a review hold), which
 * PayPal will follow with `PAYMENT.CAPTURE.COMPLETED` once the money is real.
 */
function factFromOrder(order: any, eventKey: string | null, eventType: string, mode: "test" | "live"): WebhookFact | null {
  const unit = order?.purchase_units?.[0];
  const capture = unit?.payments?.captures?.[0];
  if (!capture?.id || capture.status !== "COMPLETED") return null;
  return {
    kind: "paid",
    refs: [...ourIds(unit), ...ourIds(capture), String(order.id ?? "")].filter(Boolean),
    eventKey: eventKey ?? `capture:${capture.id}`,
    eventType,
    extOrderId: String(capture.id),
    amountMicros: parseDecimalMicros(capture.amount?.value) ?? undefined,
    currency: capture.amount?.currency_code ? String(capture.amount.currency_code) : undefined,
    mode,
    at: Date.parse(capture.create_time ?? "") || Date.now(),
  };
}

/**
 * Capture an approved order and report what PayPal says happened.
 *
 * A capture that fails because the order was already captured (a reload, or
 * the webhook got there first) is not an error: the order itself is fetched and
 * read instead, so either way the caller learns the real state. Returns null
 * while the buyer has not approved, or the capture is not complete.
 */
export async function capturePaypalOrder(paypalOrderId: string, eventKey: string | null = null): Promise<WebhookFact | null> {
  const cfg = requireConfig();
  const base = `${API[cfg.mode]}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`;
  const auth = await authHeader(cfg);
  const res = await postJson(`${base}/capture`, "{}", {
    ...auth,
    // Both capture paths send this, so PayPal performs one capture.
    "PayPal-Request-Id": `brouter-capture-${paypalOrderId}`,
    Prefer: "return=representation",
  });
  let order: any;
  if (res.ok) {
    order = await res.json();
  } else {
    const failure = await describeFailure(res, "PayPal capture");
    const lookup = await getJson(base, auth);
    if (!lookup.ok) throw new Error(failure);
    order = await lookup.json();
  }
  return factFromOrder(order, eventKey, eventKey ? "CHECKOUT.ORDER.APPROVED" : "capture.completed", walletMode(cfg));
}

export function createPaypalProvider(): PaymentProvider {
  return {
    info: {
      id: "paypal",
      label: "PayPal",
      minUsd: 0.01,
      setupHint:
        "developer.paypal.com → Apps & Credentials: create a REST app (sandbox to test, live to take money) and enter its client id, secret and mode. Add a webhook to the app for the URL below with the events CHECKOUT.ORDER.APPROVED, PAYMENT.CAPTURE.COMPLETED, PAYMENT.CAPTURE.DENIED, PAYMENT.CAPTURE.REFUNDED and PAYMENT.CAPTURE.REVERSED, and enter its webhook id. Without the webhook, payments are still credited when the buyer returns to the portal, but refunds are not taken back and a buyer who closes the tab at PayPal is not captured.",
    },

    isConfigured: () => readConfig() !== null,
    mode: () => {
      const cfg = readConfig();
      return cfg ? walletMode(cfg) : "live";
    },

    async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
      const cfg = requireConfig();
      const order = req.order;
      const body = {
        intent: "CAPTURE",
        purchase_units: [
          {
            // Our order id rides through on every field PayPal echoes back, so
            // whichever one an event carries leads to the wallet row.
            reference_id: order.id,
            invoice_id: order.id,
            custom_id: order.id,
            description: "Account credit",
            amount: { currency_code: order.currency, value: formatMicros(order.amountMicros) },
          },
        ],
        payment_source: {
          paypal: {
            ...(req.buyerEmail ? { email_address: req.buyerEmail } : {}),
            experience_context: {
              brand_name: (getSettings().brandName || "brouter").slice(0, 127),
              user_action: "PAY_NOW",
              shipping_preference: "NO_SHIPPING",
              return_url: req.successUrl,
              cancel_url: req.cancelUrl,
            },
          },
        },
      };
      // `PayPal-Request-Id` makes a retried create (a double-click, a retry
      // after a timeout) return the same order instead of opening a second one.
      const res = await postJson(`${API[cfg.mode]}/v2/checkout/orders`, body, {
        ...(await authHeader(cfg)),
        "PayPal-Request-Id": `brouter-order-${order.id}`,
      });
      if (!res.ok) throw new Error(await describeFailure(res, "PayPal order creation"));
      const json: any = await res.json();
      const links: any[] = json?.links ?? [];
      // `payer-action` with a payment_source; older integrations get `approve`.
      const redirect = (links.find((l) => l?.rel === "payer-action") ?? links.find((l) => l?.rel === "approve"))?.href;
      if (!json?.id || !redirect) throw new Error("PayPal returned no approval link");
      return { sessionId: String(json.id), checkoutUrl: String(redirect) };
    },

    async readWebhook(headers: Headers, rawBody: string): Promise<WebhookFact | null> {
      const cfg = requireConfig();
      if (!cfg.webhookId) throw new Error("the PayPal webhook id is not set, so PayPal's signature cannot be checked");

      let event: any;
      try {
        event = JSON.parse(rawBody);
      } catch {
        return null;
      }
      const header = (name: string) => headers.get(name) ?? "";
      const transmission = {
        auth_algo: header("paypal-auth-algo"),
        cert_url: header("paypal-cert-url"),
        transmission_id: header("paypal-transmission-id"),
        transmission_sig: header("paypal-transmission-sig"),
        transmission_time: header("paypal-transmission-time"),
      };
      if (Object.values(transmission).some((v) => !v)) return null;

      // PayPal checks the signature against the event *as it sent it*. The raw
      // body is spliced in verbatim rather than re-serialized, because
      // JSON.parse → JSON.stringify is not guaranteed to reproduce the bytes
      // (number formatting, escapes), and a re-encoded event fails verification.
      const fields = Object.entries({ ...transmission, webhook_id: cfg.webhookId })
        .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
        .join(",");
      const verify = await postJson(
        `${API[cfg.mode]}/v1/notifications/verify-webhook-signature`,
        `{${fields},"webhook_event":${rawBody}}`,
        await authHeader(cfg)
      );
      if (!verify.ok) throw new Error(await describeFailure(verify, "PayPal webhook verification"));
      const verdict: any = await verify.json();
      if (verdict?.verification_status !== "SUCCESS") return null;

      const type = String(event?.event_type ?? "");
      const resource = event?.resource ?? {};
      const eventKey = String(event?.id || `${type}:${resource?.id ?? ""}`);
      const mode = walletMode(cfg);
      const relatedOrder = resource?.supplementary_data?.related_ids?.order_id;

      switch (type) {
        case "CHECKOUT.ORDER.APPROVED": {
          // Capture here too, so the money moves even if the buyer never comes back.
          const fact = await capturePaypalOrder(String(resource?.id ?? ""), eventKey);
          return fact ?? { kind: "ignored", eventKey, eventType: type };
        }
        case "PAYMENT.CAPTURE.COMPLETED":
          return {
            kind: "paid",
            refs: [...ourIds(resource), relatedOrder, resource?.id].filter(Boolean).map(String),
            eventKey,
            eventType: type,
            extOrderId: resource?.id ? String(resource.id) : null,
            amountMicros: parseDecimalMicros(resource?.amount?.value) ?? undefined,
            currency: resource?.amount?.currency_code ? String(resource.amount.currency_code) : undefined,
            mode,
            at: Date.parse(resource?.create_time ?? event?.create_time ?? "") || Date.now(),
          };
        case "PAYMENT.CAPTURE.DENIED":
          return {
            kind: "failed",
            refs: [...ourIds(resource), relatedOrder, resource?.id].filter(Boolean).map(String),
            eventKey,
            eventType: type,
            status: "failed",
            reason: "PayPal denied the payment",
          };
        // A reversal (a chargeback decided for the buyer) takes the money back
        // just as a refund does, so it takes the credit back the same way.
        case "PAYMENT.CAPTURE.REFUNDED":
        case "PAYMENT.CAPTURE.REVERSED":
          return {
            kind: "refunded",
            refs: [...ourIds(resource), captureIdFromLinks(resource)].filter(Boolean).map(String),
            eventKey,
            eventType: type,
            amountMicros: parseDecimalMicros(resource?.amount?.value),
            currency: resource?.amount?.currency_code ? String(resource.amount.currency_code) : undefined,
            cumulative: false,
          };
        default:
          return { kind: "ignored", eventKey, eventType: type };
      }
    },
  };
}
