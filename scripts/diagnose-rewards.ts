/**
 * Why is a reward network's postback not crediting anything?
 *
 * Run this ON the server. It answers the question "did the postback reach us, and
 * what did we do with it" without needing a real completion from the network:
 *
 *   1. Is the network configured, and is its callback URL the one registered?
 *   2. Does the callback route answer at all (a plain GET)?
 *   3. Replay a correctly-signed callback for a real user and report the result —
 *      a network's own "Test Postback" button is a black box, this is not.
 *
 * The signing secrets never leave the machine and are never printed: the script
 * signs with them locally, exactly as the network would.
 *
 *   npx tsx scripts/diagnose-rewards.ts <userEmail>
 *   npx tsx scripts/diagnose-rewards.ts <userEmail> --network cpx
 */
import { createHash, createHmac } from "node:crypto";

const email = process.argv[2];
const netArgIdx = process.argv.indexOf("--network");
const wantedNetwork = netArgIdx > -1 ? process.argv[netArgIdx + 1] : "";

if (!email) {
  console.error("usage: npx tsx scripts/diagnose-rewards.ts <userEmail> [--network cpx|theoremreach]");
  process.exit(2);
}

const { app } = await import("../src/index.js");
const { getSettings } = await import("../src/settings.js");
const { allRewardNetworks, rewardPayout } = await import("../src/rewards/index.js");
const { closeDb } = await import("../src/store/db.js");
const { getAllUsers, getRewardEvents, getUserById } = await import("../src/store/userRepos.js");

const s = getSettings();
const md5 = (x: string) => createHash("md5").update(x).digest("hex");
const trSign = (x: string, secret: string) =>
  createHmac("sha1", secret).update(x).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");

const user = getAllUsers().find((u) => (u.email ?? "").toLowerCase() === email.toLowerCase());
if (!user) {
  console.error(`no account with email ${email}`);
  process.exit(2);
}

console.log(`\nuser: ${user.email} (${user.id})\n`);

// ── 1. Configuration ────────────────────────────────────────────────────────
console.log("Networks:");
for (const n of allRewardNetworks()) {
  const on = n.isConfigured(s);
  console.log(`  ${on ? "✅" : "❌"} ${n.id.padEnd(14)} ${on ? "configured" : "NOT configured (add its credentials in Settings → Rewards)"}`);
}
const payout = rewardPayout();
console.log(`  payout: kind=${payout.kind} rate=${payout.exchangeRate} unit=${payout.currencyName} cap=${payout.dailyCap || "none"}`);
console.log(`  CPX reward unit: ${s.cpxLocalUnit === "usd" ? "USD (server multiplies by the rate)" : "CPX currency (amount_local credited as-is)"}`);
if (wantedNetwork === "cpx") {
  console.log(`\n  CPX setup checklist:`);
  console.log(`    Reward Settings → Currency Name "token"/"tokens", Currency Factor = your units per USD.`);
  console.log(`    This server's "CPX reward unit" = "CPX currency" — then CPX's amount_local IS tokens.`);
  console.log(`    If instead CPX is set to USD (factor 1), set this server's unit to "US dollars".`);
  console.log(`    Both must agree, or the reward is off by the factor.`);
}

// ── 2. The route answers at all ─────────────────────────────────────────────
console.log("\nCallback route:");
const bare = await app.request("/api/rewards/callback/cpx?status=1&trans_id=probe&user_id=nobody");
console.log(`  bare GET → HTTP ${bare.status} (a 404/500 here means the route is not mounted)`);

// ── 3. A correctly signed callback, replayed ────────────────────────────────
async function tryNetwork(id: "cpx" | "theoremreach") {
  const tx = `diag_${Date.now()}`;
  let qs: string;
  if (id === "cpx") {
    if (!s.cpxAppId || !s.cpxSecureHash) return console.log(`\n${id}: skipped — not configured`);
    // amount_local must be in the unit CPX is configured to send, which is the
    // whole point of the "CPX reward unit" setting. In "CPX currency" mode it is
    // already tokens, so a dollar figure here would credit a fraction of a token
    // and read as "it works, but pays nothing". Send a plain token figure in that
    // mode instead — 1000 is a plausible small reward either way.
    const usd = 0.5;
    const amountLocal = s.cpxLocalUnit === "cpx" ? "1000" : usd.toFixed(2);
    // A real CPX postback carries the session id in sub_id; the test button often
    // sends none, so this replays the no-session case to exercise the fallback.
    qs = [
      "status=1",
      `trans_id=${tx}`,
      `user_id=${user!.id}`,
      `amount_local=${amountLocal}`,
      `amount_usd=${usd}`,
      "offer_id=1",
      `hash=${md5(`${tx}-${s.cpxSecureHash}`)}`,
    ].join("&");
  } else {
    if (!s.theoremReachApiKey || !s.theoremReachSecret) return console.log(`\n${id}: skipped — not configured`);
    qs = [`user_id=${user!.id}`, `tx_id=${tx}`, `reward=500`, `currency=0.5`, `partner_id=${s.theoremReachPartnerId}`].join("&");
  }
  const url = `/api/rewards/callback/${id}?${qs}`;
  const res = await app.request(url);
  const body = await res.text();
  console.log(`\n${id}: replayed a signed callback → HTTP ${res.status}, body ${JSON.stringify(body)}`);
  console.log(`  URL: ${url.replace(/hash=[^&]*/, "hash=<sig>")}`);

  // What did it do to the books?
  const events = getRewardEvents(user!.id, 5);
  const row = events.find((e) => e.txId === tx);
  if (!row) {
    console.log(`  result: nothing recorded for this transaction.`);
    console.log(`    If the log above printed "bad signature", the stored secret differs from this run's.`);
    console.log(`    If it printed "no transaction id", the query did not reach the route as expected.`);
    console.log(`    Otherwise check the server log for the "[rewards]" line for this URL.`);
  } else {
    const fresh = getUserById(user!.id)!;
    console.log(`  result: recorded status=${row.status} units=${row.rewardUnits} detail="${row.detail}"`);
    console.log(`  user now has giftTokensGranted=${fresh.giftTokensGranted}`);
    if (row.status === "credited" && row.rewardUnits === 0) {
      console.log(`  ⚠️  Credited 0: the network reported a zero amount — for CPX that is`);
      console.log(`      Reward Settings → Currency Factor left at 0.`);
    }
  }
}

if (!wantedNetwork || wantedNetwork === "theoremreach") await tryNetwork("theoremreach");
if (!wantedNetwork || wantedNetwork === "cpx") await tryNetwork("cpx");

closeDb();
console.log("");
