/**
 * Payment providers, the credit packs they sell, and the one function that
 * turns a provider-confirmed fact into wallet movements.
 *
 * A provider is offered when it has credentials (`isConfigured`), read live
 * from the settings, so an install with no payment keys looks exactly as it
 * did before this folder existed — the portal's "ask the operator for credit"
 * form stays the only way in.
 *
 * Fulfilment is provider-agnostic: every adapter reduces what it was told to a
 * `WebhookFact`, and `fulfilPayment` does the wallet work. That split is why the
 * three providers cannot drift apart in what they credit or how often.
 */
import type { PaymentProvider, WebhookFact } from "./types.js";
import { createPaypalProvider } from "./paypal.js";
import { createStripeProvider } from "./stripe.js";
import { createWaffoProvider } from "./waffo.js";
import {
  creditPaymentOrder,
  findPaymentOrderByProviderRef,
  getPaymentOrder,
  markPaymentOrderFailed,
  microsToUsd,
  recordPaymentEvent,
  refundPaymentOrder,
  runInTransaction,
  setPaymentEventOutcome,
  usdToMicros,
  type PaymentOrder,
} from "../store/userRepos.js";
import { getSettings, resolvedPublicUrl } from "../settings.js";

export type { PaymentProvider, WebhookFact } from "./types.js";

/** Every adapter, in the order the portal lists them. They read credentials per call. */
const PROVIDERS: PaymentProvider[] = [createWaffoProvider(), createPaypalProvider(), createStripeProvider()];

export function allPaymentProviders(): PaymentProvider[] {
  return PROVIDERS;
}

/** The providers that can take money right now. */
export function livePaymentProviders(): PaymentProvider[] {
  return PROVIDERS.filter((p) => p.isConfigured());
}

export function getPaymentProvider(id: string): PaymentProvider | null {
  return PROVIDERS.find((p) => p.info.id === id) ?? null;
}

// ── Credit packs ─────────────────────────────────────────────────────────────

export interface CreditPack {
  /** What the buyer picks; the server prices the checkout from it, never from the client. */
  id: string;
  label: string;
  /** Credit granted, micro-USD. */
  creditMicros: number;
  /** Pre-selected when the buyer opens the dialog. */
  recommended: boolean;
}

const DEFAULT_PACKS = [10, 25, 50, 100, 250];

/**
 * The amounts on offer, from the admin setting ("10,25,50,100"): whole cents,
 * $1–$10,000, de-duplicated, ascending, at most eight. Packs are credit, not
 * prices: the buyer chooses "$25 of credit" and is charged $25 plus whatever tax
 * the provider adds on its side.
 */
export function creditPacks(): CreditPack[] {
  const parsed = String(getSettings().paymentCreditPacks || "")
    .split(/[,\s]+/)
    .map((s) => Math.round(Number(s) * 100) / 100)
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= 10_000);
  const amounts = [...new Set(parsed.length ? parsed : DEFAULT_PACKS)].sort((a, b) => a - b).slice(0, 8);
  return amounts.map((usd, i) => ({
    id: String(usd),
    label: `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`,
    creditMicros: usdToMicros(usd),
    recommended: i === Math.min(1, amounts.length - 1),
  }));
}

/** The live providers for one pack, with the reason when one cannot take it. */
export function providersForPack(pack: CreditPack): { id: string; label: string; unavailableReason?: string }[] {
  const usd = microsToUsd(pack.creditMicros);
  return livePaymentProviders().map((p) => ({
    id: p.info.id,
    label: p.info.label,
    ...(usd < p.info.minUsd ? { unavailableReason: `Minimum $${p.info.minUsd.toFixed(2)}` } : {}),
  }));
}

/**
 * Where the buyer comes back to. No fragment: PayPal appends its own query
 * parameters to the return URL, and a `#…` in the way would swallow them. The
 * portal opens its wallet tab itself when it sees `?payment=`.
 */
export function paymentReturnUrls(orderId: string): { successUrl: string; cancelUrl: string } {
  const base = `${resolvedPublicUrl()}/?order=${encodeURIComponent(orderId)}`;
  return { successUrl: `${base}&payment=return`, cancelUrl: `${base}&payment=cancel` };
}

// ── Fulfilment ───────────────────────────────────────────────────────────────

export interface FulfilResult {
  orderId: string | null;
  detail: string;
}

const usd = (micros: number) => `$${microsToUsd(micros).toFixed(2)}`;

/** The first ref that names one of this provider's orders: ours by id, or the provider's session/payment id. */
function resolveOrder(providerId: string, refs: string[]): PaymentOrder | null {
  for (const ref of refs) {
    const order = getPaymentOrder(ref) ?? findPaymentOrderByProviderRef(providerId, ref);
    if (order) return order;
  }
  return null;
}

/**
 * Credit for a confirmed payment.
 *
 * A charge in USD credits what was paid, up to what the checkout promised: tax
 * a provider added on top is not the buyer's credit, and a discount the
 * operator configured at the provider is honoured. A charge in another currency
 * (a provider converting for the buyer) cannot be compared, so the promise
 * stands — the checkout was opened for exactly that amount.
 */
function creditFor(order: PaymentOrder, amountMicros: number | undefined, currency: string): number {
  if (currency === "USD" && amountMicros !== undefined) return Math.min(amountMicros, order.amountMicros);
  return order.amountMicros;
}

/**
 * How much of an order's credit should stand reversed once this refund is
 * applied. The refund is in charge currency, so it maps onto the credit by
 * proportion — refunding half of a tax-inclusive charge takes back half the
 * credit, not the tax-inclusive figure.
 */
function refundTarget(order: PaymentOrder, fact: Extract<WebhookFact, { kind: "refunded" }>): number {
  const comparable =
    fact.amountMicros !== null &&
    order.chargedMicros > 0 &&
    (!fact.currency || !order.chargedCurrency || fact.currency === order.chargedCurrency);
  if (!comparable) return order.creditedMicros;
  const share = Math.round((order.creditedMicros * fact.amountMicros!) / order.chargedMicros);
  return fact.cumulative ? share : order.refundedMicros + share;
}

function applyFact(providerId: string, fact: WebhookFact): FulfilResult {
  if (fact.kind === "ignored") return { orderId: null, detail: `ignored ${fact.eventType}` };

  // An order id is the only thing tying money to a wallet. A payment that names
  // no order of ours is recorded and left for the operator — a best-guess match
  // would hand one buyer's money to another.
  const order = resolveOrder(providerId, fact.refs);
  if (!order) return { orderId: null, detail: `no order matched (${fact.refs.join(", ") || "no reference"})` };
  if (order.provider !== providerId) return { orderId: order.id, detail: `order belongs to ${order.provider}; not applied` };

  if (fact.kind === "paid") {
    // A test payment must never load a live wallet.
    if (fact.mode !== order.mode) {
      return { orderId: order.id, detail: `${fact.mode} payment for a ${order.mode} order; not credited` };
    }
    const currency = (fact.currency ?? order.currency).toUpperCase();
    const credit = creditFor(order, fact.amountMicros, currency);
    const credited = creditPaymentOrder(order.id, {
      creditMicros: credit,
      chargedMicros: fact.amountMicros ?? order.amountMicros,
      chargedCurrency: currency,
      extOrderId: fact.extOrderId,
      paidAt: new Date(fact.at).toISOString(),
    });
    return { orderId: order.id, detail: credited ? `credited ${usd(credit)}` : `already ${order.status}` };
  }

  if (fact.kind === "failed") {
    const changed = markPaymentOrderFailed(order.id, fact.status, fact.reason);
    return { orderId: order.id, detail: changed ? `marked ${fact.status}` : `left ${order.status}` };
  }

  const debited = refundPaymentOrder(order.id, refundTarget(order, fact), `refund:${providerId}:${order.id}`);
  return { orderId: order.id, detail: debited > 0 ? `took back ${usd(debited)}` : "nothing left to take back" };
}

/**
 * Apply one provider-confirmed fact, exactly once.
 *
 * The delivery is recorded and applied in a single transaction: a redelivery of
 * an applied event finds its record and changes nothing, while one whose
 * processing threw left no record — so the provider's retry is processed
 * rather than dropped. Within that, the order's own state transitions make two
 * *different* confirmations of the same payment credit once.
 */
export function fulfilPayment(providerId: string, fact: WebhookFact, payload: string): FulfilResult {
  return runInTransaction(() => {
    const mode = fact.kind === "paid" ? fact.mode : (getPaymentProvider(providerId)?.mode() ?? "live");
    if (!recordPaymentEvent(providerId, fact.eventKey, fact.eventType, mode, payload)) {
      return { orderId: null, detail: "duplicate delivery" };
    }
    const result = applyFact(providerId, fact);
    setPaymentEventOutcome(providerId, fact.eventKey, result.orderId, result.detail);
    return result;
  });
}
