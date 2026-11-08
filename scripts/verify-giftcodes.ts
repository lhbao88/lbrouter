/**
 * Regressions for gift codes: minting (credit or free tokens), redeeming through
 * the portal, and every refusal path (unknown, disabled, expired, exhausted,
 * already-redeemed). Runs against a throwaway database, so the wallet and the
 * per-user grant assertions are deterministic and the developer's real data is
 * untouched. Mirrors the style of verify-portal.ts.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-gift-"));
process.env.DATA_DIR = TEMP_DATA_DIR;
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin-pw";
process.env.RATE_LIMIT_DISABLED = "1";

const { config } = await import("../src/config.js");
const { app } = await import("../src/index.js");
const userRepos = await import("../src/store/userRepos.js");

let pass = 0;
let fail = 0;
function check(label: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

type JsonResponse = Omit<Response, "json"> & { json(): Promise<any> };
const ADMIN = { Authorization: `Bearer ${config.ADMIN_PASSWORD}`, "Content-Type": "application/json" };

function portalReq(path: string, init: RequestInit = {}, token?: string): Promise<JsonResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.headers as any) };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(`/api/portal${path}`, { ...init, headers }) as Promise<JsonResponse>;
}
function adminReq(path: string, init: RequestInit = {}): Promise<JsonResponse> {
  return app.request(`/api${path}`, { ...init, headers: { ...ADMIN, ...(init.headers as any) } }) as Promise<JsonResponse>;
}

userRepos.installBilling();

async function register(email: string): Promise<{ token: string; id: string }> {
  const res = await portalReq("/register", {
    method: "POST",
    body: JSON.stringify({ email, password: "hunter2hunter2" }),
  });
  const body = await res.json();
  return { token: body.token, id: body.user.id };
}

// Two accounts, so "redeemed once per user" and multi-redemption caps can be tested.
const alice = await register("alice@example.com");
const bob = await register("bob@example.com");

// ────────────────────────────────────────────────────────────────────────────────
// 1. Admin: mint codes
// ────────────────────────────────────────────────────────────────────────────────

const creditRes = await adminReq("/gift-codes", {
  method: "POST",
  body: JSON.stringify({ kind: "credit", creditUsd: 5, note: "test credit", maxRedemptions: 1 }),
});
check("admin can mint a credit code", creditRes.status === 201, `got ${creditRes.status}`);
const creditCode = await creditRes.json();
check("a credit code shows its value in USD", creditCode.creditUsd === 5 && creditCode.tokens === 0, JSON.stringify(creditCode));
check("a code is grouped XXXX-XXXX-XXXX", /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(creditCode.code), creditCode.code);

const tokenRes = await adminReq("/gift-codes", {
  method: "POST",
  body: JSON.stringify({ kind: "tokens", tokens: 500000, note: "test tokens" }),
});
check("admin can mint a tokens code", tokenRes.status === 201, `got ${tokenRes.status}`);
const tokenCode = await tokenRes.json();
check("a tokens code shows its token value", tokenCode.tokens === 500000 && tokenCode.creditUsd === 0, JSON.stringify(tokenCode));

// Validation
check(
  "a credit code with no amount is refused",
  (await adminReq("/gift-codes", { method: "POST", body: JSON.stringify({ kind: "credit", creditUsd: 0 }) })).status === 400
);
check(
  "a tokens code with a non-integer count is refused",
  (await adminReq("/gift-codes", { method: "POST", body: JSON.stringify({ kind: "tokens", tokens: 1.5 }) })).status === 400
);
check(
  "an unknown kind is refused",
  (await adminReq("/gift-codes", { method: "POST", body: JSON.stringify({ kind: "bogus" }) })).status === 400
);

// The list includes what we minted.
const list = await (await adminReq("/gift-codes")).json();
check("the list contains the minted codes", list.some((g: any) => g.code === creditCode.code) && list.some((g: any) => g.code === tokenCode.code));

// ────────────────────────────────────────────────────────────────────────────────
// 2. Portal: redeem credit
// ────────────────────────────────────────────────────────────────────────────────

const beforeBal = (await (await portalReq("/me", {}, alice.token)).json()).wallet.balanceMicros;
const redeemCredit = await portalReq("/gift-codes/redeem", {
  method: "POST",
  body: JSON.stringify({ code: creditCode.code }),
}, alice.token);
const redeemBody = await redeemCredit.json();
check("a credit code redeems", redeemCredit.status === 200 && redeemBody.ok === true, JSON.stringify(redeemBody));
check("...reporting the credit granted", redeemBody.kind === "credit" && redeemBody.creditUsd === 5);

const afterBal = (await (await portalReq("/me", {}, alice.token)).json()).wallet.balanceMicros;
check("the wallet increased by the code's value", afterBal === beforeBal + 5_000_000, `${beforeBal} → ${afterBal}`);

const aliceTx = userRepos.getTransactions(alice.id, 20);
check("gift credit is written to the ledger as a top-up", aliceTx.some((t) => t.type === "topup" && (t.ref || "").startsWith("giftcode:")));

// Redeeming the same code twice is refused.
const again = await portalReq("/gift-codes/redeem", { method: "POST", body: JSON.stringify({ code: creditCode.code }) }, alice.token);
check("the same user cannot redeem a code twice", again.status === 409);
check("...and is told so", (await again.json()).code === "already_redeemed");

// The code was capped at 1 redemption, so a second *user* is refused too.
const capped = await portalReq("/gift-codes/redeem", { method: "POST", body: JSON.stringify({ code: creditCode.code }) }, bob.token);
check("a maxed-out code refuses a second account", capped.status === 409 && (await capped.json()).code === "exhausted");

// ────────────────────────────────────────────────────────────────────────────────
// 3. Portal: redeem free tokens
// ────────────────────────────────────────────────────────────────────────────────

const meBefore = (await (await portalReq("/me", {}, bob.token)).json()).freeTokens;
const redeemTokens = await portalReq("/gift-codes/redeem", {
  method: "POST",
  body: JSON.stringify({ code: tokenCode.code }),
}, bob.token);
const tokensBody = await redeemTokens.json();
check("a tokens code redeems", redeemTokens.status === 200 && tokensBody.ok === true, JSON.stringify(tokensBody));
check("...reporting the tokens granted", tokensBody.kind === "tokens" && tokensBody.tokens === 500000);

const bobGift = userRepos.getUserGiftTokens(bob.id);
check("the grant is recorded on the account", bobGift === 500000, String(bobGift));

const meAfter = (await (await portalReq("/me", {}, bob.token)).json()).freeTokens;
check("/me reports the gift tokens", meAfter.earnedTokens === 500000, JSON.stringify(meAfter));
// With no operator budget set, limit is null; the grant is still reported.
check("/me bottles the grant separately from the operator cap", meBefore.earnedTokens === 0 && meAfter.earnedTokens === 500000);

// ────────────────────────────────────────────────────────────────────────────────
// 4. The grant raises the channel budget the gateway enforces
// ────────────────────────────────────────────────────────────────────────────────
// With a free-token budget of N and a grant of G, the effective ceiling is N+G.
// The gateway check lives in v1.ts; here we prove the inputs it reads, and that
// getUserFreeTokensUsed counts against it as expected.
{
  const settings = await import("../src/settings.js");
  await adminReq("/settings", { method: "PATCH", body: JSON.stringify({ freeTokenLimit: 1000, freeTokenPeriod: "lifetime" }) });
  const budget = settings.freeTokenBudget();
  check("a budget of 1000 is set", budget?.limit === 1000);
  const grant = userRepos.getUserGiftTokens(bob.id);
  const used = userRepos.getUserFreeTokensUsed(bob.id, null);
  check("the effective ceiling is limit + grant", budget!.limit + grant === 501000, `${budget!.limit} + ${grant}`);
  check("nothing used yet, so the gate would allow", used < budget!.limit + grant, `used ${used}`);
  // Restore unlimited.
  await adminReq("/settings", { method: "PATCH", body: JSON.stringify({ freeTokenLimit: 0, freeTokenPeriod: "lifetime" }) });
}

// ────────────────────────────────────────────────────────────────────────────────
// 5. Refusal paths: unknown, disabled, expired
// ────────────────────────────────────────────────────────────────────────────────

check(
  "an unknown code is a 404",
  (await portalReq("/gift-codes/redeem", { method: "POST", body: JSON.stringify({ code: "ZZZZ-ZZZZ-ZZZZ" }) }, alice.token)).status === 404
);
// A code typed without dashes still resolves.
{
  const dashes = await adminReq("/gift-codes", { method: "POST", body: JSON.stringify({ kind: "credit", creditUsd: 1 }) });
  const dc = await dashes.json();
  const bare = dc.code.replace(/-/g, "");
  const res = await portalReq("/gift-codes/redeem", { method: "POST", body: JSON.stringify({ code: bare }) }, alice.token);
  check("a code typed without dashes still redeems", res.status === 200, `got ${res.status}`);
}

{
  const dis = await adminReq("/gift-codes", { method: "POST", body: JSON.stringify({ kind: "credit", creditUsd: 2 }) });
  const dc = await dis.json();
  await adminReq(`/gift-codes/${encodeURIComponent(dc.code)}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
  const res = await portalReq("/gift-codes/redeem", { method: "POST", body: JSON.stringify({ code: dc.code }) }, alice.token);
  const resBody: any = await res.clone().json();
  check("a disabled code is refused", res.status === 409 && resBody.code === "disabled");
  // Re-enabling lets it redeem.
  await adminReq(`/gift-codes/${encodeURIComponent(dc.code)}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
  check("re-enabling a code lets it redeem", (await portalReq("/gift-codes/redeem", { method: "POST", body: JSON.stringify({ code: dc.code }) }, alice.token)).status === 200);
}

{
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const exp = await adminReq("/gift-codes", { method: "POST", body: JSON.stringify({ kind: "credit", creditUsd: 3, expiresAt: past }) });
  const ec = await exp.json();
  const res = await portalReq("/gift-codes/redeem", { method: "POST", body: JSON.stringify({ code: ec.code }) }, alice.token);
  const resBody: any = await res.clone().json();
  check("an expired code is refused", res.status === 409 && resBody.code === "expired");
}

// ────────────────────────────────────────────────────────────────────────────────
// 6. The portal's own redemption history
// ────────────────────────────────────────────────────────────────────────────────

const history = await (await portalReq("/gift-codes", {}, alice.token)).json();
check("the portal lists this account's redemptions", history.length >= 2, `${history.length} row(s)`);
check("...naming the credit granted", history.some((r: any) => r.kind === "credit" && r.creditUsd === 5));

// A redemption still works with no session? No — the route is behind auth.
check(
  "redeeming without a session is a 401",
  (await app.request("/api/portal/gift-codes/redeem", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: creditCode.code }),
  })).status === 401
);

console.log("");
console.log(`${pass} passing, ${fail} failing`);

(await import("../src/store/db.js")).closeDb();
process.exitCode = fail > 0 ? 1 : 0;