/**
 * The shape every payment provider adapter speaks.
 *
 * Two rules hold across all of them, and they are the whole security model of
 * this folder:
 *
 *  1. **Credit moves on a provider-confirmed fact, never on the browser.**
 *     `readWebhook` may only report a payment after checking a signature the
 *     provider alone can produce, and PayPal's capture is a server-to-server
 *     call whose response is itself the provider's confirmation.
 *  2. **Creating a checkout is not paying.** `createCheckout` returns a URL the
 *     buyer is sent to; nothing it returns says money moved.
 *
 * Amounts are ×1e6 integers throughout (micro-units of the named currency),
 * like the wallet's micro-USD.
 */
import type { PaymentOrder } from "../store/userRepos.js";

export type PaymentProviderId = "waffo" | "paypal" | "stripe";

/** A provider as the portal and admin surfaces see it. */
export interface PaymentProviderInfo {
  id: PaymentProviderId;
  label: string;
  /** Smallest pack this provider will charge for, in USD. */
  minUsd: number;
  /** What the operator has to set up, shown in the admin Payments tab. */
  setupHint: string;
}

export interface CheckoutRequest {
  order: PaymentOrder;
  buyerEmail: string | null;
  successUrl: string;
  cancelUrl: string;
}

export interface CheckoutResult {
  sessionId: string;
  checkoutUrl: string;
}

/**
 * What a verified delivery means.
 *
 * `refs` are every identifier the event carries that could name the order:
 * our own order id when the provider echoed it back, and the provider's ids
 * for the checkout session or payment. They are tried in order — refund events
 * in particular often carry only the provider's payment id, which the order
 * recorded when it was credited. `eventKey` is the provider's dedup key.
 */
export type WebhookFact =
  | {
      kind: "paid";
      refs: string[];
      eventKey: string;
      eventType: string;
      /** The provider's id for this payment, recorded on the order. */
      extOrderId: string | null;
      /** What was charged, ×1e6 of `currency`; omitted when the event does not say. */
      amountMicros?: number;
      currency?: string;
      /** The environment the payment happened in. */
      mode: "test" | "live";
      /** When the provider says it happened, epoch ms. */
      at: number;
    }
  | {
      kind: "failed";
      refs: string[];
      eventKey: string;
      eventType: string;
      /** `canceled`: abandoned or expired. `failed`: the provider refused the payment. */
      status: "failed" | "canceled";
      reason: string;
    }
  | {
      kind: "refunded";
      refs: string[];
      eventKey: string;
      eventType: string;
      /** Amount given back, ×1e6 of `currency`; null means "all of it". */
      amountMicros: number | null;
      currency?: string;
      /** True when `amountMicros` is the running total refunded so far (Stripe), not this refund alone. */
      cumulative: boolean;
    }
  | { kind: "ignored"; eventKey: string; eventType: string };

export interface PaymentProvider {
  info: PaymentProviderInfo;
  /** Credentials present, so checkouts can be offered. */
  isConfigured(): boolean;
  /** The environment new checkouts open in. */
  mode(): "test" | "live";
  createCheckout(req: CheckoutRequest): Promise<CheckoutResult>;
  /**
   * Authenticate one delivery and say what it means. Returns null when the
   * signature does not check out (the route answers 401 and records nothing);
   * throws when it cannot be checked at all (503, so the provider retries).
   * `rawBody` must be the bytes as sent — re-serialized JSON does not verify.
   */
  readWebhook(headers: Headers, rawBody: string): Promise<WebhookFact | null>;
}
