/**
 * Online top-ups: the buyer-facing checkout routes and the provider webhooks.
 *
 * Mounted at `/api/payments`, ahead of the admin router (see `index.ts`):
 *
 *  - `GET /providers` — public: the packs on offer and which providers can take
 *    each. An install with no provider configured answers `enabled: false`.
 *  - `POST /:provider/webhook` — public by necessity, authenticated by the
 *    provider's own signature inside each adapter. This is where credit moves.
 *  - Everything else needs a portal session: open a checkout, read your own
 *    orders, and ask the server to capture an approved PayPal order.
 *
 * The redirect back from a hosted checkout is just a URL to the portal, which
 * then polls the order. A browser reaching a URL proves nothing about money.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { verifyToken } from "../auth/session.js";
import {
  countPaymentOrdersSince,
  depositBonusFor,
  depositBonusRule,
  createPaymentOrder,
  getPaymentOrder,
  getPaymentOrdersByUser,
  getUserById,
  markPaymentOrderSession,
  microsToUsd,
  type PaymentOrder,
} from "../store/userRepos.js";
import {
  creditPacks,
  fulfilPayment,
  getPaymentProvider,
  livePaymentProviders,
  paymentReturnUrls,
  providersForPack,
} from "../payments/index.js";
import { capturePaypalOrder } from "../payments/paypal.js";
import type { User } from "../types.js";

const payments = new Hono<{ Variables: { user: User } }>();

/** One line, no stack, bounded — what goes in a log or an order's `error`. */
function failure(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/[\r\n]+/g, " ").slice(0, 500);
}

/** An order as its buyer sees it; never the internal error text. */
function orderView(order: PaymentOrder) {
  return {
    id: order.id,
    provider: order.provider,
    status: order.status,
    amountUsd: microsToUsd(order.amountMicros),
    creditedUsd: microsToUsd(order.creditedMicros),
    refundedUsd: microsToUsd(order.refundedMicros),
    createdAt: order.createdAt,
    paidAt: order.paidAt,
  };
}

// ── Public ───────────────────────────────────────────────────────────────────

payments.get("/providers", (c) => {
  const packs = creditPacks().map((pack) => ({
    id: pack.id,
    label: pack.label,
    creditUsd: microsToUsd(pack.creditMicros),
    bonusUsd: microsToUsd(depositBonusFor(pack.creditMicros)),
    recommended: pack.recommended,
    providers: providersForPack(pack),
  }));
  const bonus = depositBonusRule();
  return c.json({
    enabled: packs.some((p) => p.providers.some((x) => !x.unavailableReason)),
    providers: livePaymentProviders().map((p) => ({ id: p.info.id, label: p.info.label })),
    depositBonus: bonus
      ? { payUsd: microsToUsd(bonus.payMicros), bonusUsd: microsToUsd(bonus.bonusMicros) }
      : null,
    packs,
  });
});

/**
 * Every provider's webhook.
 *
 * `c.req.text()` is the body exactly as sent, which is what a signature covers;
 * the adapters verify those bytes and only then parse them. A bad signature is
 * 401 and records nothing. When the signature cannot be checked at all (no
 * secret configured, the provider unreachable) the answer is 503, which
 * providers retry — 401 would tell them to give up on a genuine payment.
 */
payments.post(
  "/:provider/webhook",
  bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: "payload too large" }, 413) }),
  async (c) => {
    const provider = getPaymentProvider(c.req.param("provider"));
    if (!provider) return c.json({ error: "Unknown payment provider" }, 404);
    const id = provider.info.id;
    const raw = await c.req.text();

    let fact;
    try {
      fact = await provider.readWebhook(c.req.raw.headers, raw);
    } catch (err) {
      console.error(`[payments] ${id} webhook could not be verified: ${failure(err)}`);
      return c.json({ error: "verification unavailable" }, 503);
    }
    if (!fact) {
      console.warn(`[payments] ${id} webhook rejected: bad or missing signature`);
      return c.json({ error: "invalid signature" }, 401);
    }

    try {
      const result = fulfilPayment(id, fact, raw);
      console.log(`[payments] ${id} ${fact.eventType}: ${result.detail}`);
      return c.json({ received: true });
    } catch (err) {
      // Nothing was recorded (the transaction rolled back), so the provider's
      // retry is processed afresh.
      console.error(`[payments] ${id} ${fact.eventType} could not be applied: ${failure(err)}`);
      return c.json({ error: "processing failed" }, 500);
    }
  }
);

// ── Signed-in buyers ─────────────────────────────────────────────────────────

payments.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") return next();
  const auth = c.req.header("Authorization");
  const session = auth?.startsWith("Bearer ") ? verifyToken(auth.slice(7)) : null;
  const user = session ? getUserById(session.userId) : null;
  if (!user) return c.json({ error: "Sign in to continue." }, 401);
  if (user.disabled) return c.json({ error: "This account is disabled." }, 403);
  c.set("user", user);
  await next();
});

/** Checkouts one account may open in a window — enough for retries, not for scripting. */
const CHECKOUT_LIMIT = 10;
const CHECKOUT_WINDOW_MS = 10 * 60_000;

/**
 * Open a hosted checkout for one credit pack.
 *
 * The buyer names a pack and a provider; the amount comes from the server's own
 * pack list, so a tampered request can neither change the price nor the credit.
 * The order row is written before the provider is called, so a webhook racing
 * the response has a row to land on.
 */
payments.post("/checkout", async (c) => {
  const user = c.get("user");
  if (!user.email) return c.json({ error: "Add an email address to your account before paying." }, 400);

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "A JSON body is required." }, 400);
  }

  const provider = getPaymentProvider(String(body.provider ?? ""));
  if (!provider || !provider.isConfigured()) return c.json({ error: "That payment method is not available." }, 400);

  const pack = creditPacks().find((p) => p.id === String(body.packId ?? ""));
  if (!pack) return c.json({ error: "Choose an amount from the list." }, 400);

  const blocked = providersForPack(pack).find((p) => p.id === provider.info.id)?.unavailableReason;
  if (blocked) return c.json({ error: blocked }, 400);

  const since = new Date(Date.now() - CHECKOUT_WINDOW_MS).toISOString();
  if (countPaymentOrdersSince(user.id, since) >= CHECKOUT_LIMIT) {
    return c.json({ error: "Too many checkouts started in a short time. Please wait a few minutes." }, 429);
  }

  const order = createPaymentOrder({
    userId: user.id,
    provider: provider.info.id,
    mode: provider.mode(),
    amountMicros: pack.creditMicros,
    currency: "USD",
  });

  const { successUrl, cancelUrl } = paymentReturnUrls(order.id);
  try {
    const session = await provider.createCheckout({ order, buyerEmail: user.email, successUrl, cancelUrl });
    markPaymentOrderSession(order.id, session);
    return c.json({ orderId: order.id, checkoutUrl: session.checkoutUrl });
  } catch (err) {
    const reason = failure(err);
    console.error(`[payments] ${provider.info.id} checkout failed: ${reason}`);
    markPaymentOrderSession(order.id, { error: reason });
    return c.json({ error: "The payment provider could not open a checkout. Please try again shortly." }, 502);
  }
});

/** The buyer's own checkouts, newest first — including ones that never completed. */
payments.get("/orders", (c) => c.json(getPaymentOrdersByUser(c.get("user").id, 25).map(orderView)));

/** One of the buyer's own orders: what the portal polls after a redirect back. */
payments.get("/orders/:id", (c) => {
  const order = getPaymentOrder(c.req.param("id"));
  if (!order || order.userId !== c.get("user").id) return c.json({ error: "No such payment." }, 404);
  return c.json(orderView(order));
});

/**
 * Capture a PayPal order the buyer approved and was sent back from.
 *
 * Approval moves no money; the capture does, and PayPal's answer to it is a
 * server-to-server confirmation, so it credits through the same idempotent path
 * as a webhook. If the `CHECKOUT.ORDER.APPROVED` webhook captured first, PayPal
 * returns that same capture and the order is already paid.
 */
payments.post("/paypal/:orderId/capture", async (c) => {
  const order = getPaymentOrder(c.req.param("orderId"));
  if (!order || order.userId !== c.get("user").id || order.provider !== "paypal") {
    return c.json({ error: "No such payment." }, 404);
  }
  if (!order.sessionId || (order.status !== "pending" && order.status !== "failed")) return c.json(orderView(order));

  try {
    const fact = await capturePaypalOrder(order.sessionId);
    if (fact) {
      const result = fulfilPayment("paypal", fact, JSON.stringify({ paypalOrderId: order.sessionId }));
      console.log(`[payments] paypal capture on return: ${result.detail}`);
    }
  } catch (err) {
    console.error(`[payments] paypal capture failed: ${failure(err)}`);
    return c.json({ ...orderView(getPaymentOrder(order.id)!), error: "PayPal could not confirm the payment yet." }, 502);
  }
  return c.json(orderView(getPaymentOrder(order.id)!));
});

export default payments;
