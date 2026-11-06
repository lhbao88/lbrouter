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
settings.updateSetting("rewardProvider", "theoremreach");
settings.updateSetting("theoremReachApiKey", API_KEY);
settings.updateSetting("theoremReachSecret", SECRET);
settings.updateSetting("theoremReachPartnerId", PARTNER);
settings.updateSetting("rewardKind", "tokens");
settings.updateSetting("rewardExchangeRate", 1000);
settings.updateSetting("rewardCurrencyName", "token");

r = await rewardReq("/config", {}, TOKEN);
const cfg = await r.json();
check("rewards on once keys set", cfg.enabled === true && cfg.kind === "tokens" && cfg.currencyName === "token");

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
check("admin sees rewards enabled with a callback url", admin.enabled && /\/api\/rewards\/callback\/theoremreach$/.test(admin.callbackUrl));
check("admin sees reward history", Array.isArray(admin.events) && admin.events.length > 0);

// ── done ────────────────────────────────────────────────────────────────────
closeDb();
rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);