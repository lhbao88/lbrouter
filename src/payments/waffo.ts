/**
 * Waffo Pancake — hosted checkout, Waffo as merchant of record.
 *
 * Waffo sells to the buyer on the operator's behalf (it handles tax, compliance
 * and payouts), so this adapter only opens a checkout and translates the
 * webhooks Waffo sends back.
 *
 * One Waffo product serves every credit pack: the operator creates a single
 * one-time product (e.g. "API credit") and each checkout prices it at the pack
 * amount through `priceSnapshot` — Waffo's documented way to bill dynamic
 * amounts for AI credits. Tax, where Waffo charges it, is added on top, so the
 * buyer may pay more than the pack and the wallet still receives the pack.
 *
 * Request signing (RSA-SHA256 with the merchant's private key) and webhook
 * verification (Waffo's published public keys, overridable through
 * `WAFFO_WEBHOOK_PUBLIC_KEY` / `WAFFO_WEBHOOK_{TEST,PROD}_PUBLIC_KEY`) are the
 * SDK's job. `@waffo/pancake-ts` is an optional dependency loaded on first use,
 * so an install that never takes Waffo payments never loads it.
 *
 * Our order id survives to the webhook as `orderMerchantExternalId`, which Waffo
 * copies onto the order and every payment and refund event for it.
 */
import type { CheckoutRequest, CheckoutResult, PaymentProvider, WebhookFact } from "./types.js";
import { clean, formatMicros, normalizePem, parseDecimalMicros } from "./http.js";
import { getSettings, resolvedPublicUrl } from "../settings.js";

interface WaffoConfig {
  merchantId: string;
  privateKey: string;
  productId: string;
}

function readConfig(): WaffoConfig | null {
  const settings = getSettings();
  const merchantId = clean(settings.waffoMerchantId);
  const privateKey = settings.waffoPrivateKey ? normalizePem(settings.waffoPrivateKey) : "";
  const productId = clean(settings.waffoProductId);
  if (!merchantId || !privateKey || !productId) return null;
  return { merchantId, privateKey, productId };
}

/** The SDK module, imported once; null when it is not installed or fails to load. */
let sdkModule: Promise<any | null> | null = null;

function loadSdk(): Promise<any | null> {
  sdkModule ??= import("@waffo/pancake-ts").catch((err) => {
    console.error("[payments] @waffo/pancake-ts could not be loaded; Waffo is unavailable:", err?.message ?? err);
    sdkModule = null; // try again next time rather than staying broken for the process's life
    return null;
  });
  return sdkModule;
}

/**
 * The API client, rebuilt only when the credentials change. Its constructor
 * validates both (the merchant id must be a real `MER_…` id, the key must
 * parse), so a typo in the admin form surfaces here with Waffo's own wording.
 */
let client: { key: string; value: any } | null = null;

function clientFor(sdk: any, cfg: WaffoConfig): any {
  const key = `${cfg.merchantId}\n${cfg.privateKey}`;
  if (client?.key === key) return client.value;
  try {
    client = { key, value: new sdk.WaffoPancake({ merchantId: cfg.merchantId, privateKey: cfg.privateKey }) };
  } catch (err: any) {
    throw new Error(`Waffo credentials rejected: ${sdkErrorText(err)}`);
  }
  return client.value;
}

/** A WaffoPancakeError carries its reasons in `errors[]`; anything else has a message. */
function sdkErrorText(err: any): string {
  const reasons = Array.isArray(err?.errors) ? err.errors.map((e: any) => e?.message ?? e?.code).filter(Boolean) : [];
  return reasons.length ? reasons.join("; ") : String(err?.message ?? err);
}

let warnedInsecureReturn = false;

export function createWaffoProvider(): PaymentProvider {
  return {
    info: {
      id: "waffo",
      label: "Card, Apple Pay, Google Pay (Waffo)",
      minUsd: 0.5,
      setupHint:
        "pancake.waffo.ai → create a store and one one-time product (e.g. \"API credit\"; its price does not matter — each checkout sets the amount). Enter the merchant id, the RSA private key and the product id, and the environment (test or live) the key belongs to. Add a webhook for the URL below with the events order.completed and refund.succeeded.",
    },

    isConfigured: () => readConfig() !== null,
    mode: () => (getSettings().waffoEnvironment === "test" ? "test" : "live"),

    async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
      const cfg = readConfig();
      if (!cfg) throw new Error("Waffo is not configured");
      const sdk = await loadSdk();
      if (!sdk) throw new Error("the Waffo SDK is not installed (npm install @waffo/pancake-ts)");
      const order = req.order;

      // Waffo only accepts an https success URL. Without one the buyer still
      // pays and is credited by webhook — they just finish on Waffo's own page
      // and come back by hand, so say so once rather than refuse the sale.
      const secureReturn = /^https:\/\//i.test(req.successUrl);
      if (!secureReturn && !warnedInsecureReturn) {
        warnedInsecureReturn = true;
        console.warn(`[payments] Waffo needs an https return URL; ${resolvedPublicUrl()} is not one, so buyers will not be sent back to the portal`);
      }

      try {
        const session = await clientFor(sdk, cfg).checkout.createSession({
          productId: cfg.productId,
          currency: order.currency,
          priceSnapshot: { amount: formatMicros(order.amountMicros), taxCategory: "saas" },
          ...(req.buyerEmail ? { buyerEmail: req.buyerEmail } : {}),
          ...(secureReturn ? { successUrl: req.successUrl } : {}),
          orderMerchantExternalId: order.id,
          metadata: { brouter_order_id: order.id },
        });
        if (!session?.sessionId || !session?.checkoutUrl) throw new Error("Waffo returned no checkout URL");
        return { sessionId: String(session.sessionId), checkoutUrl: String(session.checkoutUrl) };
      } catch (err) {
        throw new Error(`Waffo checkout failed: ${sdkErrorText(err)}`);
      }
    },

    async readWebhook(headers: Headers, rawBody: string): Promise<WebhookFact | null> {
      const sdk = await loadSdk();
      if (!sdk) throw new Error("the Waffo SDK is not installed (npm install @waffo/pancake-ts)");
      let event: any;
      try {
        // Checks `X-Waffo-Signature` (RSA over `<t>.<raw body>`) against both
        // environments' keys, then parses — the bytes verified are the bytes read.
        event = sdk.verifyWebhook(rawBody, headers.get("x-waffo-signature"));
      } catch {
        return null;
      }

      const type = String(event?.eventType ?? "");
      const data = event?.data ?? {};
      // Waffo's own dedup key is the (eventType, eventId) pair.
      const eventKey = `${type}:${event?.eventId ?? event?.id ?? ""}`;
      const refs = [data.orderMerchantExternalId, data.orderMetadata?.brouter_order_id, data.orderId]
        .filter(Boolean)
        .map(String);

      switch (type) {
        case "order.completed":
          return {
            kind: "paid",
            refs,
            eventKey,
            eventType: type,
            extOrderId: data.orderId ? String(data.orderId) : null,
            amountMicros: parseDecimalMicros(data.chargedAmount ?? data.amount) ?? undefined,
            currency: data.currency ? String(data.currency).toUpperCase() : undefined,
            mode: event?.mode === "test" ? "test" : "live",
            at: Date.parse(event?.timestamp ?? "") || Date.now(),
          };
        case "refund.succeeded":
          return {
            kind: "refunded",
            refs,
            eventKey,
            eventType: type,
            amountMicros: parseDecimalMicros(data.refundedAmount ?? data.amount),
            currency: data.currency ? String(data.currency).toUpperCase() : undefined,
            cumulative: false,
          };
        // Subscriptions and the rest of Waffo's lifecycle events have no
        // meaning for a prepaid top-up.
        default:
          return { kind: "ignored", eventKey, eventType: type };
      }
    },
  };
}
