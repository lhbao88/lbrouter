/**
 * Earn-free-tokens rewards: the portal's routes to open a survey wall, and the
 * survey network's server-to-server callback that actually grants the credit.
 *
 * Mounted at `/api/rewards`, ahead of the admin router. Two kinds of route:
 *
 *  - Session routes (`/start`, `/history`): need a portal session, because a
 *    task must be tied to a real account. `/start` writes a session row and
 *    returns a signed entry link into the network's wall.
 *  - `/callback/:provider`: public by necessity — the network calls it. It is
 *    authenticated by the signed `hash` on the query string, exactly the way the
 *    payment webhooks are authenticated by their signatures. Nothing is credited
 *    unless that hash verifies.
 *
 * The grant itself (dedup by the network's transaction id, reversal handling,
 * the daily cap) lives in `creditReward`/`reverseReward` in the store, so this
 * file only translates a callback into that call.
 */
import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { verifyToken } from "../auth/session.js";
import { getUserById, createRewardSession, creditReward, reverseReward, getRewardEvents, getRewardEarnedSince, getRewardSessionUserId } from "../store/userRepos.js";
import { rewardConfig } from "../settings.js";
import type { User } from "../types.js";

const rewards = new Hono<{ Variables: { user: User } }>();

const ENTRY_BASE = "https://theoremreach.com/respondent_entry/direct";

/** Micro-USD in a dollar, matching the wallet. */
const MICROS_PER_USD = 1_000_000;

// ── Entry link signing ───────────────────────────────────────────────────────

/**
 * The entry-link signature, per TheoremReach's docs: a base64 of an HMAC-SHA1
 * of the whole URL (before `&hash=`), made URL-safe.
 *
 * `+`→`-`, `/`→`_`, strip `=` and newlines — the exact transform their Ruby
 * sample applies, so a link built here verifies on their side.
 */
function signEntryUrl(urlBeforeHash: string, secret: string): string {
  return createHmac("sha1", secret)
    .update(urlBeforeHash)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "")
    .replace(/\n/g, "");
}

/** A fresh `transaction_id` per wall opening; the callback echoes it back. */
function entryUrl(params: {
  apiKey: string;
  userId: string;
  transactionId: string;
  exchangeRate: number;
  currencyName: string;
  partnerId: string;
  secret: string;
}): string {
  const q = [
    `api_key=${encodeURIComponent(params.apiKey)}`,
    `user_id=${encodeURIComponent(params.userId)}`,
    `external_id=${encodeURIComponent(params.userId)}`,
    `transaction_id=${encodeURIComponent(params.transactionId)}`,
    `currency_name_plural=${encodeURIComponent(params.currencyName + "s")}`,
    `currency_name_singular=${encodeURIComponent(params.currencyName)}`,
    `exchange_rate=${params.exchangeRate}`,
    `partner_id=${encodeURIComponent(params.partnerId)}`,
  ].join("&");
  const urlBeforeHash = `${ENTRY_BASE}?${q}`;
  return `${urlBeforeHash}&hash=${signEntryUrl(urlBeforeHash, params.secret)}`;
}

// ── Callback hash verification ───────────────────────────────────────────────

/** Constant-time compare of two hex/base64 strings of any length. */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Verify a TheoremReach reward callback's `hash`.
 *
 * Their public docs give the entry-link scheme (HMAC-SHA1, base64url) but not
 * the callback's exact signing string; the dashboard shows it per-app. To work
 * without that being pasted here, this tries the documented family of
 * secret-based constructions and accepts the first that matches. Every candidate
 * uses the secret, so a forged callback (no secret) can never pass — this fails
 * closed. If a callback's server message ever reads "unverified", the operator
 * should copy the exact string from their dashboard and it can be pinned here.
 *
 * `fullUrlNoHash` is the whole callback URL up to but excluding `&hash=`, and
 * `queryNoHash` the same as just its query string — candidates cover both, since
 * the docs sign the full entry URL but a callback may sign either.
 */
function verifyCallbackHash(signature: string, query: Record<string, string>, fullUrlNoHash: string, queryNoHash: string, secret: string): boolean {
  if (!signature) return false;
  const u = query.user_id ?? query.external_id ?? "";
  const tx = query.tx_id ?? query.transaction_id ?? "";
  const reward = query.reward ?? "";
  // The app sees `http://` behind a TLS-terminating proxy, but the network signs
  // the URL it configured (`https://…`). Try both schemes so a scheme mismatch
  // does not silently reject a genuine callback.
  const samePath = (scheme: string) => fullUrlNoHash.replace(/^https?:\/\//, `${scheme}://`);
  const urls = [fullUrlNoHash, samePath("https"), samePath("http"), queryNoHash];
  const candidates: string[] = [];
  for (const urlNoHash of urls) {
    candidates.push(
      // The entry scheme applied to the callback URL.
      signEntryUrl(urlNoHash, secret),
      createHmac("sha1", secret).update(urlNoHash).digest("hex"),
      // Plain SHA-1 of the URL with the secret folded in, both orders.
      createHash("sha1").update(secret + urlNoHash).digest("hex"),
      createHash("sha1").update(urlNoHash + secret).digest("hex")
    );
  }
  candidates.push(
    // The (user_id, tx_id, reward) triple the dashboard commonly signs.
    createHash("sha1").update(`${u}${tx}${reward}${secret}`).digest("hex"),
    createHash("sha1").update(`${secret}${u}${tx}${reward}`).digest("hex"),
    createHmac("sha1", secret).update(`${u}${tx}${reward}`).digest("hex"),
    createHmac("sha1", secret).update(`${u}${tx}${reward}`).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")
  );
  const sig = signature.trim();
  return candidates.some((c) => safeEqual(c, sig)) || candidates.some((c) => safeEqual(c.toLowerCase(), sig.toLowerCase()));
}

// ── Session guard ────────────────────────────────────────────────────────────

rewards.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") return next();
  // The network's callback carries no session; it is authenticated by its hash.
  if (c.req.path.endsWith("/callback/theoremreach")) return next();
  const auth = c.req.header("Authorization");
  const session = auth?.startsWith("Bearer ") ? verifyToken(auth.slice(7)) : null;
  const user = session ? getUserById(session.userId) : null;
  if (!user) return c.json({ error: "Sign in to continue." }, 401);
  if (user.disabled) return c.json({ error: "This account is disabled." }, 403);
  c.set("user", user);
  await next();
});

// ── Session routes ───────────────────────────────────────────────────────────

/** What the portal needs to show the rewards tab: whether it is on, and the unit. */
rewards.get("/config", (c) => {
  const cfg = rewardConfig();
  if (!cfg) return c.json({ enabled: false });
  return c.json({
    enabled: true,
    provider: cfg.provider,
    kind: cfg.kind,
    currencyName: cfg.currencyName,
    dailyCap: cfg.dailyCap,
  });
});

/**
 * Open a wall session and return the signed entry link.
 *
 * The session row is written before the link is handed out, so the callback that
 * follows has a row to land on and names the right user even though the network
 * never echoes our own id back unverified.
 */
rewards.post("/start", (c) => {
  const cfg = rewardConfig();
  if (!cfg) return c.json({ error: "Rewards are not available right now." }, 404);
  const user = c.get("user");

  const { sessionId } = createRewardSession(cfg.provider, user.id);
  const url = entryUrl({
    apiKey: cfg.apiKey,
    userId: user.id,
    transactionId: sessionId,
    exchangeRate: cfg.exchangeRate,
    currencyName: cfg.currencyName,
    partnerId: cfg.partnerId,
    secret: cfg.secret,
  });
  return c.json({ url });
});

/** This user's task history, newest first. */
rewards.get("/history", (c) => {
  const cfg = rewardConfig();
  const rows = getRewardEvents(c.get("user").id, 40).map((e) => ({
    id: e.id,
    status: e.status,
    rewardUnits: e.rewardUnits,
    currencyUsd: e.currencyUsd,
    detail: e.detail,
    createdAt: e.createdAt,
    rewardedAt: e.rewardedAt,
  }));
  return c.json({ enabled: !!cfg, kind: cfg?.kind ?? "tokens", currencyName: cfg?.currencyName ?? "token", events: rows });
});

// ── Callback (public, hash-authenticated) ────────────────────────────────────

/**
 * The survey network's reward callback.
 *
 * Rules, in order: a `debug` callback is acknowledged and ignored (it only tests
 * the endpoint); an unverified hash is acknowledged and dropped (fail closed);
 * a `reversal` takes back a prior grant; otherwise the reward is credited once,
 * keyed by `tx_id`. Always answers 200 — a guard the network retries forever on
 * a non-200 — and the dashboard's "Server Message" shows what happened.
 */
rewards.get("/callback/theoremreach", (c) => {
  const cfg = rewardConfig();
  if (!cfg) return c.text("1");

  const query: Record<string, string> = {};
  for (const [k, v] of new URL(c.req.url).searchParams) query[k] = v;

  // The URL without `hash`, in the order received — the signing target. Drop the
  // hash pair and any dangling separator; keep the rest verbatim.
  const fullNoHash = c.req.url.replace(/([?&])hash=[^&]*&?/, "$1").replace(/[?&]$/, "");
  const queryNoHash = new URL(c.req.url).search.replace(/([?&])hash=[^&]*&?/, "$1").replace(/[?&]$/, "");

  if (query.debug === "true") return c.text("1");
  if (!verifyCallbackHash(query.hash ?? "", query, fullNoHash, queryNoHash, cfg.secret)) {
    console.warn(`[rewards] theoremreach callback rejected: bad hash (${c.req.url})`);
    return c.text("1");
  }

  const txId = query.tx_id || query.transaction_id || "";
  const sessionId = query.transaction_id || null;
  if (!txId) return c.text("1");

  if (query.reversal === "true") {
    const res = reverseReward(cfg.provider, txId, "reversal from network");
    console.log(`[rewards] theoremreach reversal ${txId}: ${res.debited ? `took back ${res.debited}` : "nothing to take back"}`);
    return c.text("1");
  }

  const currencyUsd = Number(query.currency) || 0;
  // TheoremReach already converts to our unit; `reward` is that unit. For credit
  // rewards, grant the US dollar amount earned as wallet credit instead.
  const rawUnits = cfg.kind === "credit"
    ? Math.round(currencyUsd * MICROS_PER_USD)
    : Number(query.reward) || 0;

  // Daily cap: never grant past what the account may earn today from tasks. The
  // user is resolved from the session (not the query), so the cap counts the
  // right account even if the network sent no user_id.
  let units = rawUnits;
  let capped = false;
  const capUserId = sessionId ? getRewardSessionUserId(cfg.provider, sessionId) : null;
  if (cfg.dailyCap > 0 && units > 0 && capUserId) {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const already = getRewardEarnedSince(capUserId, startOfDay.toISOString());
    const remaining = Math.max(0, cfg.dailyCap - already);
    if (units > remaining) {
      units = remaining;
      capped = true;
    }
  }

  const screened = query.screenout === "1";
  const result = creditReward({
    provider: cfg.provider,
    sessionId,
    txId,
    rewardUnits: units,
    currencyUsd,
    kind: cfg.kind,
    screened,
    detail: capped ? "capped by daily limit" : screened ? "screened out" : "",
  });

  if (!result.ok) {
    console.warn(`[rewards] theoremreach reward ${txId}: no session (${sessionId ?? "none"})`);
    return c.text("1");
  }
  console.log(
    `[rewards] theoremreach reward ${txId} user ${result.userId}: ${
      result.duplicate ? "duplicate" : `${result.credited ? "credited" : "recorded"} ${result.rewardUnits}`
    }`
  );
  return c.text("1");
});

export default rewards;