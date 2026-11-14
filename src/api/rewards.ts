/**
 * Earn-free-tokens rewards: the portal's routes to open a survey wall, and the
 * survey networks' server-to-server callbacks that actually grant the credit.
 *
 * Mounted at `/api/rewards`, ahead of the admin router. Two kinds of route:
 *
 *  - Session routes (`/config`, `/start`, `/history`): need a portal session,
 *    because a task must be tied to a real account. `/start` writes a session row
 *    and returns a signed entry link into the chosen network's wall.
 *  - `/callback/:provider`: public by necessity — a network calls it. It is
 *    authenticated by that network's own signature on the query string, exactly
 *    the way the payment webhooks are authenticated by theirs. Nothing is credited
 *    unless the signature verifies.
 *
 * Several networks can be live at once and a user may pick any of them, so the
 * network-specific work (the signed entry link, the callback signature) lives in
 * `../rewards/<network>.ts` behind the `RewardNetwork` interface, and this file
 * holds only the parts that are the same for all of them: the session, the daily
 * cap, and the grant. Adding a network does not touch this file.
 */
import { Hono } from "hono";
import { clientIp } from "../net/clientIp.js";
import { buildIpMatcher } from "../rewards/ipAllowlist.js";
import { verifyToken } from "../auth/session.js";
import { getUserById, createRewardSession, creditReward, reverseReward, getRewardEvents, getRewardEarnedSince, getRewardSessionUserId } from "../store/userRepos.js";
import { liveRewardNetworks, getRewardNetwork, rewardPayout, rewardsEnabled, allRewardNetworkIds } from "../rewards/index.js";
import { getSettings } from "../settings.js";
import type { User } from "../types.js";

const rewards = new Hono<{ Variables: { user: User } }>();

/**
 * One matcher per network, built on first use.
 *
 * Building a BlockList parses every range; doing that on each callback would be
 * wasted work on the one route a network may call thousands of times a day. The
 * list is a constant published by the network, so it cannot go stale at runtime —
 * a change ships as a deploy.
 */
const ipMatchers = new Map<string, ReturnType<typeof buildIpMatcher>>();
function callbackIpMatcher(net: { id: string; callbackIps?: string[] }) {
  let m = ipMatchers.get(net.id);
  if (!m) {
    m = buildIpMatcher(net.callbackIps ?? []);
    ipMatchers.set(net.id, m);
  }
  return m;
}

/** Micro-USD in a dollar, matching the wallet. */
const MICROS_PER_USD = 1_000_000;

// ── Session guard ────────────────────────────────────────────────────────────

rewards.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") return next();
  // A network's callback carries no session; it is authenticated by its signature.
  if (c.req.path.includes("/callback/")) return next();
  const auth = c.req.header("Authorization");
  const session = auth?.startsWith("Bearer ") ? verifyToken(auth.slice(7)) : null;
  const user = session ? getUserById(session.userId) : null;
  if (!user) return c.json({ error: "Sign in to continue." }, 401);
  if (user.disabled) return c.json({ error: "This account is disabled." }, 403);
  c.set("user", user);
  await next();
});

// ── Session routes ───────────────────────────────────────────────────────────

/**
 * What the portal needs to show the rewards tab: whether it is on at all, the
 * payout unit, and the list of networks a user can choose from. A network is
 * listed only when it can actually serve a task (credentials present), so the
 * list never dangles a wall that would not credit. The daily cap's left-today
 * figure is per user, so it is computed here rather than sent as a constant.
 */
rewards.get("/config", (c) => {
  const user = c.get("user");
  const payout = rewardPayout();
  const networks = liveRewardNetworks();
  if (!networks.length) return c.json({ enabled: false });

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const earnedToday = getRewardEarnedSince(user.id, startOfDay.toISOString());

  return c.json({
    enabled: true,
    kind: payout.kind,
    currencyName: payout.currencyName,
    dailyCap: payout.dailyCap,
    earnedToday,
    // The networks a user may open, in the order the operator's dashboard lists
    // them. Each carries only what the portal shows — never a secret.
    networks: networks.map((n) => ({ id: n.id, label: n.label, blurb: n.blurb })),
  });
});

/**
 * Open a wall session on one network and return its signed entry link.
 *
 * The session row is written before the link is handed out, so the callback that
 * follows has a row to land on and names the right user even though the network
 * never echoes our own id back unverified. The network is named by the request
 * (a user may choose among several); an unknown or unconfigured one is refused
 * rather than silently defaulting, so a stale link cannot open the wrong wall.
 */
rewards.post("/start", async (c) => {
  const networks = liveRewardNetworks();
  if (!networks.length) return c.json({ error: "Rewards are not available right now." }, 404);
  const user = c.get("user");

  let body: { network?: string } = {};
  try { body = await c.req.json(); } catch { /* an empty body is fine */ }
  const wanted = typeof body.network === "string" ? body.network : "";
  // No network named: the first live one, so an older client (which predates the
  // choice) still opens a wall. A named one that is not live is an error.
  const net = wanted ? getRewardNetwork(wanted) : networks[0];
  if (!net || !net.isConfigured(getSettings())) {
    return c.json({ error: "That task provider is not available." }, 404);
  }

  const payout = rewardPayout();
  const { sessionId } = createRewardSession(net.id, user.id);
  const url = net.entryUrl(
    {
      userId: user.id,
      transactionId: sessionId,
      exchangeRate: payout.exchangeRate,
      currencyName: payout.currencyName,
      email: user.email || undefined,
      displayName: user.displayName || undefined,
      clientIp: clientIp(c),
    },
    getSettings()
  );
  if (!url) return c.json({ error: "That task provider is not available." }, 404);
  return c.json({ url, network: net.id });
});

/** This user's task history, newest first, tagged with the network it came from. */
rewards.get("/history", (c) => {
  const payout = rewardPayout();
  const rows = getRewardEvents(c.get("user").id, 40).map((e) => ({
    id: e.id,
    provider: e.provider,
    status: e.status,
    rewardUnits: e.rewardUnits,
    currencyUsd: e.currencyUsd,
    detail: e.detail,
    createdAt: e.createdAt,
    rewardedAt: e.rewardedAt,
  }));
  return c.json({
    enabled: rewardsEnabled(),
    kind: payout.kind,
    currencyName: payout.currencyName,
    events: rows,
  });
});

// ── Callback (public, signature-authenticated) ───────────────────────────────

/**
 * A survey network's reward callback.
 *
 * The network is taken from the path. Rules, in order: a `test` callback is
 * acknowledged and ignored (it only probes the endpoint); an unverified
 * signature is acknowledged and dropped (fail closed); a reversal takes back a
 * prior grant; otherwise the reward is credited once, keyed by the network's
 * transaction id. Always answers 200 — a guard the network retries forever on a
 * non-200 — and its "Server Message" shows what happened.
 */
rewards.get("/callback/:provider", async (c) => {
  const net = getRewardNetwork(c.req.param("provider"));
  // Every arrival is logged before anything can drop it. A network's test button
  // and its real postbacks both hit this route, and a silent drop here is the
  // hardest thing to diagnose from the outside — the caller sees "1" and assumes
  // success. One line up front makes "did it even reach us" answerable.
  console.log(`[rewards] ${c.req.param("provider")} callback: ${c.req.url}`);
  // An unknown provider is acknowledged so a misconfigured URL does not loop.
  if (!net) {
    console.warn(`[rewards] unknown network "${c.req.param("provider")}" — ignored (known: ${allRewardNetworkIds()})`);
    return c.text("1");
  }

  const query: Record<string, string> = {};
  for (const [k, v] of new URL(c.req.url).searchParams) query[k] = v;

  // The URL without the signature, in the order received — the signing target.
  // Drop the signature pair and any dangling separator; keep the rest verbatim.
  // CPX templates name it `hash={secure_hash}` in one place and `secure_hash` in
  // another, so both are stripped; every network's own `hash` is stripped too.
  const sigKeys = net.id === "cpx" ? ["secure_hash", "hash"] : ["hash"];
  const stripSig = (s: string) => {
    let out = s;
    for (const k of sigKeys) out = out.replace(new RegExp(`([?&])${k}=[^&]*&?`), "$1");
    return out.replace(/[?&]$/, "");
  };
  const fullNoHash = stripSig(c.req.url);
  const queryNoHash = stripSig(new URL(c.req.url).search);

  if (!net.verify(query, fullNoHash, queryNoHash, getSettings(), c.req.raw.headers)) {
    console.warn(`[rewards] ${net.id} callback rejected: bad signature`);
    return c.text(callbackAck(net.id));
  }

  // A second lock, on for networks that publish their sending addresses. The
  // signature already proves the caller holds the secret; this additionally
  // proves the call came from the network and not from a replayed URL. It is
  // only enforced when the address is knowable — behind an unconfigured proxy
  // the peer is the proxy, and a hard check would reject genuine callbacks.
  const source = clientIp(c);
  if (net.callbackIps?.length && source && !callbackIpMatcher(net).check(source)) {
    // Logged, not silent: a genuine callback rejected here means the published
    // list changed, which the operator must learn from the log rather than
    // discover as "my rewards stopped crediting".
    console.warn(`[rewards] ${net.id} callback rejected: source ${source} is not in the network's published IP list`);
    return c.text(callbackAck(net.id));
  }

  const cb = net.parse(query, getSettings());
  if (cb.test) {
    console.log(`[rewards] ${net.id}: test callback — acknowledged, nothing credited`);
    return c.text(callbackAck(net.id));
  }
  if (!cb.txId) {
    console.warn(
      `[rewards] ${net.id}: no transaction id in the callback — acknowledged, nothing credited. ` +
        `A network's test button often sends none; a real completion always carries one.`
    );
    return c.text(callbackAck(net.id));
  }
  // An operator misconfiguration the network reports as a normal callback — a
  // payout that arrives at zero. Logged on every occurrence, since it is silent
  // from the user's side and only the operator can fix it.
  if (cb.warning) console.warn(`[rewards] ${net.id}: ${cb.warning}`);

  const payout = rewardPayout();

  if (cb.reversal) {
    const res = reverseReward(net.id, cb.txId, "reversal from network");
    console.log(`[rewards] ${net.id} reversal ${cb.txId}: ${res.debited ? `took back ${res.debited}` : "nothing to take back"}`);
    return c.text(callbackAck(net.id));
  }

  // The reward in our own unit. A credit reward is always US dollars, so the
  // network's `currency`/`amount_usd` is what counts no matter which unit its own
  // `reward`/`amount_local` field is in — a dollar earned is a dollar. A token
  // reward uses what the network already converted to our unit when it reports
  // one (TheoremReach does), else the dollar amount times the operator's rate.
  // An amount the adapter has judged untrustworthy (a wrong profile currency CPX
  // would have us multiply into an over-payment) is recorded but never paid. See
  // NormalizedCallback.unpayable — a misconfigured payout is worse than none.
  const rawUnits = cb.unpayable
    ? 0
    : payout.kind === "credit"
      ? Math.round(cb.currencyUsd * MICROS_PER_USD)
      : cb.rawUnits !== null
        ? cb.rawUnits
        : Math.round(cb.currencyUsd * payout.exchangeRate);

  // Daily cap: never grant past what the account may earn today from tasks. The
  // user is resolved from the session (not the query), so the cap counts the
  // right account even when the network sends no user id.
  let units = rawUnits;
  let capped = false;
  const capUserId = cb.sessionId ? getRewardSessionUserId(net.id, cb.sessionId) : null;
  if (payout.dailyCap > 0 && units > 0 && capUserId) {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const already = getRewardEarnedSince(capUserId, startOfDay.toISOString());
    const remaining = Math.max(0, payout.dailyCap - already);
    if (units > remaining) {
      units = remaining;
      capped = true;
    }
  }

  const result = creditReward({
    provider: net.id,
    sessionId: cb.sessionId,
    fallbackUserId: cb.networkUserId,
    txId: cb.txId,
    rewardUnits: units,
    currencyUsd: cb.currencyUsd,
    kind: payout.kind,
    // Earned tokens lapse after the operator's configured number of days, so the
    // daily allowance does not grow forever from one busy month.
    tokenTtlDays: getSettings().earnedTokenExpiryDays,
    screened: cb.screened,
    // The warning (a zero payout from a dashboard misconfiguration) outranks the
    // cosmetic notes: it is the one thing here an operator must act on, so it is
    // what the row — and the admin view — shows.
    detail: cb.warning || (capped ? "capped by daily limit" : cb.screened ? "screened out" : cb.detail),
  });

  if (!result.ok) {
    console.warn(`[rewards] ${net.id} reward ${cb.txId}: no session (${cb.sessionId ?? "none"})`);
    return c.text(callbackAck(net.id));
  }
  console.log(
    `[rewards] ${net.id} reward ${cb.txId} user ${result.userId}: ${
      result.duplicate ? "duplicate" : `${result.credited ? "credited" : "recorded"} ${result.rewardUnits}`
    }`
  );
  return c.text(callbackAck(net.id));
});

/**
 * What a network expects back to mean "received". TheoremReach wants the literal
 * "1"; CPX wants "1" too. Kept as a function so a network that later needs a
 * different token has one place to say so.
 */
function callbackAck(_provider: string): string {
  return "1";
}

export default rewards;
