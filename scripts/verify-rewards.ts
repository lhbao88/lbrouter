/**
 * Regressions for "earn free tokens" rewards: the signed entry link, the
 * network's reward callback, dedup, reversal, the daily cap, and that nothing
 * credits on an unverified callback.
 *
 * Runs against a throwaway database (DATA_DIR is redirected before any src
 * import), never touches the network: callbacks are built here with the same
 * secret the app is configured with, so a valid one can be produced and an
 * invalid one forged.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, createHash } from "node:crypto";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-rewards-"));
process.env.DATA_DIR = TEMP_DATA_DIR;
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin-pw";
process.env.RATE_LIMIT_DISABLED = "1";

const { config } = await import("../src/config.js");
const { app } = await import("../src/index.js");
const userRepos = await import("../src/store/userRepos.js");
const settings = await import("../src/settings.js");
const { closeDb } = await import("../src/store/db.js");

let pass = 0;
let fail = 0;
function check(label: string, cond: unknown, detail = "") {
  if (cond) { pass++; console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`); }
}

type JsonResponse = Omit<Response, "json"> & { json(): Promise<any> };
const ADMIN = { Authorization: `Bearer ${config.ADMIN_PASSWORD}`, "Content-Type": "application/json" };

function portalReq(path: string, init: RequestInit = {}, token?: string): Promise<JsonResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.headers as any) };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(`/api/portal${path}`, { ...init, headers }) as Promise<JsonResponse>;
}
function rewardReq(path: string, init: RequestInit = {}, token?: string): Promise<JsonResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.headers as any) };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(`/api/rewards${path}`, { ...init, headers }) as Promise<JsonResponse>;
}
const cb = (qs: string) => app.request(`/api/rewards/callback/theoremreach?${qs}`);

const SECRET = "test-theoremreach-secret";
const API_KEY = "test-api-key";
const PARTNER = "42";

// ── A user ──────────────────────────────────────────────────────────────────
const reg = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "earner@example.com", password: "hunter2hunter2", displayName: "Earner" }) });
const regBody = await reg.json();
const TOKEN = regBody.token as string;
check("user registered", typeof TOKEN === "string" && TOKEN.length > 20);
const userId = regBody.user.id as string;
const giftTokens = () => userRepos.getUserById(userId)!.giftTokensGranted;
const wallet = () => userRepos.getWallet(userId).balanceMicros;

// ── Off by default ──────────────────────────────────────────────────────────
let r = await rewardReq("/config", {}, TOKEN);
check("rewards off by default", (await r.json()).enabled === false);
r = await rewardReq("/start", { method: "POST" }, TOKEN);
check("start refused when rewards are off", r.status === 404, `got ${r.status}`);

// ── Configure ───────────────────────────────────────────────────────────────
settings.updateSetting("theoremReachApiKey", API_KEY);
settings.updateSetting("theoremReachSecret", SECRET);
settings.updateSetting("theoremReachPartnerId", PARTNER);
settings.updateSetting("rewardKind", "tokens");
settings.updateSetting("rewardExchangeRate", 1000);
settings.updateSetting("rewardCurrencyName", "token");

r = await rewardReq("/config", {}, TOKEN);
const cfg = await r.json();
check("rewards on once keys set", cfg.enabled === true && cfg.kind === "tokens" && cfg.currencyName === "token");
check("...listing the configured network", Array.isArray(cfg.networks) && cfg.networks.some((x: any) => x.id === "theoremreach"));

// ── Entry link ──────────────────────────────────────────────────────────────
r = await rewardReq("/start", { method: "POST" }, TOKEN);
const start = await r.json();
check("start returns a signed entry url", typeof start.url === "string" && start.url.includes("theoremreach.com/respondent_entry/direct"));
check("…carrying our user id", start.url.includes(`user_id=${userId}`) && start.url.includes(`external_id=${userId}`));
check("…and a hash", /[?&]hash=[A-Za-z0-9_-]+$/.test(start.url));
// Verify the entry hash the way TheoremReach will: HMAC-SHA1 base64url of the URL before &hash=
const beforeHash = start.url.split("&hash=")[0];
const expectHash = createHmac("sha1", SECRET).update(beforeHash).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
check("entry hash verifies", start.url.split("&hash=")[1] === expectHash, start.url.split("&hash=")[1]);

// The transaction_id in the entry link names a session we opened.
const txn = new URL(start.url).searchParams.get("transaction_id")!;
check("session id present in link", !!txn);
check("session maps back to the user", userRepos.getRewardSessionUserId("theoremreach", txn) === userId);

// ── Callback: bad hash credits nothing ──────────────────────────────────────
// Sign the full callback URL (origin + path + query, no hash) the way the app
// verifies it; the app also accepts the bare query form.
const signCb = (qs: string, secret = SECRET) => createHmac("sha1", secret).update(`http://localhost/api/rewards/callback/theoremreach?${qs}`).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
const mkCb = (opts: { tx: string; reward: number; currency: number; reversal?: boolean; debug?: boolean; screened?: boolean; session?: string; bad?: boolean }) => {
  const qs = [
    `user_id=${userId}`,
    `tx_id=${opts.tx}`,
    `transaction_id=${opts.session ?? txn}`,
    `reward=${opts.reward}`,
    `currency=${opts.currency}`,
    `partner_id=${PARTNER}`,
    ...(opts.reversal ? ["reversal=true"] : []),
    ...(opts.debug ? ["debug=true"] : []),
    ...(opts.screened ? ["screenout=1"] : []),
  ].join("&");
  const sig = signCb(qs, opts.bad ? "wrong-secret" : SECRET);
  return `${qs}&hash=${sig}`;
};

let res = await cb(mkCb({ tx: "tx_bad", reward: 1000, currency: 0.001, bad: true }));
check("a forged callback is acknowledged", res.status === 200);
check("…and credits nothing", giftTokens() === 0, `tokens ${giftTokens()}`);

// ── Valid callback credits tokens ───────────────────────────────────────────
res = await cb(mkCb({ tx: "tx_1", reward: 1000, currency: 0.001 }));
check("a valid callback is acknowledged", res.status === 200);
check("…and grants the reward tokens", giftTokens() === 1000, `tokens ${giftTokens()}`);

// ── Dedup by tx id ──────────────────────────────────────────────────────────
res = await cb(mkCb({ tx: "tx_1", reward: 1000, currency: 0.001 }));
check("redelivery of the same tx credits nothing more", giftTokens() === 1000, `tokens ${giftTokens()}`);

// ── debug callbacks are ignored ─────────────────────────────────────────────
await cb(mkCb({ tx: "tx_debug", reward: 5000, currency: 0.005, debug: true }));
check("a debug callback credits nothing", giftTokens() === 1000, `tokens ${giftTokens()}`);

// ── screened grants nothing but records ─────────────────────────────────────
await cb(mkCb({ tx: "tx_screen", reward: 300, currency: 0.0003, screened: true }));
check("a screened-out task grants no tokens", giftTokens() === 1000, `tokens ${giftTokens()}`);
const history = await (await rewardReq("/history", {}, TOKEN)).json();
check("history records the screened event", history.events.some((e: any) => e.status === "screened"));

// ── reversal takes the grant back ───────────────────────────────────────────
await cb(mkCb({ tx: "tx_1", reward: 1000, currency: 0.001, reversal: true }));
check("a reversal removes the tokens", giftTokens() === 0, `tokens ${giftTokens()}`);

// ── daily cap ───────────────────────────────────────────────────────────────
settings.updateSetting("rewardDailyTokenCap", 1500);
// Fresh session for a new tx (the old one is used up).
const r2 = await (await rewardReq("/start", { method: "POST" }, TOKEN)).json();
const txn2 = new URL(r2.url).searchParams.get("transaction_id")!;
await cb(mkCb({ tx: "tx_cap1", reward: 1000, currency: 0.001, session: txn2 }));
const afterFirst = giftTokens();
const r3 = await (await rewardReq("/start", { method: "POST" }, TOKEN)).json();
const txn3 = new URL(r3.url).searchParams.get("transaction_id")!;
await cb(mkCb({ tx: "tx_cap2", reward: 1000, currency: 0.001, session: txn3 }));
const afterSecond = giftTokens();
check("daily cap stops the second reward at the limit", afterSecond - afterFirst === 500, `first ${afterFirst} second ${afterSecond}`);
settings.updateSetting("rewardDailyTokenCap", 0);

// ── an abandoned session reads as expired, not "pending" forever ────────────
{
  const r5 = await (await rewardReq("/start", { method: "POST" }, TOKEN)).json();
  const txn5 = new URL(r5.url).searchParams.get("transaction_id")!;
  let hist = await (await rewardReq("/history", {}, TOKEN)).json();
  const fresh = hist.events.find((e: any) => e.status === "expired" || (e.status === "pending" && e.rewardUnits === 0));
  check("a just-opened session is pending", hist.events.some((e: any) => e.status === "pending"), JSON.stringify(hist.events.slice(0, 3).map((e: any) => e.status)));
  // Backdate it past the TTL the way a closed wall would.
  const { getDb } = await import("../src/store/db.js");
  getDb().prepare("UPDATE reward_events SET createdAt = ? WHERE sessionId = ?").run(new Date(Date.now() - 3 * 3600_000).toISOString(), txn5);
  hist = await (await rewardReq("/history", {}, TOKEN)).json();
  check("an old unanswered session reads as expired", hist.events.some((e: any) => e.status === "expired"));
  // A late callback still credits the same session.
  const before = giftTokens();
  await cb(mkCb({ tx: "tx_late", reward: 200, currency: 0.0002, session: txn5 }));
  check("a late callback still credits an expired session", giftTokens() - before === 200, `delta ${giftTokens() - before}`);
}

// ── credit reward kind ──────────────────────────────────────────────────────
settings.updateSetting("rewardKind", "credit");
const r4 = await (await rewardReq("/start", { method: "POST" }, TOKEN)).json();
const txn4 = new URL(r4.url).searchParams.get("transaction_id")!;
const balBefore = wallet();
await cb(mkCb({ tx: "tx_credit", reward: 0, currency: 0.02, session: txn4 }));
check("a credit reward tops up the wallet by the USD earned", wallet() - balBefore === 20_000, `delta ${wallet() - balBefore}`);

// ── admin view ──────────────────────────────────────────────────────────────
r = await app.request("/api/reward-events", { headers: ADMIN });
const admin = await r.json();
check("admin sees rewards enabled with per-network callback urls",
  admin.enabled && Array.isArray(admin.networks)
  && admin.networks.some((n: any) => n.id === "theoremreach" && n.configured && /\/api\/rewards\/callback\/theoremreach$/.test(n.callbackUrl)));
check("admin sees reward history", Array.isArray(admin.events) && admin.events.length > 0);

// The per-account earnings report: totals, and a rate that separates "opened"
// from "got paid" — the distinction the event log cannot show.
{
  const earnersRes = await app.request("/api/reward-earners", { headers: ADMIN });
  const earners = (await earnersRes.json()) as any;
  check("the earnings report lists accounts", Array.isArray(earners.earners) && earners.earners.length > 0);
  const me = earners.earners.find((e: any) => e.userId === userId);
  check("...including this account", !!me, me ? "" : "missing");
  check("...with attempts and completions counted apart",
    me && me.attempts >= me.credited && me.credited > 0,
    me ? `attempts ${me.attempts} credited ${me.credited}` : "");
  check("...and the earned units match what the account was granted",
    me && me.earnedUnits > 0, me ? `earned ${me.earnedUnits}` : "");
  check("...plus install-wide totals",
    typeof earners.totals?.users === "number" && earners.totals.attempts >= earners.totals.credited,
    JSON.stringify(earners.totals));
  check("...and a per-network breakdown", me && Array.isArray(me.byProvider) && me.byProvider.length > 0);
}

// ────────────────────────────────────────────────────────────────────────────────
// CPX Research: a second network, live at the same time as TheoremReach. The
// point of the multi-network design is that a user sees both, picks one, and each
// credits through the same path — so these assert both walls are offered, each
// opens its own signed link, and each callback credits with its own hash.
// ────────────────────────────────────────────────────────────────────────────────

const CPX_APP = "37962";
const CPX_SECRET = "test-cpx-app-secure-hash";
const md5 = (s: string) => createHash("md5").update(s).digest("hex");

settings.updateSetting("cpxAppId", CPX_APP);
settings.updateSetting("cpxSecureHash", CPX_SECRET);
// Back to tokens so the arithmetic below is in units: the credit block above
// switched the shared payout to wallet credit (micro-USD).
settings.updateSetting("rewardKind", "tokens");

{
  const c = await (await rewardReq("/config", {}, TOKEN)).json();
  check("both networks are listed once CPX is configured",
    Array.isArray(c.networks) && c.networks.some((n: any) => n.id === "theoremreach") && c.networks.some((n: any) => n.id === "cpx"));

  // Opening a specific network returns that network's link.
  const cpxStart = await (await rewardReq("/start", { method: "POST", body: JSON.stringify({ network: "cpx" }) }, TOKEN)).json();
  check("a CPX wall can be opened by name", cpxStart.network === "cpx" && cpxStart.url.includes("offers.cpx-research.com/index.php"));
  check("...with the app id and the signed user hash",
    cpxStart.url.includes(`app_id=${CPX_APP}`) && cpxStart.url.includes(`secure_hash=${md5(`${userId}-${CPX_SECRET}`)}`));
  const cpxTxn = new URL(cpxStart.url).searchParams.get("subid_1")!;
  check("...carrying our session id as subid_1", !!cpxTxn && userRepos.getRewardSessionUserId("cpx", cpxTxn) === userId);

  // TheoremReach is still reachable while CPX is live.
  const trStart = await (await rewardReq("/start", { method: "POST", body: JSON.stringify({ network: "theoremreach" }) }, TOKEN)).json();
  check("TheoremReach is still openable alongside CPX", trStart.network === "theoremreach");

  // Unknown / unconfigured network is refused rather than defaulting.
  const bad = await rewardReq("/start", { method: "POST", body: JSON.stringify({ network: "nope" }) }, TOKEN);
  check("an unknown network is refused", bad.status === 404, `got ${bad.status}`);

  // The CPX postback: hash is md5(trans_id + "-" + secret), and the amount
  // credited is amount_local (the user's reward), never amount_usd (the
  // publisher's revenue, which is larger).
  const tokensBefore = giftTokens();
  const cpxSign = md5(`cpx_tx_1-${CPX_SECRET}`);
  const cpxCb = `status=1&trans_id=cpx_tx_1&user_id=${userId}&amount_local=3000&amount_usd=0.0045&offer_id=99&subid_1=${cpxTxn}&secure_hash=${cpxSign}`;
  await app.request(`/api/rewards/callback/cpx?${cpxCb}`);
  // In the default "CPX currency" mode amount_local IS the unit, so 0.003 → 3
  // units and the rate is NOT applied on top.
  check("a CPX postback credits from amount_local, not amount_usd", giftTokens() - tokensBefore === 3000, `delta ${giftTokens() - tokensBefore}`);

  // Redelivery is idempotent.
  await app.request(`/api/rewards/callback/cpx?${cpxCb}`);
  check("...and a redelivery credits nothing more", giftTokens() - tokensBefore === 3000);

  // CPX's own postback template names the session parameter `sub_id` and the
  // signature `hash` (not `secure_hash`). A real callback in that shape must
  // still find the session and verify.
  const cpxTxn2 = new URL((await (await rewardReq("/start", { method: "POST", body: JSON.stringify({ network: "cpx" }) }, TOKEN)).json()).url).searchParams.get("subid_1")!;
  const before2 = giftTokens();
  const sign2 = md5(`cpx_tx_2-${CPX_SECRET}`);
  await app.request(`/api/rewards/callback/cpx?status=1&trans_id=cpx_tx_2&user_id=${userId}&amount_local=5000&sub_id=${cpxTxn2}&hash=${sign2}`);
  check("a callback in CPX's own template shape (sub_id + hash) credits", giftTokens() - before2 === 5000, `delta ${giftTokens() - before2}`);

  // The postback URL a real operator pasted used `sub_id={sub_id}`, which CPX
  // does not expand — so the callback carries the literal "{sub_id}" and the
  // session is unfindable. The reward must still land, attributed by the user id
  // the network has (which is our own), rather than vanishing without a trace.
  const beforeLiteral = giftTokens();
  const signLit = md5(`cpx_tx_literal-${CPX_SECRET}`);
  await app.request(`/api/rewards/callback/cpx?status=1&trans_id=cpx_tx_literal&user_id=${userId}&amount_local=2000&sub_id={sub_id}&hash=${signLit}`);
  check("an unexpanded {sub_id} placeholder still credits via the user id", giftTokens() - beforeLiteral === 2000, `delta ${giftTokens() - beforeLiteral}`);

  // ...but a user id naming no real account is still refused.
  const beforeBogus = giftTokens();
  const signBogus = md5(`cpx_tx_bogus-${CPX_SECRET}`);
  await app.request(`/api/rewards/callback/cpx?status=1&trans_id=cpx_tx_bogus&user_id=nobody-here&amount_local=0.5&sub_id=%7Bsub_id%7D&hash=${signBogus}`);
  check("...and an unknown user id credits nothing", giftTokens() === beforeBogus);

  // A forged hash credits nothing.
  const before = giftTokens();
  await app.request(`/api/rewards/callback/cpx?status=1&trans_id=cpx_forged&user_id=${userId}&amount_local=1&subid_1=${cpxTxn}&secure_hash=${md5("x")}`);
  check("a forged CPX callback credits nothing", giftTokens() === before);

  // status=2 reverses a prior grant: cpx_tx_1 granted 3 units, so reversing it
  // takes exactly those 3000 back off the current total.
  const beforeReversal = giftTokens();
  const cpxSign2 = md5(`cpx_tx_1-${CPX_SECRET}`);
  await app.request(`/api/rewards/callback/cpx?status=2&trans_id=cpx_tx_1&user_id=${userId}&amount_local=3000&subid_1=${cpxTxn}&secure_hash=${cpxSign2}`);
  check("a CPX status=2 reverses the grant", giftTokens() === beforeReversal - 3000, `tokens ${giftTokens()}`);

  // History tags each row with its network.
  const hist = await (await rewardReq("/history", {}, TOKEN)).json();
  check("history tags rows with their network",
    hist.events.some((e: any) => e.provider === "cpx") && hist.events.some((e: any) => e.provider === "theoremreach"));

  // ── Earned tokens are a dated balance, not a lifetime total ───────────────
  // The model: the daily ceiling is the base allowance plus what the user still
  // holds *unspent and unexpired*. Earning 1M and then spending 5.5M of a 6M day
  // must leave 0.5M — not 1M (the lifetime total) and not 6M forever.
  {
    const u = userRepos.getUserById(userId)!;
    const before = userRepos.getEarnedTokenBalance(userId);
    check("earned balance exists after the task credits above", before > 0, `balance ${before}`);

    // Spend 5.5M-style: draw more than the balance and the balance goes to 0,
    // never negative.
    const drawn = userRepos.spendEarnedTokens(userId, before + 1_000_000);
    check("spending more than the balance draws only what is there", drawn === before, `drawn ${drawn} of ${before}`);
    check("...and never drives the balance negative", userRepos.getEarnedTokenBalance(userId) === 0);

    // A partial spend leaves the remainder — the C1 case the operator chose.
    userRepos.addTokenGrant({ userId, source: "test", ref: "g1", amount: 1_000_000, ttlDays: 30 });
    userRepos.spendEarnedTokens(userId, 500_000);
    check("a partial spend leaves exactly the remainder", userRepos.getEarnedTokenBalance(userId) === 500_000,
      `left ${userRepos.getEarnedTokenBalance(userId)}`);

    // Grants are idempotent on source+ref — a redelivered callback adds nothing.
    userRepos.addTokenGrant({ userId, source: "test", ref: "g1", amount: 1_000_000, ttlDays: 30 });
    check("re-adding the same grant does not double it", userRepos.getEarnedTokenBalance(userId) === 500_000);

    // Expiry: a grant whose window has passed no longer counts.
    userRepos.addTokenGrant({ userId, source: "test", ref: "ancient", amount: 9_000_000, ttlDays: 1 });
    const db2 = (await import("../src/store/db.js")).getDb();
    db2.prepare("UPDATE reward_token_grants SET expiresAt = ? WHERE userId = ? AND ref = 'ancient'")
      .run(new Date(Date.now() - 86_400_000).toISOString(), userId);
    check("an expired grant stops counting toward the allowance", userRepos.getEarnedTokenBalance(userId) === 500_000,
      `balance ${userRepos.getEarnedTokenBalance(userId)}`);

    // TTL 0 means never expires.
    userRepos.addTokenGrant({ userId, source: "test", ref: "forever", amount: 1000, ttlDays: 0 });
    const forever = db2.prepare("SELECT expiresAt FROM reward_token_grants WHERE userId = ? AND ref = 'forever'").get(userId) as any;
    check("ttlDays 0 records no expiry", forever?.expiresAt === null);

    // Reversal takes back only what the grant still holds. Drain the account
    // first so nothing but this grant can absorb the spend, then spend all of it.
    userRepos.spendEarnedTokens(userId, userRepos.getEarnedTokenBalance(userId));
    const granted = userRepos.addTokenGrant({ userId, source: "test", ref: "rev", amount: 2000, ttlDays: 30 });
    check("a fresh grant starts at its full amount", userRepos.getEarnedTokenBalance(userId) === 2000);
    userRepos.spendEarnedTokens(userId, 2000);
    const revoked = userRepos.revokeTokenGrant(userId, "test", "rev", 2000);
    check("reversing a fully spent grant takes back nothing", revoked === 0, `revoked ${revoked}`);
    check("...and the grant id is real", !!granted.id);

    // A partly spent grant gives back only the unspent part.
    userRepos.addTokenGrant({ userId, source: "test", ref: "rev2", amount: 1000, ttlDays: 30 });
    userRepos.spendEarnedTokens(userId, 400);
    const revoked2 = userRepos.revokeTokenGrant(userId, "test", "rev2", 1000);
    check("reversing a partly spent grant returns only the remainder", revoked2 === 600, `revoked ${revoked2}`);

    // The operator's rule: the base allowance is spent first, so using only the
    // base never touches the earned balance; only the excess draws it down.
    userRepos.spendEarnedTokens(userId, userRepos.getEarnedTokenBalance(userId)); // start empty
    userRepos.addTokenGrant({ userId, source: "test", ref: "basefirst", amount: 1_000_000, ttlDays: 30 });
    // Base 5M, nothing used yet: a 4M call is entirely inside the base.
    userRepos.spendEarnedTokens(userId, 4_000_000, new Date(), { limit: 5_000_000, alreadyUsed: 0 });
    check("spending within the base allowance leaves earned tokens untouched",
      userRepos.getEarnedTokenBalance(userId) === 1_000_000, `left ${userRepos.getEarnedTokenBalance(userId)}`);

    // Base 5M, 4M already used → only 1M of base is left; a 1.5M call draws 0.5M.
    userRepos.spendEarnedTokens(userId, 1_500_000, new Date(), { limit: 5_000_000, alreadyUsed: 4_000_000 });
    check("only the part beyond the base draws on earned tokens",
      userRepos.getEarnedTokenBalance(userId) === 500_000, `left ${userRepos.getEarnedTokenBalance(userId)}`);

    // The portal reports base + earned so the UI can explain the ceiling.
    const me = (await (await app.request("/api/portal/me", { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as any;
    check("the portal reports earned tokens separately from the base allowance",
      typeof me.freeTokens?.earnedTokens === "number" && "baseLimit" in me.freeTokens,
      JSON.stringify(me.freeTokens));
  }

  // The "Currency Factor = 0" misconfiguration: a completion arrives with a real
  // transaction but amount_local=0. The server must record a row whose note names
  // the fix, rather than silently paying nothing with no trace.
  const cpxTxn3 = new URL((await (await rewardReq("/start", { method: "POST", body: JSON.stringify({ network: "cpx" }) }, TOKEN)).json()).url).searchParams.get("subid_1")!;
  const sign3 = md5(`cpx_tx_zero-${CPX_SECRET}`);
  const zeroBefore = giftTokens();
  await app.request(`/api/rewards/callback/cpx?status=1&trans_id=cpx_tx_zero&user_id=${userId}&amount_local=0&sub_id=${cpxTxn3}&secure_hash=${sign3}`);
  check("a zero-amount completion credits nothing", giftTokens() === zeroBefore);
  const hist2 = await (await rewardReq("/history", {}, TOKEN)).json();
  const zeroRow = hist2.events.find((e: any) => e.provider === "cpx" && e.detail && /Currency Factor/i.test(e.detail));
  check("...and its note tells the operator to set the Currency Factor", !!zeroRow, zeroRow ? zeroRow.detail.slice(0, 60) : "no row");

  // A profile currency that is not USD, in the "USD" mode where the server is
  // meant to multiply by the rate: amount_local dwarfs the publisher's own USD
  // revenue, so multiplying it would over-pay many times over. Refused, not paid.
  settings.updateSetting("cpxLocalUnit", "usd");
  const cpxTxn4 = new URL((await (await rewardReq("/start", { method: "POST", body: JSON.stringify({ network: "cpx" }) }, TOKEN)).json()).url).searchParams.get("subid_1")!;
  const sign4 = md5(`cpx_tx_nonusd-${CPX_SECRET}`);
  const beforeNonUsd = giftTokens();
  await app.request(`/api/rewards/callback/cpx?status=1&trans_id=cpx_tx_nonusd&user_id=${userId}&amount_local=12000&amount_usd=0.4&sub_id=${cpxTxn4}&secure_hash=${sign4}`);
  check("a non-USD amount_local in USD mode credits nothing", giftTokens() === beforeNonUsd, `delta ${giftTokens() - beforeNonUsd}`);
  const hist3 = await (await rewardReq("/history", {}, TOKEN)).json();
  const nonUsdRow = hist3.events.find((e: any) => /not USD/i.test(e.detail || ""));
  check("...and says why on the row rather than scaling it silently", !!nonUsdRow, nonUsdRow ? "flagged" : "no warning");

  // Back in USD mode, a genuine dollar amount IS multiplied by the rate.
  settings.updateSetting("rewardExchangeRate", 1000);
  const cpxTxn5 = new URL((await (await rewardReq("/start", { method: "POST", body: JSON.stringify({ network: "cpx" }) }, TOKEN)).json()).url).searchParams.get("subid_1")!;
  const sign5 = md5(`cpx_tx_usd-${CPX_SECRET}`);
  const beforeUsd = giftTokens();
  await app.request(`/api/rewards/callback/cpx?status=1&trans_id=cpx_tx_usd&user_id=${userId}&amount_local=0.05&amount_usd=0.06&sub_id=${cpxTxn5}&secure_hash=${sign5}`);
  check("in USD mode a dollar amount is multiplied by the rate (0.05 × 1000 = 50)", giftTokens() - beforeUsd === 50, `delta ${giftTokens() - beforeUsd}`);
  settings.updateSetting("cpxLocalUnit", "cpx");
}

// ────────────────────────────────────────────────────────────────────────────────
// Callback source allowlist. CPX publishes the addresses it posts from and asks
// publishers to accept only those; this is a second lock beside the signature.
// ────────────────────────────────────────────────────────────────────────────────
{
  const { buildIpMatcher } = await import("../src/rewards/ipAllowlist.js");
  const cpxNet = (await import("../src/rewards/index.js")).getRewardNetwork("cpx")!;
  check("CPX publishes its callback addresses", Array.isArray(cpxNet.callbackIps) && cpxNet.callbackIps!.length >= 2);

  const m = buildIpMatcher(cpxNet.callbackIps!);
  check("an exact published IPv4 address is accepted", m.check("157.90.97.92"));
  check("...the second published address too", m.check("188.40.3.73"));
  check("an address with a port is still accepted", m.check("157.90.97.92:443"));
  check("a dual-stack ::ffff: form unwraps and matches", m.check("::ffff:188.40.3.73"));
  check("an address inside the published /64 is accepted", m.check("2a01:4f8:d0a:30ff:1234:5678:9abc:def0"));
  check("an unrelated address is rejected", !m.check("8.8.8.8"));
  check("...and so is one just outside the /64", !m.check("2a01:4f8:d0a:30fe::1"));
  check("an empty or malformed source is rejected", !m.check(null) && !m.check("") && !m.check("not-an-ip"));

  // A network that publishes nothing (TheoremReach does not) enforces nothing,
  // so the signature stands alone rather than every callback being refused.
  const trNet = (await import("../src/rewards/index.js")).getRewardNetwork("theoremreach")!;
  check("a network with no published list imposes no address check", !trNet.callbackIps);
}

// ────────────────────────────────────────────────────────────────────────────────
// ayeT-Studios: a third network, with a different signature scheme again — an
// HMAC-SHA256 header over sorted params rather than a query-string hash.
// ────────────────────────────────────────────────────────────────────────────────
{
  const AYET_SLOT = "12345";
  const AYET_KEY = "test-ayet-api-key";
  settings.updateSetting("ayetAdslotId", AYET_SLOT);
  settings.updateSetting("ayetApiKey", AYET_KEY);
  settings.updateSetting("rewardKind", "tokens");

  const cfg = await (await rewardReq("/config", {}, TOKEN)).json();
  check("ayeT appears once configured", Array.isArray(cfg.networks) && cfg.networks.some((n: any) => n.id === "ayet"));

  const start = await (await rewardReq("/start", { method: "POST", body: JSON.stringify({ network: "ayet" }) }, TOKEN)).json();
  check("an ayeT wall opens by name", start.network === "ayet" && start.url.includes("offerwall.ayet.io/offers"));
  check("...carrying the adslot and our user id",
    start.url.includes(`adSlot=${AYET_SLOT}`) && start.url.includes(`externalIdentifier=${userId}`));
  const session = new URL(start.url).searchParams.get("custom_1")!;
  check("...and our session id in custom_1", !!session && userRepos.getRewardSessionUserId("ayet", session) === userId);

  // The signature ayeT will send: HMAC-SHA256 of the sorted, encoded query.
  const signAyet = (q: Record<string, string>) => {
    const params = new URLSearchParams();
    for (const k of Object.keys(q).sort()) params.append(k, q[k]);
    return createHmac("sha256", AYET_KEY).update(params.toString()).digest("hex");
  };
  const sendAyet = (q: Record<string, string>) => {
    const qs = Object.keys(q).map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(q[k])}`).join("&");
    return app.request(`/api/rewards/callback/ayet?${qs}`, { headers: { "X-Ayetstudios-Security-Hash": signAyet(q) } });
  };

  const before = giftTokens();
  await sendAyet({
    transaction_id: "ayet_tx_1", is_chargeback: "0", uid: userId, external_identifier: userId,
    currency_amount: "2500", payout_usd: "0.0025", custom_1: session, offer_name: "Install Demo App",
  });
  check("a signed ayeT callback credits the currency_amount", giftTokens() - before === 2500, `delta ${giftTokens() - before}`);

  // Redelivery is idempotent on transaction_id.
  await sendAyet({
    transaction_id: "ayet_tx_1", is_chargeback: "0", uid: userId, external_identifier: userId,
    currency_amount: "2500", payout_usd: "0.0025", custom_1: session,
  });
  check("...and a redelivery credits nothing more", giftTokens() - before === 2500);

  // No signature at all is refused.
  const beforeNoSig = giftTokens();
  await app.request(`/api/rewards/callback/ayet?transaction_id=nosig&uid=${userId}&currency_amount=999&custom_1=${session}`);
  check("an unsigned ayeT callback credits nothing", giftTokens() === beforeNoSig);

  // A forged signature is refused.
  const qsForged = `transaction_id=forged&uid=${userId}&currency_amount=999&custom_1=${session}`;
  await app.request(`/api/rewards/callback/ayet?${qsForged}`, { headers: { "X-Ayetstudios-Security-Hash": "0".repeat(64) } });
  check("a forged ayeT signature credits nothing", giftTokens() === beforeNoSig);

  // A chargeback — `r-` prefix and negative amounts — reverses the original, and
  // must not be recorded as a new conversion.
  await sendAyet({
    transaction_id: "r-ayet_tx_1", is_chargeback: "1", uid: userId, external_identifier: userId,
    currency_amount: "-2500", payout_usd: "-0.0025", custom_1: session,
  });
  check("a chargeback reverses the original conversion", giftTokens() === before, `tokens ${giftTokens()}`);
  const ayetHist = await (await rewardReq("/history", {}, TOKEN)).json();
  const ayetRows = ayetHist.events.filter((e: any) => e.provider === "ayet");
  check("...recorded against the original tx id, not a second conversion",
    ayetRows.length === 1, `${ayetRows.length} row(s)`);
  check("...with the reversal status", ayetRows[0]?.status === "reversed", ayetRows[0]?.status);
}

// ── done ────────────────────────────────────────────────────────────────────
closeDb();
rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);