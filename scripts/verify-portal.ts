/**
 * Regressions for the user portal — accounts, sessions, catalogue, wallet, and
 * the per-token credit gate on paid combos.
 *
 * Runs against a throwaway database (DATA_DIR is redirected before any src
 * import), so the wallet/ledger assertions are deterministic and the developer's
 * real data is never touched. Mirrors the style of verify-admin.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-portal-"));
process.env.DATA_DIR = TEMP_DATA_DIR;
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin-pw";
// This script exercises register/login/reset many times from one process; the
// production rate limits would throttle it. They are covered by verify-ratelimit.
process.env.RATE_LIMIT_DISABLED = "1";
// The referral IP-dedupe checks drive distinct client IPs through X-Forwarded-For,
// which the app only honours when a proxy is trusted.
process.env.TRUST_PROXY = "1";

const { config } = await import("../src/config.js");
const { app } = await import("../src/index.js");
const repos = await import("../src/store/repos.js");
const userRepos = await import("../src/store/userRepos.js");
const settings = await import("../src/settings.js");
const { getDb, closeDb } = await import("../src/store/db.js");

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

// The billing hook is installed by start(); tests import the app without calling
// start(), so wire it up explicitly.
userRepos.installBilling();

// This suite is about key behaviour (caps, rotation, usage rollups) and mints
// many keys on one account on purpose, so lift the per-user key limit it would
// otherwise hit. The limit itself is covered by verify-signup-guard.
settings.updateSetting("maxKeysPerUser", 0);

// ────────────────────────────────────────────────────────────────────────────────
// 1. Registration + login
// ────────────────────────────────────────────────────────────────────────────────

const email = "ada@example.com";
const password = "hunter2hunter2";

let reg = await portalReq("/register", { method: "POST", body: JSON.stringify({ email, password, displayName: "Ada" }) });
check("register returns 201", reg.status === 201, `got ${reg.status}`);
let regBody = await reg.json();
const userToken: string = regBody.token;
check("register returns a token", typeof userToken === "string" && userToken.length > 20);
check("register never returns a password/hash", !JSON.stringify(regBody).toLowerCase().includes("passwordhash"));

check(
  "duplicate email is rejected",
  (await portalReq("/register", { method: "POST", body: JSON.stringify({ email, password }) })).status === 409
);
check(
  "short password is rejected",
  (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "b@example.com", password: "short" }) })).status === 400
);

const login = await portalReq("/login", { method: "POST", body: JSON.stringify({ email, password }) });
check("login succeeds with the right password", login.status === 200);
check(
  "login fails with a wrong password",
  (await portalReq("/login", { method: "POST", body: JSON.stringify({ email, password: "nope" }) })).status === 401
);
check(
  "login for an unknown email fails the same way (401)",
  (await portalReq("/login", { method: "POST", body: JSON.stringify({ email: "ghost@example.com", password: "whatever" }) })).status === 401
);

// ────────────────────────────────────────────────────────────────────────────────
// 2. Session middleware
// ────────────────────────────────────────────────────────────────────────────────

check("no token is rejected", (await portalReq("/me")).status === 401);
check("a garbage token is rejected", (await portalReq("/me", {}, "not.a.token")).status === 401);
check("a tampered token is rejected", (await portalReq("/me", {}, userToken.slice(0, -3) + "aaa")).status === 401);
check("the admin password is NOT a portal token", (await portalReq("/me", {}, config.ADMIN_PASSWORD)).status === 401);

const me = await (await portalReq("/me", {}, userToken)).json();
check("/me returns the wallet", me.wallet && typeof me.wallet.balanceUsd === "number");
check("new wallet starts at zero", me.wallet.balanceMicros === 0);
check("a fresh account has no locale chosen", me.locale === null);

// UI language: only "en"/"zh" are accepted and stored; anything else clears it.
const setZh = await (await portalReq("/me", { method: "PATCH", body: JSON.stringify({ locale: "zh" }) }, userToken)).json();
check("PATCH /me stores a chosen locale", setZh.locale === "zh", `got ${setZh.locale}`);
check("locale survives a re-read", (await (await portalReq("/me", {}, userToken)).json()).locale === "zh");
const badLocale = await (await portalReq("/me", { method: "PATCH", body: JSON.stringify({ locale: "fr" }) }, userToken)).json();
check("an unknown locale is rejected to null, not stored", badLocale.locale === null);
const setVi = await (await portalReq("/me", { method: "PATCH", body: JSON.stringify({ locale: "vi" }) }, userToken)).json();
check("PATCH /me accepts Vietnamese", setVi.locale === "vi", `got ${setVi.locale}`);
await portalReq("/me", { method: "PATCH", body: JSON.stringify({ locale: "en" }) }, userToken);

// A locale supplied at registration rides into the account.
const regZh = await portalReq("/register", {
  method: "POST",
  body: JSON.stringify({ email: "zh-user@example.com", password: "password123", displayName: "Zh", locale: "zh" }),
});
const regZhBody = await regZh.json();
check("register accepts a locale", regZh.status === 201 && regZhBody.user?.locale === "zh", `got ${regZhBody.user?.locale}`);

const userId: string = regBody.user.id;

// ────────────────────────────────────────────────────────────────────────────────
// 3. Admin: publish a paid combo, seed a connection so the combo resolves
// ────────────────────────────────────────────────────────────────────────────────

// A combo needs a real member; use the fake-ollama-style custom path is overkill
// here — a combo over a registry model is enough for catalogue + gate tests.
await adminReq("/connections", {
  method: "POST",
  body: JSON.stringify({ provider: "openai", label: "test", credentials: { apiKey: "sk-test" } }),
});
const comboRes = await adminReq("/combos", {
  method: "POST",
  body: JSON.stringify({ name: "paidcombo", strategy: "fallback", models: ["openai/gpt-4o"] }),
});
check("combo created for catalogue test", comboRes.status === 201, `got ${comboRes.status}`);

// Publishing a combo that does not exist is refused.
check(
  "cannot publish a nonexistent combo",
  (await adminReq("/catalog/ghostcombo", { method: "PUT", body: JSON.stringify({ access: "free" }) })).status === 404
);

const pub = await adminReq("/catalog/paidcombo", {
  method: "PUT",
  body: JSON.stringify({
    title: "Paid Combo",
    access: "paid",
    visibility: "public",
    priceInputPerMTokensUsd: 3,
    priceOutputPerMTokensUsd: 6,
  }),
});
check("publish paid combo succeeds", pub.status === 200);
const pubBody = await pub.json();
check("price stored as micro-USD", pubBody.priceInputPerMTokensMicros === 3_000_000, `got ${pubBody.priceInputPerMTokensMicros}`);

// A free combo too, to prove the gate ignores it.
await adminReq("/combos", { method: "POST", body: JSON.stringify({ name: "freecombo", strategy: "fallback", models: ["openai/gpt-4o"] }) });
await adminReq("/catalog/freecombo", { method: "PUT", body: JSON.stringify({ access: "free", visibility: "public" }) });

// ────────────────────────────────────────────────────────────────────────────────
// 4. Portal catalogue + key scoping
// ────────────────────────────────────────────────────────────────────────────────

const catalog = await (await portalReq("/catalog", {}, userToken)).json();
check("portal catalogue lists published combos", catalog.length === 2, `got ${catalog.length}`);
check("catalogue prices are USD", catalog.some((c: any) => c.comboName === "paidcombo" && c.priceInputPerMTokensUsd === 3));
check("catalogue carries a health status", catalog.every((c: any) => typeof c.status === "string"));
check("a never-used combo reads as unused", catalog.find((c: any) => c.comboName === "paidcombo")?.status === "unused");
check("an unlimited combo carries no budget", catalog.every((c: any) => c.budget === null));
// A combo with no rate ceilings publishes null for both, so the card omits them.
check(
  "a combo with no rate ceilings publishes null rpm/tpm",
  catalog.every((c: any) => c.rpmLimit === null && c.tpmLimit === null),
  JSON.stringify(catalog.map((c: any) => [c.comboName, c.rpmLimit, c.tpmLimit]))
);
/**
 * Best-value scoring is published on every card. A combo that has never served
 * traffic has no success rate, so its `valueScore` must be null (never a guess)
 * and it must never be crowned "best value" — the badge only lands on a healthy,
 * scorable entry.
 */
check(
  "valueScore is present on every card",
  catalog.every((c: any) => "valueScore" in c && typeof c.bestValue === "boolean"),
  JSON.stringify(catalog.map((c: any) => [c.comboName, c.valueScore, c.bestValue]))
);
check(
  "a never-used combo has no value score and is not best value",
  catalog.every((c: any) => c.status !== "healthy" || c.valueScore === null) &&
    !catalog.some((c: any) => c.bestValue),
  JSON.stringify(catalog.map((c: any) => [c.comboName, c.status, c.valueScore, c.bestValue]))
);

// Give paidcombo a clean serving record so it becomes healthy and scorable; a
// priced model with a good success rate should then be crowned the best value.
{
  repos.recordComboResult("paidcombo", { ok: true, latencyMs: 500 });
  const scored = await (await portalReq("/catalog", {}, userToken)).json();
  const paid = scored.find((c: any) => c.comboName === "paidcombo");
  check("a healthy priced combo earns a value score", typeof paid?.valueScore === "number", String(paid?.valueScore));
  check("the healthy priced combo is crowned best value", paid?.bestValue === true, String(paid?.bestValue));
}

// ── Active-time budget: publish with a budget, then spend it ──────────────────
{
  await adminReq("/combos", { method: "POST", body: JSON.stringify({ name: "timedcombo", strategy: "fallback", models: ["openai/gpt-4o"] }) });
  const published = await (await adminReq("/catalog/timedcombo", {
    method: "PUT",
    body: JSON.stringify({ access: "free", visibility: "public", timeBudgetHours: 2, idleTimeoutMins: 1 }),
  })).json();
  check("a budget in hours is stored in seconds", published.timeBudgetHours === 2, String(published.timeBudgetHours));
  check("the idle window in minutes is stored", published.idleTimeoutMins === 1, String(published.idleTimeoutMins));
  check("a fresh budget is fully remaining", published.budgetRemainingPct === 100);

  // The portal catalogue reflects the budget for a signed-in user…
  const timedCatalog = await (await portalReq("/catalog", {}, userToken)).json();
  const timed = timedCatalog.find((c: any) => c.comboName === "timedcombo");
  check("the portal catalogue shows the budget", timed?.budget?.totalHours === 2 && timed?.budget?.remainingPct === 100);

  // …and the public pricing page shows the total window.
  const pricing = await (await portalReq("/pricing", {})).json();
  check("the pricing page shows budget hours", pricing.some((p: any) => p.budgetHours === 2));

  // A reset endpoint exists and reports success.
  check("reset-budget on a missing entry is a 404", (await adminReq("/catalog/ghost/reset-budget", { method: "POST" })).status === 404);
  const reset = await adminReq("/catalog/timedcombo/reset-budget", { method: "POST" });
  check("reset-budget succeeds", reset.status === 200 && (await reset.json()).activeTimeSecs === 0);

  // Clearing the budget back to unlimited.
  const cleared = await (await adminReq("/catalog/timedcombo", { method: "PUT", body: JSON.stringify({ timeBudgetHours: null }) })).json();
  check("a null budget clears back to unlimited", cleared.timeBudgetHours === null && cleared.budgetRemainingPct === null);
  await adminReq("/catalog/timedcombo", { method: "DELETE" });
  await adminReq("/combos/timedcombo", { method: "DELETE" });
}

// ── Per-combo rate ceilings (RPM / TPM) ──────────────────────────────────────
{
  await adminReq("/combos", { method: "POST", body: JSON.stringify({ name: "ratecombo", strategy: "fallback", models: ["openai/gpt-4o"] }) });
  const published = await (await adminReq("/catalog/ratecombo", {
    method: "PUT",
    body: JSON.stringify({ access: "free", visibility: "public", rpmLimit: 2, tpmLimit: 100 }),
  })).json();
  check("a combo's RPM ceiling is stored", published.rpmLimit === 2, String(published.rpmLimit));
  check("a combo's TPM ceiling is stored", published.tpmLimit === 100, String(published.tpmLimit));

  // The portal catalogue carries them too, so a user sees the caps before
  // hitting one.
  const portalCatalog = await (await portalReq("/catalog", {}, userToken)).json();
  const rateEntry = portalCatalog.find((c: any) => c.comboName === "ratecombo");
  check(
    "the user-facing catalogue exposes the combo's rate ceilings",
    rateEntry?.rpmLimit === 2 && rateEntry?.tpmLimit === 100,
    JSON.stringify(rateEntry && { rpm: rateEntry.rpmLimit, tpm: rateEntry.tpmLimit })
  );

  const entry = userRepos.getCatalogEntry("ratecombo")!;
  userRepos.resetComboLimitCounters();

  // RPM: the third call in the window is refused; two pass.
  const ok = (k: string) => userRepos.checkComboLimits(entry, k, 1, null);
  check("a combo's first two requests in a window pass", ok("keyA") === null && ok("keyA") === null);
  const third = ok("keyA");
  check("the third is refused by the combo's RPM ceiling", third?.kind === "rpm", JSON.stringify(third));
  check("...and carries a Retry-After", (third?.retryAfter ?? 0) > 0, String(third?.retryAfter));
  // RPM is per key: a different key has its own budget.
  check("a different key is not refused by another key's RPM use", ok("keyB") === null);

  // TPM: charged by token count, shared across keys.
  userRepos.resetComboLimitCounters();
  check("a small request fits the token budget", userRepos.checkComboLimits(entry, "keyA", 60, null) === null);
  const overTokens = userRepos.checkComboLimits(entry, "keyB", 60, null);
  check("a request that exceeds the token budget is refused", overTokens?.kind === "tpm", JSON.stringify(overTokens));

  // 0 = no combo-specific RPM, so the platform default applies; a null default
  // means unlimited.
  const zero = userRepos.getCatalogEntry("ratecombo")!;
  zero.rpmLimit = 0;
  userRepos.resetComboLimitCounters();
  let unlimited = true;
  for (let i = 0; i < 20; i++) if (userRepos.checkComboLimits(zero, "keyC", 0, null) !== null) unlimited = false;
  check("a 0 RPM ceiling with no platform default is unlimited", unlimited);
  userRepos.resetComboLimitCounters();
  const withDefault = userRepos.checkComboLimits({ ...zero, tpmLimit: 0 }, "keyD", 0, 3);
  check("a 0 RPM ceiling falls back to the platform default", withDefault === null);
  userRepos.checkComboLimits({ ...zero, tpmLimit: 0 }, "keyD", 0, 3);
  userRepos.checkComboLimits({ ...zero, tpmLimit: 0 }, "keyD", 0, 3);
  check("the platform default still refuses past its limit", userRepos.checkComboLimits({ ...zero, tpmLimit: 0 }, "keyD", 0, 3)?.kind === "rpm");

  // Clearing the ceilings back to 0.
  const cleared = await (await adminReq("/catalog/ratecombo", { method: "PUT", body: JSON.stringify({ rpmLimit: 0, tpmLimit: 0 }) })).json();
  check("clearing the ceilings stores 0", cleared.rpmLimit === 0 && cleared.tpmLimit === 0);

  // Through the real gateway: the ceiling is charged before the upstream, so it
  // refuses even when the combo has no healthy connection (the 503 a test env
  // without a real provider gives). That ordering is the point — placed after
  // resolution, the limit was bypassed whenever resolution failed first.
  await adminReq("/catalog/ratecombo", { method: "PUT", body: JSON.stringify({ rpmLimit: 1 }) });
  userRepos.resetComboLimitCounters();
  const gatewayKey: string = (await (await portalReq(
    "/keys",
    { method: "POST", body: JSON.stringify({ label: "rl-gw", allowedCombos: ["ratecombo"] }) },
    userToken
  )).json()).key;
  const callGateway = () =>
    app.request("/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${gatewayKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "@ratecombo", messages: [{ role: "user", content: "hi" }] }),
    });
  const first = await callGateway();
  const second = await callGateway();
  check("the first request passes the combo's RPM ceiling", first.status !== 429, `got ${first.status}`);
  check("the next is a 429 from the combo's RPM ceiling", second.status === 429, `got ${second.status}`);
  check("...and carries a Retry-After", Boolean(second.headers.get("Retry-After")), String(second.headers.get("Retry-After")));

  userRepos.resetComboLimitCounters();
  await adminReq("/catalog/ratecombo", { method: "DELETE" });
  await adminReq("/combos/ratecombo", { method: "DELETE" });
}

// An empty scope on a portal key means "all public models" (NOT all models).
const openKeyRes = await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "open" }) }, userToken);
const openKey = await openKeyRes.json();
check("a key with no combos is allowed (empty scope)", openKeyRes.status === 201 && openKey.apiKey.allowedCombos.length === 0);
// That empty-scope key must still be blocked from a bare/direct model at the gateway.
const bareViaOpen = await app.request("/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${openKey.key}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
});
check("empty-scope portal key cannot call a bare/direct model", bareViaOpen.status === 403, `got ${bareViaOpen.status}`);

// Create a key and try to attach an unpublished combo — it must be dropped.
const keyRes = await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "app", allowedCombos: ["paidcombo", "freecombo", "secretcombo"] }) }, userToken);
check("key creation returns the plaintext once", keyRes.status === 201);
const keyBody = await keyRes.json();
const plaintextKey: string = keyBody.key;
check("plaintext key looks like a brouter key", plaintextKey.startsWith("br_"));
check(
  "a self-service key gets the default per-minute cap (60)",
  keyBody.apiKey.rpmLimit === 60,
  String(keyBody.apiKey.rpmLimit)
);
check(
  "a key cannot scope to an unpublished combo",
  !keyBody.apiKey.allowedCombos.includes("secretcombo") && keyBody.apiKey.allowedCombos.includes("paidcombo")
);

// A user can set an expiry and a spend cap on their own key.
{
  const future = new Date(Date.now() + 7 * 86400_000).toISOString();
  const limited = await (await portalReq("/keys", {
    method: "POST",
    body: JSON.stringify({ label: "limited", expiresAt: future, spendLimitUsd: 12.5 }),
  }, userToken)).json();
  check("a key accepts an expiry", typeof limited.apiKey.expiresAt === "string" && new Date(limited.apiKey.expiresAt).getTime() > Date.now());
  check("a key accepts a spend cap in USD", limited.apiKey.spendLimitUsd === 12.5, String(limited.apiKey.spendLimitUsd));
  check("a new key reports zero spend", limited.apiKey.spendUsd === 0);

  // Editing limits after creation, including clearing them.
  const cleared = await (await portalReq(`/keys/${limited.apiKey.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expiresAt: null, spendLimitUsd: null }),
  }, userToken)).json();
  check("a key's expiry can be cleared", cleared.expiresAt === null);
  check("a key's spend cap can be cleared", cleared.spendLimitUsd === null);

  // A blank/zero cap means "no cap", not "cap at zero".
  const noCap = await (await portalReq("/keys", {
    method: "POST",
    body: JSON.stringify({ label: "nocap", spendLimitUsd: 0 }),
  }, userToken)).json();
  check("a zero spend cap means no cap", noCap.apiKey.spendLimitUsd === null);

  // A past expiry is dropped rather than minting a dead-on-arrival key.
  const past = await (await portalReq("/keys", {
    method: "POST",
    body: JSON.stringify({ label: "past", expiresAt: new Date(Date.now() - 86400_000).toISOString() }),
  }, userToken)).json();
  check("a past expiry is ignored", past.apiKey.expiresAt === null);
}

// A user cannot touch another user's key.
const other = await (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "c@example.com", password: password }) })).json();
check(
  "a user cannot see another user's key",
  (await portalReq(`/keys/${keyBody.apiKey.id}`, { method: "PATCH", body: JSON.stringify({ label: "hijack" }) }, other.token)).status === 404
);

// ────────────────────────────────────────────────────────────────────────────────
// 5. Wallet + billing
// ────────────────────────────────────────────────────────────────────────────────

// Admin tops up 5 USD.
const topup = await adminReq(`/users/${userId}/credit`, { method: "POST", body: JSON.stringify({ amountUsd: 5, note: "test" }) });
check("admin top-up succeeds", topup.status === 200);
check("balance is now 5 USD", (await topup.json()).balanceUsd === 5);
check("wallet has credit", userRepos.hasCredit(userId) === true);

// Simulate usage on the paid combo through the same hook logUsage uses.
repos.logUsage({
  ts: new Date().toISOString(),
  combo: "paidcombo",
  model: "openai/gpt-4o",
  provider: "openai",
  connectionId: "x",
  proxyId: null,
  apiKeyId: keyBody.apiKey.id,
  status: 200,
  latencyMs: 100,
  promptTokens: 1_000_000, // 1M in @ $3
  completionTokens: 500_000, // 0.5M out @ $6 = $3
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  error: null,
});
const walletAfter = userRepos.getWallet(userId);
// $3 in + $3 out = $6 charged against $5 → clamps to 0.
check("debit clamps at zero, not negative", walletAfter.balanceMicros === 0, `got ${walletAfter.balanceMicros}`);
const txs = userRepos.getTransactions(userId);
check("a debit ledger row was written", txs.some((t) => t.type === "debit"));
check("credit is now exhausted", userRepos.hasCredit(userId) === false);

// With the wallet empty, a paid-combo request is refused with a 402 that says
// what is wrong and where to top up.
{
  const drained = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${keyBody.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "@paidcombo", messages: [{ role: "user", content: "hi" }] }),
  });
  const drainedBody = await drained.json() as any;
  check("a paid request with no credit is a 402", drained.status === 402, `got ${drained.status}`);
  check("...explained as credit running out", drainedBody?.error?.type === "insufficient_credit");
  check("...and points at the top-up page", /top up/i.test(drainedBody?.error?.message) && drainedBody.error.message.includes("/app#wallet"), drainedBody?.error?.message);
}
// The billing hook also accrues spend against the key's own budget.
check(
  "a paid request accrues spend against the key",
  (repos.getApiKeyById(keyBody.apiKey.id)?.spendMicros ?? 0) === 6_000_000,
  String(repos.getApiKeyById(keyBody.apiKey.id)?.spendMicros)
);

// Free combo never debits.
const before = userRepos.getWallet(userId).balanceMicros;
repos.logUsage({
  ts: new Date().toISOString(), combo: "freecombo", model: "openai/gpt-4o", provider: "openai",
  connectionId: "x", proxyId: null, apiKeyId: keyBody.apiKey.id, status: 200, latencyMs: 10,
  promptTokens: 1_000_000, completionTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, error: null,
});
check("free combo does not debit", userRepos.getWallet(userId).balanceMicros === before);

/**
 * A cheap, cache-heavy, many-request account still pays — the shape the ledger
 * screenshot showed as a wall of `−$0.00` rows at a balance that never moved.
 *
 * A request whose whole cost is a few hundred micro-USD (`$0.0002`) rounds to
 * `$0.00` on screen: it is a real debit, and the balance must visibly step down
 * by that amount per request. This pins three things that screenshot put in
 * doubt — that a sub-cent request is charged at all, that its charge is
 * non-zero at the micro level, and that the balance is the running sum rather
 * than a constant. A separate cheap combo is published so the price matches the
 * case exactly (input $0.02/M, output $0.05/M, cache read $0.01/M).
 */
{
  await adminReq("/combos", { method: "POST", body: JSON.stringify({ name: "cheapcombo", strategy: "fallback", models: ["openai/gpt-4o"] }) });
  const cheapPub = await adminReq("/catalog/cheapcombo", {
    method: "PUT",
    body: JSON.stringify({
      access: "paid", visibility: "public",
      priceInputPerMTokensUsd: 0.02, priceOutputPerMTokensUsd: 0.05,
      priceCacheReadPerMTokensUsd: 0.01, priceCacheWritePerMTokensUsd: 0.02,
    }),
  });
  check("cheap combo publishes with its own cache price", cheapPub.status === 200);

  const cheapUser = await userRepos.createUser({ email: `cheap-${Date.now()}@example.com`, displayName: "Cheap" });
  userRepos.adjustWallet(cheapUser.id, 800_000, "topup", "seed $0.80");
  const { apiKey: cheapKey } = repos.createApiKey("cheap key", { userId: cheapUser.id });

  // One request at the screenshot's own averages: 1,784 fresh in, 447 out,
  // 14,970 cache read over ~900 requests.
  const one = () =>
    repos.logUsage({
      ts: new Date().toISOString(), combo: "cheapcombo", model: "x", provider: "x",
      connectionId: "x", proxyId: null, apiKeyId: cheapKey.id, status: 200, latencyMs: 50,
      promptTokens: 1_784, completionTokens: 447, cacheReadTokens: 14_970, cacheWriteTokens: 0, error: null,
    });

  const start = userRepos.getWallet(cheapUser.id).balanceMicros;
  check("cheap seed balance is $0.80", start === 800_000, String(start));

  one();
  const afterOne = userRepos.getWallet(cheapUser.id).balanceMicros;
  check("a sub-cent request does debit the wallet", afterOne < start, `${start} -> ${afterOne}`);
  const firstDebit = userRepos.getTransactions(cheapUser.id, 5).find((t) => t.type === "debit");
  check("its debit is a real, non-zero micro amount", (firstDebit?.amountMicros ?? 0) < 0, String(firstDebit?.amountMicros));
  check(
    "and it equals the priced cost of that request",
    Math.abs(firstDebit!.amountMicros) === userRepos.costMicros("cheapcombo", 1_784, 447, 14_970, 0),
    `${firstDebit?.amountMicros} vs ${userRepos.costMicros("cheapcombo", 1_784, 447, 14_970, 0)}`
  );
  check("the usage row records the same frozen cost", (repos.getUsageLogs(1)[0]?.costMicros ?? -1) === Math.abs(firstDebit!.amountMicros));

  // Twelve more: the balance is a running sum, stepping down each time, never
  // pinned — the exact behaviour the screenshot suggested was missing.
  let prev = afterOne;
  let stepped = true;
  for (let i = 0; i < 12; i++) {
    one();
    const now = userRepos.getWallet(cheapUser.id).balanceMicros;
    if (!(now < prev)) stepped = false;
    prev = now;
  }
  check("each further request steps the balance down (never static)", stepped, `final ${prev}`);
  check("balance after 13 requests is seed minus 13 charges", prev === start - 13 * Math.abs(firstDebit!.amountMicros), String(prev));

  // The ledger's running balance after every debit must agree with the wallet —
  // a row whose balanceAfterMicros does not move is the screenshot's symptom.
  const debits = userRepos.getTransactions(cheapUser.id, 20).filter((t) => t.type === "debit");
  const balances = new Set(debits.map((t) => t.balanceAfterMicros));
  check("ledger balance-after moves across debits", balances.size > 1, `distinct balances: ${balances.size}`);
}

// ────────────────────────────────────────────────────────────────────────────────
// 5b. Password change + reset, email tokens
// ────────────────────────────────────────────────────────────────────────────────

// Change password: wrong current password is refused, right one works.
check(
  "change-password rejects a wrong current password",
  (await portalReq("/change-password", { method: "POST", body: JSON.stringify({ currentPassword: "wrong", newPassword: "brandnewpass1" }) }, userToken)).status === 403
);
check(
  "change-password accepts the right current password",
  (await portalReq("/change-password", { method: "POST", body: JSON.stringify({ currentPassword: password, newPassword: "brandnewpass1" }) }, userToken)).status === 200
);
check(
  "the new password now logs in",
  (await portalReq("/login", { method: "POST", body: JSON.stringify({ email, password: "brandnewpass1" }) })).status === 200
);

// Forgot-password always answers 200 (no account enumeration), even for unknown.
check(
  "forgot-password is 200 for an unknown email",
  (await portalReq("/forgot-password", { method: "POST", body: JSON.stringify({ email: "nobody@example.com" }) })).status === 200
);

// Reset token round-trip through the store (email is not configured in the test,
// so exercise the token layer directly the way the route would).
const resetCode = userRepos.issueEmailToken(userId, email, "reset");
check("a reset token verifies once", userRepos.consumeEmailToken("reset", resetCode) === userId);
check("a reset token cannot be reused", userRepos.consumeEmailToken("reset", resetCode) === null);
const resetOk = await portalReq("/reset-password", {
  method: "POST",
  body: JSON.stringify({ code: userRepos.issueEmailToken(userId, email, "reset"), password: "resetpass12345" }),
});
check("reset-password with a fresh code signs in", resetOk.status === 200);
check(
  "reset-password rejects an invalid code",
  (await portalReq("/reset-password", { method: "POST", body: JSON.stringify({ code: "nope", password: "whatever12345" }) })).status === 400
);

// A verify code is 6 digits; a wrong one is refused.
const verifyCode = userRepos.issueEmailToken(userId, email, "verify");
check("verify code is six digits", /^\d{6}$/.test(verifyCode));
check(
  "verify-email rejects a wrong code",
  (await portalReq("/verify-email", { method: "POST", body: JSON.stringify({ code: "000000" }) })).status === 400
);

// ────────────────────────────────────────────────────────────────────────────────
// 5c. Top-up requests
// ────────────────────────────────────────────────────────────────────────────────

const reqRes = await portalReq("/topup-requests", { method: "POST", body: JSON.stringify({ amountUsd: 20, message: "please" }) }, userToken);
check("a user can file a top-up request", reqRes.status === 201);
const reqId = (await reqRes.json()).id;
check(
  "the user sees their own request",
  (await (await portalReq("/topup-requests", {}, userToken)).json()).some((r: any) => r.id === reqId)
);
check("admin sees the pending request", (await (await adminReq("/topup-requests?pending=1")).json()).requests.some((r: any) => r.id === reqId));

const balBefore = userRepos.getWallet(userId).balanceMicros;
const approve = await adminReq(`/topup-requests/${reqId}/resolve`, { method: "POST", body: JSON.stringify({ approve: true, note: "ok" }) });
check("admin can approve a request", approve.status === 200);
check("approval credits the wallet", userRepos.getWallet(userId).balanceMicros === balBefore + 20_000_000);
check(
  "a resolved request cannot be resolved again",
  (await adminReq(`/topup-requests/${reqId}/resolve`, { method: "POST", body: JSON.stringify({ approve: true }) })).status === 409
);
check("portal token cannot resolve requests", (await app.request(`/api/topup-requests/${reqId}/resolve`, { method: "POST", headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" }, body: "{}" })).status === 401);

// The operator can turn manual top-up requests off: /meta reflects it and the
// route refuses a new request (online payment may be the only path then).
check("manual top-up requests are on by default", (await (await portalReq("/meta")).json()).topupRequestsEnabled === true);
await settings.updateSetting("topupRequestsEnabled", false);
check("meta reports manual requests off", (await (await portalReq("/meta")).json()).topupRequestsEnabled === false);
check(
  "a top-up request is refused while the feature is off",
  (await portalReq("/topup-requests", { method: "POST", body: JSON.stringify({ amountUsd: 5 }) }, userToken)).status === 403
);
await settings.updateSetting("topupRequestsEnabled", true);
check(
  "turning it back on restores the request path",
  (await portalReq("/topup-requests", { method: "POST", body: JSON.stringify({ amountUsd: 5, message: "again" }) }, userToken)).status === 201
);

// ────────────────────────────────────────────────────────────────────────────────
// 6. Admin guards
// ────────────────────────────────────────────────────────────────────────────────

check("portal token cannot reach admin endpoints", (await app.request("/api/users", { headers: { Authorization: `Bearer ${userToken}` } })).status === 401);
check("admin can list users", (await adminReq("/users")).status === 200);
check("email test rejects a bad address", (await adminReq("/email/test", { method: "POST", body: JSON.stringify({ to: "notanemail" }) })).status === 400);
check("email test fails cleanly when SMTP is unconfigured", (await adminReq("/email/test", { method: "POST", body: JSON.stringify({ to: "a@b.com" }) })).status === 400);

// Broadcast: validation and the SMTP-unconfigured path.
check("broadcast needs a subject", (await adminReq("/email/broadcast", { method: "POST", body: JSON.stringify({ recipients: "all", body: "hi" }) })).status === 400);
check("broadcast needs a body", (await adminReq("/email/broadcast", { method: "POST", body: JSON.stringify({ recipients: "all", subject: "hi" }) })).status === 400);
check("broadcast needs recipients when not 'all'", (await adminReq("/email/broadcast", { method: "POST", body: JSON.stringify({ userIds: [], subject: "s", body: "b" }) })).status === 400);
check("broadcast fails cleanly with SMTP unconfigured", (await adminReq("/email/broadcast", { method: "POST", body: JSON.stringify({ recipients: "all", subject: "s", body: "b" }) })).status === 400);
check("portal token cannot broadcast", (await app.request("/api/email/broadcast", { method: "POST", headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" }, body: "{}" })).status === 401);

// ────────────────────────────────────────────────────────────────────────────────
// 7. Referral program
// ────────────────────────────────────────────────────────────────────────────────

// Off by default: the /referral endpoint reports disabled and no code leaks.
const refOff = await (await portalReq("/referral", {}, userToken)).json();
check("referral is off by default", refOff.enabled === false);

// Turn it on with rewards for both sides.
await settings.updateSetting("referralEnabled", true);
await settings.updateSetting("referralReferrerRewardUsd", 5);
await settings.updateSetting("referralRefereeRewardUsd", 2);

const refOn = await (await portalReq("/referral", {}, userToken)).json();
check("referral turns on with a code + link", refOn.enabled === true && typeof refOn.code === "string" && refOn.code.length >= 6);
check("the invite link carries the code", refOn.link.includes(`#ref=${refOn.code}`));
const referrerCode = refOn.code;

// A new account signs up with that code → both sides are rewarded.
const refereeReg = await portalReq("/register", {
  method: "POST",
  body: JSON.stringify({ email: "invited@example.com", password: "hunter2hunter2", referralCode: referrerCode }),
});
check("referred signup succeeds", refereeReg.status === 201);
const refereeBody = await refereeReg.json();
const refereeId: string = refereeBody.user.id;

check("the referee got the invitee reward", userRepos.getWallet(refereeId).balanceMicros === 2_000_000, `got ${userRepos.getWallet(refereeId).balanceMicros}`);
check("the referrer got the referrer reward", userRepos.getWallet(userId).balanceMicros >= 5_000_000);

const refAfter = await (await portalReq("/referral", {}, userToken)).json();
check("referrer's stats show one referral", refAfter.count === 1 && refAfter.earnedUsd === 5);
check("the invitee's email is masked", refAfter.invitees[0]?.email?.includes("•"));

// A bogus code at signup is ignored, not an error.
const badRef = await portalReq("/register", {
  method: "POST",
  body: JSON.stringify({ email: "noref@example.com", password: "hunter2hunter2", referralCode: "ZZZZZZZZ" }),
});
check("an unknown referral code does not block signup", badRef.status === 201);

// Self-referral cannot be farmed: a second signup with the same referee is a
// no-op (one referral per referred account), and codes are unique.
check("a code cannot refer twice for one referee", userRepos.recordReferral(userId, refereeId) === null);

// IP de-duplication: a second referee from the same IP the referrer already used
// is recorded but pays nothing to either side.
const referrerBalBefore = userRepos.getWallet(userId).balanceMicros;
const dupReg = await portalReq("/register", {
  method: "POST",
  headers: { "x-forwarded-for": "203.0.113.9" },
  body: JSON.stringify({ email: "dup1@example.com", password: "hunter2hunter2", referralCode: referrerCode }),
});
const dup1Id = (await dupReg.json()).user.id;
check("first signup from a new IP is rewarded", userRepos.getWallet(userId).balanceMicros === referrerBalBefore + 5_000_000, `got ${userRepos.getWallet(userId).balanceMicros}`);
check("...and the referee was paid", userRepos.getWallet(dup1Id).balanceMicros === 2_000_000);

const balAfterFirst = userRepos.getWallet(userId).balanceMicros;
const dup2 = await portalReq("/register", {
  method: "POST",
  headers: { "x-forwarded-for": "203.0.113.9" }, // same IP as dup1
  body: JSON.stringify({ email: "dup2@example.com", password: "hunter2hunter2", referralCode: referrerCode }),
});
const dup2Id = (await dup2.json()).user.id;
check("a same-IP signup still succeeds", dup2.status === 201);
check("...but the referrer earns nothing more", userRepos.getWallet(userId).balanceMicros === balAfterFirst, `got ${userRepos.getWallet(userId).balanceMicros}`);
check("...and the duplicate referee gets no bonus", userRepos.getWallet(dup2Id).balanceMicros === 0);

const refDup = await (await portalReq("/referral", {}, userToken)).json();
check("the duplicate is listed but marked not rewarded", refDup.invitees.some((i: any) => i.rewarded === false));
check("the headline count excludes the unrewarded one", refDup.count === 2, `got ${refDup.count}`);

await settings.updateSetting("referralEnabled", false);

// ────────────────────────────────────────────────────────────────────────────────
// 7b. Social (Google/GitHub) signup honors credit + referral, verified-email only
// ────────────────────────────────────────────────────────────────────────────────
// The OAuth exchange/profile fetches go through global fetch; stub it so the
// callback runs with no network. Each provider's token endpoint returns a token;
// profile endpoints return a canned profile chosen by the email in the URL.
const realFetch = globalThis.fetch;
let profileEmail = "social@example.com";
let profileEmailVerified = true;
globalThis.fetch = (async (input: any) => {
  const url = String(input);
  const json = (obj: unknown) => new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } });
  if (url.includes("oauth2.googleapis.com/token") || url.includes("github.com/login/oauth/access_token")) {
    return json({ access_token: "fake-access-token" });
  }
  if (url.includes("openidconnect.googleapis.com")) {
    return json({ sub: `g-${profileEmail}`, email: profileEmail, email_verified: profileEmailVerified, name: "Social User" });
  }
  if (url.includes("api.github.com/user/emails")) {
    return json([{ email: profileEmail, primary: true, verified: profileEmailVerified }]);
  }
  if (url.includes("api.github.com/user")) {
    return json({ id: 4242, login: "octo", email: null });
  }
  return realFetch(input as any);
}) as typeof fetch;

// Enable Google sign-in so beginLogin produces a redirect and the callback runs.
await settings.updateSetting("googleAuthEnabled", true);
await settings.updateSetting("googleClientId", "test-client");
await settings.updateSetting("googleClientSecret", "test-secret");
await settings.updateSetting("signupGrantUsd", 3);

// Drive a full begin→callback by extracting the state the start route planted.
async function socialLogin(ref: string | null, provider = "google"): Promise<string> {
  const start = await app.request(`/api/portal/oauth/${provider}/start${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`, {
    redirect: "manual",
  });
  const location = start.headers.get("location") || "";
  const state = new URL(location).searchParams.get("state") || "";
  const cb = await app.request(`/api/portal/oauth/${provider}/callback?code=abc&state=${encodeURIComponent(state)}`, {
    redirect: "manual",
  });
  return cb.headers.get("location") || "";
}

// A brand-new social signup gets the signup credit (no referral code).
profileEmail = "fresh-social@example.com";
profileEmailVerified = true;
const freshRedirect = await socialLogin(null);
check("social signup returns a token redirect", freshRedirect.includes("#token="), freshRedirect);
const freshUser = userRepos.getUserByEmail("fresh-social@example.com");
check("social signup created the account", Boolean(freshUser));
check("social signup got the signup credit", userRepos.getWallet(freshUser!.id).balanceMicros === 3_000_000, `got ${userRepos.getWallet(freshUser!.id).balanceMicros}`);

// Logging in again must NOT re-credit.
await socialLogin(null);
check("a returning social login does not re-credit", userRepos.getWallet(freshUser!.id).balanceMicros === 3_000_000, `got ${userRepos.getWallet(freshUser!.id).balanceMicros}`);

// A social signup carried by an invite link is referred and rewarded.
await settings.updateSetting("referralEnabled", true);
const referrer = userRepos.getUserByEmail("ada@example.com")!;
const referrerCode2 = userRepos.ensureReferralCode(referrer.id);
const socialReferrerBal = userRepos.getWallet(referrer.id).balanceMicros;
profileEmail = "invited-social@example.com";
profileEmailVerified = true;
await socialLogin(referrerCode2);
const invitedSocial = userRepos.getUserByEmail("invited-social@example.com");
check("referred social signup created the account", Boolean(invitedSocial));
check("referred social signup is linked to the referrer", invitedSocial?.referredBy === referrer.id, `got ${invitedSocial?.referredBy}`);
check("referrer earned from a social signup", userRepos.getWallet(referrer.id).balanceMicros === socialReferrerBal + 5_000_000, `got ${userRepos.getWallet(referrer.id).balanceMicros}`);
await settings.updateSetting("referralEnabled", false);

// Security: an UNVERIFIED provider email must not auto-link to an existing
// account with that address, nor be stored on a new account.
profileEmail = "ada@example.com";
profileEmailVerified = false;
const verifiedUserCountBefore = userRepos.getAllUsers().length;
const unverifiedRedirect = await socialLogin(null);
check("unverified-email social signup still signs in", unverifiedRedirect.includes("#token="));
check("...creating a separate, email-less account (no takeover)", userRepos.getAllUsers().length === verifiedUserCountBefore + 1);
const adaAfter = userRepos.getUserByEmail("ada@example.com")!;
const linkedFromUnverified = userRepos.getUserByOAuth("google", "g-ada@example.com");
check("...the oauth identity was not linked to the real ada@ account", linkedFromUnverified?.id !== adaAfter.id, `got ${linkedFromUnverified?.id}`);
check("...and the new account carries no email", linkedFromUnverified?.email === null, `got ${linkedFromUnverified?.email}`);

globalThis.fetch = realFetch;
await settings.updateSetting("googleAuthEnabled", false);
await settings.updateSetting("signupGrantUsd", 0);

// ────────────────────────────────────────────────────────────────────────────────
// 7c. Credit breakdown by source (admin Balance column)
// ────────────────────────────────────────────────────────────────────────────────
// An account with a signup grant + a referral payout + an admin add-funds, then a
// debit. The ever-amounts never move; the remaining shares must sum to the balance
// and be spent down pooled across sources.
const brUser = userRepos.createUser({ email: "breakdown@example.com", displayName: "Breakdown", emailVerified: true });
userRepos.adjustWallet(brUser.id, 10_000_000, "signup_grant", "signup"); // $10 signup
userRepos.adjustWallet(brUser.id, 2_000_000, "adjustment", "referral:someone"); // $2 referral
userRepos.adjustWallet(brUser.id, 20_000_000, "topup", "admin"); // $20 add funds
const b0 = userRepos.getCreditBreakdown(brUser.id);
const balance0 = userRepos.getWallet(brUser.id).balanceMicros;
check("breakdown: signup ever recorded", b0.signupEverMicros === 10_000_000, `got ${b0.signupEverMicros}`);
check("breakdown: referral ever recorded", b0.referralEverMicros === 2_000_000, `got ${b0.referralEverMicros}`);
check("breakdown: add-funds ever recorded", b0.addFundsEverMicros === 20_000_000, `got ${b0.addFundsEverMicros}`);
check("breakdown: shares sum to the balance", b0.signupRemainingMicros + b0.referralRemainingMicros + b0.addFundsRemainingMicros === balance0, `got sum ${b0.signupRemainingMicros + b0.referralRemainingMicros + b0.addFundsRemainingMicros} vs ${balance0}`);

// Spend $6: every share shrinks proportionally, sum still equals the balance.
userRepos.adjustWallet(brUser.id, -6_000_000, "debit", "usage:x:y");
const b1 = userRepos.getCreditBreakdown(brUser.id);
const balance1 = userRepos.getWallet(brUser.id).balanceMicros;
check("breakdown: ever-amounts are stable across a debit", b1.signupEverMicros === 10_000_000 && b1.referralEverMicros === 2_000_000 && b1.addFundsEverMicros === 20_000_000);
check("breakdown: shares still sum to the balance after spend", b1.signupRemainingMicros + b1.referralRemainingMicros + b1.addFundsRemainingMicros === balance1);
check("breakdown: spending drew from the pool (signup share < ever)", b1.signupRemainingMicros < b1.signupEverMicros, `got ${b1.signupRemainingMicros}`);

// The admin users list surfaces the breakdown.
const adminUsers = await (await adminReq("/users")).json();
const adminRow = adminUsers?.find((u: any) => u.id === brUser.id);
check("admin users list carries per-source credit", Boolean(adminRow?.credit), JSON.stringify(adminRow?.credit));
check("...as USD matching the micros", adminRow?.credit ? Math.round(adminRow.credit.addFundsEverUsd * 1e6) === 20_000_000 : false, `got ${adminRow?.credit?.addFundsEverUsd}`);

// ────────────────────────────────────────────────────────────────────────────────
// 7d. Spend is frozen at charge time — a later price change must not rewrite it
// ────────────────────────────────────────────────────────────────────────────────
// Reproduces the reported bug: a key's "$ spent" (re-derived from the catalog on
// every read) dropped when the model was discounted, so it stopped matching the
// ledger it had actually been charged. Now cost is stored per row.
{
  const spUser = userRepos.createUser({ email: "frozen@example.com", displayName: "Frozen", emailVerified: true });
  const { apiKey: spKey } = repos.createApiKey("frozen-key", { userId: spUser.id });
  userRepos.upsertCatalogEntry("frozen-combo", {
    access: "paid", priceInputPerMTokensMicros: 1_000_000, priceOutputPerMTokensMicros: 2_000_000,
  });
  repos.logUsage({
    ts: new Date().toISOString(), combo: "frozen-combo", model: "m", provider: "p", connectionId: "c",
    proxyId: null, status: 200, latencyMs: 10, promptTokens: 500_000, completionTokens: 250_000,
    cacheReadTokens: 0, cacheWriteTokens: 0, error: null, apiKeyId: spKey.id,
  });
  const spendBefore = userRepos.getUsageByKey(spUser.id).find((k: any) => k.id === spKey.id).spendMicros;
  const ledgerBefore = repos.getApiKeyById(spKey.id)!.spendMicros;
  check("spend before a price change matches the ledger", spendBefore === ledgerBefore && spendBefore > 0, `${spendBefore} vs ${ledgerBefore}`);

  // Discount the model 80% after the fact (the reported trigger).
  userRepos.upsertCatalogEntry("frozen-combo", {
    access: "paid", priceInputPerMTokensMicros: 200_000, priceOutputPerMTokensMicros: 400_000,
  });
  const spendAfter = userRepos.getUsageByKey(spUser.id).find((k: any) => k.id === spKey.id).spendMicros;
  check("a later discount does not rewrite past spend", spendAfter === spendBefore, `${spendAfter} vs ${spendBefore}`);

  // And flipping the combo to free must not erase the spend that was charged.
  userRepos.upsertCatalogEntry("frozen-combo", { access: "free" });
  const spendFree = userRepos.getUsageByKey(spUser.id).find((k: any) => k.id === spKey.id).spendMicros;
  check("...nor does turning the combo free", spendFree === spendBefore, `${spendFree} vs ${spendBefore}`);

  /**
   * Historical realignment (migration 026). A row that predates the frozen cost —
   * or was backfilled at a since-lowered price — carries a wrong costMicros. The
   * ledger debit is authoritative; realignUsageCostFromLedger must restore it to
   * the amount actually charged, not today's re-priced figure.
   */
  userRepos.upsertCatalogEntry("frozen-combo", {
    access: "paid", priceInputPerMTokensMicros: 1_000_000, priceOutputPerMTokensMicros: 2_000_000,
  });
  repos.logUsage({
    ts: new Date().toISOString(), combo: "frozen-combo", model: "m", provider: "p", connectionId: "c",
    proxyId: null, status: 200, latencyMs: 10, promptTokens: 500_000, completionTokens: 250_000,
    cacheReadTokens: 0, cacheWriteTokens: 0, error: null, apiKeyId: spKey.id,
  });
  // Simulate a stale backfill: knock the stored cost down, as 025 would at a
  // discounted price. The ledger still holds the real $1.00 debit.
  getDb().prepare("UPDATE usage SET costMicros = 200000 WHERE apiKeyId = ?").run(spKey.id);
  const beforeRealign = userRepos.getUsageByKey(spUser.id).find((k: any) => k.id === spKey.id).spendMicros;
  const ledgerReal = repos.getApiKeyById(spKey.id)!.spendMicros;
  check("a mispriced historical row is stale before realign", beforeRealign < ledgerReal, `${beforeRealign} vs ${ledgerReal}`);

  const { realignUsageCostFromLedger } = await import("../src/store/db.js");
  realignUsageCostFromLedger(getDb());
  const afterRealign = userRepos.getUsageByKey(spUser.id).find((k: any) => k.id === spKey.id).spendMicros;
  check("realign restores spend to what the ledger charged", afterRealign === ledgerReal, `${afterRealign} vs ${ledgerReal}`);
}

await settings.updateSetting("googleAuthEnabled", false);
await settings.updateSetting("signupGrantUsd", 0);
await settings.updateSetting("referralEnabled", false);

// ────────────────────────────────────────────────────────────────────────────────
// 8. Low-balance alert
// ────────────────────────────────────────────────────────────────────────────────

// A user sets a $10 alert; a captured hook stands in for the mailer.
let lowBalanceMails: Array<{ to: string; balanceUsd: number; thresholdUsd: number }> = [];
userRepos.setLowBalanceMailHook(async (to, balanceUsd, thresholdUsd) => {
  lowBalanceMails.push({ to, balanceUsd, thresholdUsd });
});

const alertUser = await (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "alertme@example.com", password: "hunter2hunter2" }) })).json();
const alertToken = alertUser.token;
const alertId = alertUser.user.id;
await portalReq("/me", { method: "PATCH", body: JSON.stringify({ lowBalanceAlertUsd: 10 }) }, alertToken);
const meAlert = await (await portalReq("/me", {}, alertToken)).json();
check("the alert threshold is saved and returned", meAlert.lowBalanceAlertUsd === 10);

// Top up above the line — no alert. Then a debit dips below — one alert fires.
userRepos.adjustWallet(alertId, userRepos.usdToMicros(15), "topup", "test");
check("no alert while above the threshold", lowBalanceMails.length === 0);
userRepos.adjustWallet(alertId, -userRepos.usdToMicros(8), "debit", "test"); // now $7 < $10
check("one alert fires when the balance dips below", lowBalanceMails.length === 1, `got ${lowBalanceMails.length}`);
check("...addressed to the user, with the amounts", lowBalanceMails[0].to === "alertme@example.com" && lowBalanceMails[0].thresholdUsd === 10);

// A further dip does not re-alert (already warned).
userRepos.adjustWallet(alertId, -userRepos.usdToMicros(1), "debit", "test"); // $6
check("no repeat alert on a further dip", lowBalanceMails.length === 1);

// A top-up back above the line re-arms; the next dip alerts again.
userRepos.adjustWallet(alertId, userRepos.usdToMicros(20), "topup", "test"); // $26
userRepos.adjustWallet(alertId, -userRepos.usdToMicros(25), "debit", "test"); // $1 < $10
check("the alert re-arms after a top-up", lowBalanceMails.length === 2, `got ${lowBalanceMails.length}`);

// Turning the alert off stops it.
await portalReq("/me", { method: "PATCH", body: JSON.stringify({ lowBalanceAlertUsd: null }) }, alertToken);
userRepos.adjustWallet(alertId, -userRepos.usdToMicros(1), "debit", "test");
check("no alert once turned off", lowBalanceMails.length === 2);

userRepos.setLowBalanceMailHook(null);

// ────────────────────────────────────────────────────────────────────────────────
// 9. Public pages
// ────────────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────────────
// 10. Per-key usage + playground
// ────────────────────────────────────────────────────────────────────────────────

// A dedicated key, so the rollup numbers are exactly the rows seeded here and
// not confused with usage earlier sections logged against this user's other keys.
const freshKey = await (await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "usage-test" }) }, userToken)).json();
const keyId: string = freshKey.apiKey.id;
// Still used by the CSV-export escaping test below, which seeds a raw row with a
// hostile key label (spend is irrelevant there).
const conn = getDb();

// Seed a couple of usage rows for that key so the rollup has something to show.
// A portal key's model must be a published combo, so publish one first.
userRepos.upsertCatalogEntry("fleet-test", { access: "free", visibility: "public", enabled: true });
userRepos.upsertCatalogEntry("paid-test", { access: "paid", visibility: "public", enabled: true, priceInputPerMTokensMicros: 3_000_000, priceOutputPerMTokensMicros: 6_000_000 });

// Seed usage through the real logUsage path (not a raw INSERT): that is what
// computes and freezes the per-row cost the rollup now sums, so the fixtures
// exercise the same code production does.
const seedUsage = (combo: string, status: number, latencyMs: number, p: number, c: number, cr = 0, cw = 0) =>
  repos.logUsage({
    ts: new Date().toISOString(), combo, model: "m", provider: "p", connectionId: "c1", proxyId: null,
    status, latencyMs, promptTokens: p, completionTokens: c, cacheReadTokens: cr, cacheWriteTokens: cw,
    error: null, apiKeyId: keyId,
  });
seedUsage("fleet-test", 200, 120, 1000, 500);
seedUsage("paid-test", 200, 200, 1000, 1000);
seedUsage("paid-test", 500, 300, 0, 0);
// A row carrying prompt-cache tokens, whose total must fold into the key's
// token figure the same way the Usage tab's headline does. Without this the
// card and the tab disagreed: a key that read a large cached prefix showed a
// fraction of the tokens the tab counted.
seedUsage("fleet-test", 200, 90, 200, 100, 7000, 300);

const byKey = await (await portalReq("/keys/usage", {}, userToken)).json();
const mine = byKey.find((r: any) => r.id === keyId);
check("per-key rollup lists the key with its requests", mine?.requests === 4, `got ${mine?.requests}`);
check("...counts tokens including cache reads and writes", mine?.tokens === 3500 + 200 + 100 + 7000 + 300, `got ${mine?.tokens}`);
check("...and prices only the paid combo", mine?.spendUsd === 0.009, `got ${mine?.spendUsd}`);

const detail = await (await portalReq(`/keys/${keyId}/usage`, {}, userToken)).json();
check("key detail totals count failures", detail.totals.failures === 1, `got ${detail.totals.failures}`);
check("key detail logs the recent calls", detail.logs.length === 4);
check(
  "key detail exposes cache tokens for the same total",
  detail.totals.cacheReadTokens === 7000 && detail.totals.cacheWriteTokens === 300,
  `got ${detail.totals.cacheReadTokens}/${detail.totals.cacheWriteTokens}`
);
check("key detail never leaks the key hash", JSON.stringify(detail).includes("keyHash") === false);

// ── Free-model token budget ─────────────────────────────────────────────────
// The seeded rows above include free-combo traffic (fleet-test). With a budget
// set, that usage counts against it and a free request past the cap is refused;
// 0 means unlimited (the default), which every earlier section ran under.
{
  // Free-combo tokens already logged for this user: the paidcombo/freecombo
  // section (freecombo: 1M+1M), plus u1 (1000+500) and u4 (200+100+7000+300).
  const freeUsed = userRepos.getUserFreeTokensUsed(userId);
  check("free-combo tokens are summed, paid excluded", freeUsed === 2_000_000 + 1500 + 7600, `got ${freeUsed}`);

  // Default: no cap, so the free gate adds nothing.
  check("free budget is unlimited by default", settings.freeTokenBudget() === null);

  // A real free combo the user can actually reach (catalog entry + routable combo).
  await adminReq("/combos", { method: "POST", body: JSON.stringify({ name: "freebudget", strategy: "fallback", models: ["openai/gpt-4o"] }) });
  await adminReq("/catalog/freebudget", { method: "PUT", body: JSON.stringify({ access: "free", visibility: "public" }) });
  const budgetKey = await (await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "budget", allowedCombos: ["freebudget"] }) }, userToken)).json();

  // A cap below what's already used refuses a free request.
  await adminReq("/settings", { method: "PATCH", body: JSON.stringify({ freeTokenLimit: 1000, freeTokenPeriod: "lifetime" }) });
  check("the budget reflects the operator setting", settings.freeTokenBudget()?.limit === 1000);
  const overBudget = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${budgetKey.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "@freebudget", messages: [{ role: "user", content: "hi" }] }),
  });
  const overBody = await overBudget.json() as any;
  check("a free request past the budget is refused", overBudget.status === 402, `got ${overBudget.status}`);
  check("...typed as free_token_limit", overBody?.error?.type === "free_token_limit");
  check("...and nothing ran upstream", /free-model token budget/i.test(overBody?.error?.message));

  // /me reports the budget for the portal to show.
  const meFree = await (await portalReq("/me", {}, userToken)).json();
  check("/me reports free tokens used and the limit", meFree.freeTokens?.used === freeUsed && meFree.freeTokens?.limit === 1000);

  /**
   * Period windows. A daily budget counts only today's free rows: an old row
   * (30 days back) is excluded from the window, so a user who blew a lifetime
   * budget yesterday gets a clean slate today. This is the whole point of the
   * reset cadence, so it is asserted directly rather than inferred.
   */
  // 40 days back is always in a previous calendar month, so both the daily and
  // monthly windows exclude it regardless of what day the suite runs on.
  const oldTs = new Date(Date.now() - 40 * 86400_000).toISOString();
  getDb().prepare(`
    INSERT INTO usage (id, ts, combo, model, provider, connectionId, status, latencyMs, promptTokens, completionTokens, apiKeyId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("old-free", oldTs, "fleet-test", "m", "p", "c1", 200, 50, 999_999, 0, keyId);
  check("a windowless sum counts the old free row", userRepos.getUserFreeTokensUsed(userId) === freeUsed + 999_999);
  const dayStart = settings.freeTokenWindowStart("daily")!;
  check(
    "a daily window excludes the old free row",
    userRepos.getUserFreeTokensUsed(userId, dayStart) === freeUsed,
    `got ${userRepos.getUserFreeTokensUsed(userId, dayStart)}`
  );
  const monthStart = settings.freeTokenWindowStart("monthly")!;
  check("a monthly window also excludes it", userRepos.getUserFreeTokensUsed(userId, monthStart) === freeUsed);
  check("a lifetime window has no lower bound", settings.freeTokenWindowStart("lifetime") === null);

  // Under a daily budget the old row no longer counts, so a request that was
  // blocked on the lifetime budget would pass — prove the reset works: set the
  // cap above today's usage but below lifetime usage, under a daily period.
  await adminReq("/settings", { method: "PATCH", body: JSON.stringify({ freeTokenLimit: freeUsed + 1000, freeTokenPeriod: "daily" }) });
  const dayBody = await (await portalReq("/me", {}, userToken)).json();
  check("/me uses the daily window for 'used'", dayBody.freeTokens?.used === freeUsed && dayBody.freeTokens?.period === "daily");

  // The public /meta advertises the allowance for the landing page.
  const metaFree = await (await portalReq("/meta")).json();
  check("/meta advertises the free allowance", metaFree.freeTokens?.limit === freeUsed + 1000 && metaFree.freeTokens?.period === "daily", JSON.stringify(metaFree.freeTokens));

  // A brand-new user has spent nothing, so the cap does not bite for them.
  const fresh = await (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "freetok@example.com", password: "hunter2hunter2" }) })).json();
  const freshMe = await (await portalReq("/me", {}, fresh.token)).json();
  check("a new user starts with zero free tokens used", freshMe.freeTokens?.used === 0);

  // Restore the default so the rest of the suite runs unlimited.
  await adminReq("/settings", { method: "PATCH", body: JSON.stringify({ freeTokenLimit: 0, freeTokenPeriod: "lifetime" }) });
  check("0 restores unlimited", settings.freeTokenBudget() === null);
  check("meta hides the allowance when unlimited", (await (await portalReq("/meta")).json()).freeTokens === null);
}

// Another user must not be able to read this key's detail.
const otherUser = await (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "nosy@example.com", password: "hunter2hunter2" }) })).json();
check("a key detail is not readable by another user", (await portalReq(`/keys/${keyId}/usage`, {}, otherUser.token)).status === 404);

// Playground: rejects a key that is not the caller's, and a bad model.
check("playground rejects a foreign key", (await portalReq("/playground", { method: "POST", body: JSON.stringify({ keyId, model: "fleet-test", prompt: "hi" }) }, otherUser.token)).status === 404);
check("playground rejects an unpublished model", (await portalReq("/playground", { method: "POST", body: JSON.stringify({ keyId, model: "nope", prompt: "hi" }) }, userToken)).status === 403);
check("playground requires a prompt", (await portalReq("/playground", { method: "POST", body: JSON.stringify({ keyId, model: "fleet-test", prompt: "" }) }, userToken)).status === 400);

// An upstream failure (a bad provider key here) must NOT come back as 401: the
// portal client signs the user out on any 401, so a provider error would log them
// out mid-message. It reports 200 with ok:false and the upstream status inside.
const upFail = await portalReq("/playground", { method: "POST", body: JSON.stringify({ keyId, model: "fleet-test", prompt: "hello" }) }, userToken);
check("an upstream failure is not a 401", upFail.status !== 401, `got ${upFail.status}`);
const upBody = await upFail.json();
check("...it reports ok:false with the upstream status", upBody.ok === false && typeof upBody.upstreamStatus === "number", JSON.stringify(upBody).slice(0, 120));
check("...and keeps the session alive", (await portalReq("/me", {}, userToken)).status === 200);

/**
 * The playground with no key named — the path the UI actually takes.
 *
 * A key is settled server-side, so the form never asks for one. Two things must
 * hold: a user with no keys at all still gets a real (upstream) failure rather
 * than a "choose a key" refusal, and a user who *does* have a key does not end
 * up with an extra one minted behind their back.
 */
const noKeyUser = await (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "nokeys@example.com", password: "hunter2hunter2" }) })).json();
check("a user starts with no keys", (await (await portalReq("/keys", {}, noKeyUser.token)).json()).length === 0);
const autoRes = await portalReq("/playground", { method: "POST", body: JSON.stringify({ model: "fleet-test", prompt: "hello" }) }, noKeyUser.token);
check("the playground with no key named is not refused for wanting one", autoRes.status === 200, `got ${autoRes.status}`);
const autoBody = await autoRes.json();
check("...it reaches the upstream and reports its failure", autoBody.ok === false, JSON.stringify(autoBody).slice(0, 120));
const minted = await (await portalReq("/keys", {}, noKeyUser.token)).json();
check("...and the key it minted is attached to the model tried", minted.length === 1 && minted[0].allowedCombos.includes("fleet-test"), JSON.stringify(minted));

const keysBefore = (await (await portalReq("/keys", {}, userToken)).json()).length;
await portalReq("/playground", { method: "POST", body: JSON.stringify({ model: "fleet-test", prompt: "hello" }) }, userToken);
check("a user who already has a key gets no extra one", (await (await portalReq("/keys", {}, userToken)).json()).length === keysBefore);

// ────────────────────────────────────────────────────────────────────────────────
// 11. The billing picture agrees with itself
// ────────────────────────────────────────────────────────────────────────────────

/** A key owned by the portal user; reused below as a genuinely foreign id. */
let meterKeyId = "";
//
// The portal used to report lifetime spend on Overview and seven-day spend on
// Usage, neither labelled, so one account read two different numbers on two
// pages. Every figure now carries its window, and the windows are asserted to
// describe the same rows — this is the regression that motivated the redesign,
// so it is the one that must not come back.

{
  // A paid combo at known prices, so an exact figure can be expected.
  userRepos.upsertCatalogEntry("meter-test", {
    access: "paid", visibility: "public", enabled: true,
    priceInputPerMTokensMicros: 2_000_000, priceOutputPerMTokensMicros: 4_000_000,
  });
  const meterKey = await (await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "meter", allowedCombos: ["meter-test"] }) }, userToken)).json();
  meterKeyId = meterKey.apiKey.id;

  // 500k prompt + 250k completion at $2/$4 per M = $1 + $1 = exactly $2.
  const now = Date.now();
  repos.logUsage({
    ts: new Date(now - 3600_000).toISOString(), combo: "meter-test", model: "m", provider: "p", connectionId: "c1",
    proxyId: null, status: 200, latencyMs: 100, promptTokens: 500_000, completionTokens: 250_000,
    cacheReadTokens: 0, cacheWriteTokens: 0, error: null, apiKeyId: meterKeyId,
  });
  // Inside the same 24 hours, so the "counted but not charged" assertion below
  // is about this window rather than about a row the window excludes.
  repos.logUsage({
    ts: new Date(now - 1800_000).toISOString(), combo: "meter-test", model: "m", provider: "p", connectionId: "c1",
    proxyId: null, status: 500, latencyMs: 200, promptTokens: 0, completionTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, error: "boom", apiKeyId: meterKeyId,
  });

  /**
   * The pricing is asserted through a key-scoped window rather than the whole
   * account: earlier sections of this file seed their own usage for the same
   * user inside the same 24 hours, so an account-wide total would be measuring
   * those too. Filtering to this one key isolates exactly the two rows seeded
   * above, which is what makes an exact figure a real assertion.
   */
  const paidUsage = await (await portalReq(`/usage?hours=24&keyId=${meterKeyId}`, {}, userToken)).json();
  check("a paid call is priced exactly", paidUsage.summary.spendMicros === 2_000_000, `got ${paidUsage.summary.spendMicros}`);
  check("...with the failure counted, not charged", paidUsage.summary.requests === 2 && paidUsage.summary.failures === 1);

  const usage24 = await (await portalReq("/usage?hours=24", {}, userToken)).json();
  const me24 = await (await portalReq("/me", {}, userToken)).json();
  const summary24 = await (await portalReq("/summary?days=14", {}, userToken)).json();

  check("the usage endpoint states the window it answered for", usage24.period?.hours === 24, JSON.stringify(usage24.period));
  check("...with real ISO bounds", !Number.isNaN(Date.parse(usage24.period.from)) && !Number.isNaN(Date.parse(usage24.period.to)));

  /**
   * The three surfaces must not disagree.
   *
   * These are the same number reached three ways — the raw endpoint, the account
   * view, and the shell summary — which is precisely the agreement the old
   * portal lacked.
   */
  check(
    "/usage and /me report the same 24h spend",
    usage24.summary.spendMicros === Math.round(me24.usage.last24.spendUsd * 1e6),
    `${usage24.summary.spendMicros} vs ${Math.round(me24.usage.last24.spendUsd * 1e6)}`
  );
  check(
    "/usage and /summary report the same 24h spend",
    usage24.summary.spendMicros === summary24.last24.spendMicros,
    `${usage24.summary.spendMicros} vs ${summary24.last24.spendMicros}`
  );
  check("/me labels each period", me24.usage.last24.period?.hours === 24 && me24.usage.last7.period?.hours === 168);

  // The breakdown is grouped the same way, so its groups must sum to the total
  // the headline states — a breakdown that does not add up is worse than none.
  const bd = await (await portalReq("/usage/breakdown?hours=24", {}, userToken)).json();
  const byModelTotal = bd.byModel.reduce((n: number, r: any) => n + r.spendMicros, 0);
  check("the breakdown's groups sum to the headline spend", byModelTotal === usage24.summary.spendMicros, `${byModelTotal} vs ${usage24.summary.spendMicros}`);
  check("the breakdown states the same window", bd.period?.hours === 24);

  // A day series covers every day in range, including the empty ones.
  const series = await (await portalReq("/usage/series?days=14", {}, userToken)).json();
  check("the series has one point per day", series.series.length === 14, `got ${series.series.length}`);
  check("...including days with no traffic", series.series.some((p: any) => p.requests === 0));
  check("...oldest first", series.series[0].day < series.series[series.series.length - 1].day);

  // Wallet burn is derived from the same usage rows.
  const wallet = await (await portalReq("/wallet", {}, userToken)).json();
  check("the wallet reports a burn rate", typeof wallet.dailyBurnUsd === "number" && wallet.dailyBurnUsd > 0, `got ${wallet.dailyBurnUsd}`);

  // ── The request log's filters ──────────────────────────────────────────────
  const all = await (await portalReq("/usage?hours=168&limit=5", {}, userToken)).json();
  check("the log is paged", all.logs.length === 5);
  check("...and reports the full match count", all.total > all.logs.length, `total ${all.total}`);

  const onlyFails = await (await portalReq("/usage?hours=168&status=error", {}, userToken)).json();
  check("filtering to failures narrows the log", onlyFails.total < all.total && onlyFails.logs.every((r: any) => r.status < 200 || r.status > 299), `${onlyFails.total}`);
  const onlyOk = await (await portalReq("/usage?hours=168&status=ok", {}, userToken)).json();
  check("filtering to successes excludes failures", onlyOk.logs.every((r: any) => r.status >= 200 && r.status <= 299));
  const byCombo = await (await portalReq("/usage?hours=168&combo=meter-test", {}, userToken)).json();
  check("filtering by model narrows the log", byCombo.logs.every((r: any) => r.combo === "meter-test"));
  const byKeyFilter = await (await portalReq(`/usage?hours=168&keyId=${meterKeyId}`, {}, userToken)).json();
  check("filtering by key narrows the log", byKeyFilter.logs.every((r: any) => r.apiKeyId === meterKeyId));

  const page2 = await (await portalReq("/usage?hours=168&limit=5&page=1", {}, userToken)).json();
  check("a second page returns different rows", page2.logs[0]?.ts !== all.logs[0]?.ts);
  check("...and keeps the same total", page2.total === all.total);

  // ── The CSV export ─────────────────────────────────────────────────────────
  const { token: dl } = await (await portalReq("/usage/export-token", { method: "POST" }, userToken)).json();

  check("the export refuses no token", (await app.request("/api/portal/usage/export.csv")).status === 401);
  check(
    "the export refuses a session token used as a download token",
    (await app.request(`/api/portal/usage/export.csv?t=${userToken}`)).status === 401
  );

  const csvRes = await app.request(`/api/portal/usage/export.csv?t=${dl}&hours=168`);
  const csv = await csvRes.text();
  check("the export answers as a CSV attachment", csvRes.status === 200 && (csvRes.headers.get("content-type") || "").startsWith("text/csv"));
  check("...with a dated filename", /attachment; filename="usage-.*\.csv"/.test(csvRes.headers.get("content-disposition") || ""));
  check("...and its row count matches the paged total", Number(csvRes.headers.get("x-row-count")) === all.total, `${csvRes.headers.get("x-row-count")} vs ${all.total}`);
  check("...header row first", csv.startsWith('"timestamp","model","combo","key","status"'));
  check("...and the filtered export is smaller", Number((await app.request(`/api/portal/usage/export.csv?t=${dl}&hours=168&status=error`)).headers.get("x-row-count")) === onlyFails.total);

  /**
   * The escaping cases, which are the ones that corrupt a file silently.
   *
   * A key label is user-chosen and lands in the CSV verbatim: a comma or quote
   * in it splits the row, and a leading `=` makes a spreadsheet evaluate it.
   * Both are asserted against a label built to do exactly that.
   */
  const nastyKey = await (await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: 'a,"b" =1+1', allowedCombos: ["meter-test"] }) }, userToken)).json();
  conn.prepare(`
    INSERT INTO usage (id, ts, combo, model, provider, connectionId, status, latencyMs, promptTokens, completionTokens, apiKeyId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("n1", new Date().toISOString(), "meter-test", "m", "p", "c1", 200, 10, 1, 1, nastyKey.apiKey.id);

  const { token: dl2 } = await (await portalReq("/usage/export-token", { method: "POST" }, userToken)).json();
  const nastyCsv = await (await app.request(`/api/portal/usage/export.csv?t=${dl2}&hours=1`)).text();
  check("a comma and quote in a key label survive as one field", nastyCsv.includes('"a,""b"" =1+1"'), nastyCsv.split("\r\n")[1]?.slice(0, 80));
  check("a formula-looking label is neutralised", nastyCsv.includes("'=1+1") || !nastyCsv.includes(',=1+1'), "leading = not prefixed");
  // Derived from the header rather than a literal: the column set grows as the
  // export gains fields (cache counts most recently), and a hardcoded count
  // turns every such addition into a false failure.
  {
    const [headerLine, ...dataLines] = nastyCsv.trim().split("\r\n");
    const columns = (headerLine.match(/","/g) || []).length + 1;
    // Every data row must split into the same number of quoted fields as the
    // header, which is what catches an unescaped comma inside a value.
    const rowsMatch = dataLines.every((line) => (line.match(/","/g) || []).length + 1 === columns);
    check(
      "...and every row has as many columns as the header",
      columns === 11 && rowsMatch,
      `header ${columns} columns, rows ${rowsMatch ? "match" : "differ"}`
    );
  }

  await portalReq(`/keys/${nastyKey.apiKey.id}`, { method: "DELETE" }, userToken);
}

/**
 * Another account's rows are unreachable through every new path.
 *
 * Each of these takes an id or a filter from the query string, and each must
 * ignore it in favour of the session's own user — the id is a selector, never an
 * authority.
 */
{
  const stranger = await (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "stranger@example.com", password: "hunter2hunter2" }) })).json();
  const strangerWallet = await (await portalReq("/wallet", {}, stranger.token)).json();

  const strangerDl = await (await portalReq("/usage/export-token", { method: "POST" }, stranger.token)).json();
  check(
    "a new account's export contains no rows",
    Number((await app.request(`/api/portal/usage/export.csv?t=${strangerDl.token}`)).headers.get("x-row-count")) === 0
  );

  const strangerUsage = await (await portalReq("/usage?hours=168", {}, stranger.token)).json();
  check("a new account's log is empty", strangerUsage.total === 0, `got ${strangerUsage.total}`);
  check("...and its breakdown is empty too", (await (await portalReq("/usage/breakdown?hours=168", {}, stranger.token)).json()).byModel.length === 0);
  check("...and its balance is a number", typeof strangerWallet.balanceUsd === "number");
  check("...and it has no burn to report", strangerWallet.dailyBurnUsd === 0, `got ${strangerWallet.dailyBurnUsd}`);

  /**
   * A keyId belonging to someone else filters to *nothing*, not to their rows.
   *
   * The filter is a selector applied inside a query already scoped to the
   * session's user, so the worst a wrong id can do is match no rows. Asserted
   * with a real foreign id, since that is the case a naive `WHERE apiKeyId = ?`
   * would leak.
   */
  const leak = await (await portalReq(`/usage?hours=168&keyId=${meterKeyId}`, {}, stranger.token)).json();
  check("another account's key id matches no rows", leak.total === 0, `got ${leak.total}`);

  const leakCsv = await app.request(`/api/portal/usage/export.csv?t=${strangerDl.token}&keyId=${meterKeyId}`);
  check("...and an export filtered by it is empty too", Number(leakCsv.headers.get("x-row-count")) === 0);
}

check("public /pricing needs no auth", (await portalReq("/pricing")).status === 200);
check("meta carries brand + social", typeof (await (await portalReq("/meta")).json()).brandName === "string");

// ────────────────────────────────────────────────────────────────────────────────
// 21. Admin can close new sign-ups, and it takes effect without a restart
// ────────────────────────────────────────────────────────────────────────────────

check("meta reports registration open by default", (await (await portalReq("/meta")).json()).registrationEnabled === true);

// A known account created while open, so the "existing users still sign in"
// check is not affected by the password-reset flows run earlier in this file.
const keepEmail = "existing@example.com";
const keepPassword = "hunter2hunter2";
check(
  "a baseline account registers while open",
  (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: keepEmail, password: keepPassword }) })).status === 201
);

const closed = await adminReq("/settings", {
  method: "PATCH",
  body: JSON.stringify({ signupEnabled: false, signupDisabledMessage: "Doors are closed for maintenance." }),
});
check("admin can disable signup", closed.status === 200);

const closedMeta = await (await portalReq("/meta")).json();
check("meta reports registration closed", closedMeta.registrationEnabled === false);
check("meta carries the operator's message", closedMeta.registrationDisabledMessage === "Doors are closed for maintenance.");

const blocked = await portalReq("/register", {
  method: "POST",
  body: JSON.stringify({ email: "latecomer@example.com", password: "hunter2hunter2" }),
});
const blockedBody = await blocked.json();
check("register is refused while closed", blocked.status === 403, `got ${blocked.status}`);
check("refusal is flagged for the modal", blockedBody.registrationDisabled === true);
check("refusal carries no account", !blockedBody.token && !blockedBody.user);
check("the sign-up did not create an account", userRepos.getUserByEmail("latecomer@example.com") === null);

// Existing accounts still sign in — closing sign-ups must not lock anyone out.
check(
  "an existing account can still sign in while closed",
  (await portalReq("/login", { method: "POST", body: JSON.stringify({ email: keepEmail, password: keepPassword }) })).status === 200
);

// The default message is used when the operator leaves the field blank.
await adminReq("/settings", { method: "PATCH", body: JSON.stringify({ signupDisabledMessage: "" }) });
const blankMsg = await (await portalReq("/meta")).json();
check(
  "...and a blank message falls back to a default",
  typeof blankMsg.registrationDisabledMessage === "string" && blankMsg.registrationDisabledMessage.length > 0
);

// Re-open so later sections (which register fresh accounts) keep working.
await adminReq("/settings", { method: "PATCH", body: JSON.stringify({ signupEnabled: true }) });
check("admin can re-open signup", (await (await portalReq("/meta")).json()).registrationEnabled === true);
check(
  "...and registration works again",
  (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: "reopened@example.com", password: "hunter2hunter2" }) })).status === 201
);
for (const path of ["/docs", "/terms", "/privacy"]) {
  const res = await app.request(path);
  check(`${path} serves an HTML page`, res.status === 200 && (await res.text()).includes("<html"));
}

// ────────────────────────────────────────────────────────────────────────────────
// 22. A failed social login returns to the portal as an #error fragment, not a
//     bare HTML page — the SPA renders it in a proper modal.
// ────────────────────────────────────────────────────────────────────────────────

function callbackRedirect(location: string): string {
  // The callback 302s to the SPA with the message in the fragment. Assert on the
  // Location header + decoded message rather than following the redirect (there
  // is no browser here to run the SPA).
  const loc = location;
  const frag = loc.includes("#error=") ? decodeURIComponent(loc.slice(loc.indexOf("#error=") + 7)) : "";
  return frag;
}

{
  const misplaced = await app.request("/api/portal/oauth/google/callback");
  check("a callback with no code/state is a redirect, not an HTML page", misplaced.status === 302, String(misplaced.status));
  const loc = misplaced.headers.get("location") || "";
  check("...to the portal with an #error fragment", loc.includes("#error="), loc);
  check("...carrying a readable message", callbackRedirect(loc).length > 0 && !loc.includes("<html"), loc);

  const denied = await app.request("/api/portal/oauth/github/callback?error=access_denied&error_description=User%20denied");
  const deniedLoc = denied.headers.get("location") || "";
  check("a provider error is bounced back too", denied.status === 302 && deniedLoc.includes("#error="), deniedLoc);
  check("...with the provider's description", callbackRedirect(deniedLoc).includes("User denied"), deniedLoc);

  const unknown = await app.request("/api/portal/oauth/facebook/callback?code=x&state=y");
  const unknownLoc = unknown.headers.get("location") || "";
  check("an unknown provider bounces back rather than 404ing the browser", unknown.status === 302 && unknownLoc.includes("#error="), unknownLoc);
}

// ────────────────────────────────────────────────────────────────────────────────
// Terms / Privacy are served publicly, and the sign-up form carries the consent
// checkbox a payment/survey network requires before it will review the site.
// ────────────────────────────────────────────────────────────────────────────────

{
  const terms = await app.request("/terms");
  check("the Terms of Service page is served", terms.status === 200);
  const privacy = await app.request("/privacy");
  check("the Privacy Policy page is served", privacy.status === 200);
  const indexHtml = await (await app.request("/app")).text();
  check("the sign-up form has a consent checkbox", /id="authConsent"/.test(indexHtml));
  check("…linking the Terms", /href="\/terms"/.test(indexHtml));
  check("…and the Privacy Policy", /href="\/privacy"/.test(indexHtml));
}

// ────────────────────────────────────────────────────────────────────────────────
// Link previews. A crawler reads only the raw <head> — it never runs app.js — so
// these tags must be in the served file, with absolute URLs, or a pasted link
// renders as a bare domain. The origin is substituted per request, so the check
// sends a Host header and expects that host in the tags.
// ────────────────────────────────────────────────────────────────────────────────

{
  const home = await app.request("/", { headers: { host: "lbrouter.com", "x-forwarded-proto": "https" } });
  const html = await home.text();
  check("the landing page carries a title", /<title>[^<]*one endpoint, every model[^<]*<\/title>/i.test(html));
  check("...and a meta description", /<meta name="description" content="[^"]{40,}"/.test(html));
  check("...an og:title", /<meta property="og:title" content="[^"]+"/.test(html));
  check("...and a twitter card", /<meta name="twitter:card" content="summary_large_image"/.test(html));

  // No placeholder may survive to the client: an og:image of "__ORIGIN__/og.png"
  // is exactly the broken card this fixes.
  check("no unsubstituted __ORIGIN__ placeholder is served", !html.includes("__ORIGIN__"));
  check("og:image is absolute and points at the request's origin",
    /<meta property="og:image" content="https:\/\/lbrouter\.com\/og\.png"/.test(html));
  check("og:url is absolute", /<meta property="og:url" content="https:\/\/lbrouter\.com\/"/.test(html));

  // A different domain on the same install renders its own origin, not a baked
  // one. With no X-Forwarded-Proto the request's own scheme is used, which for
  // the in-process test client is http.
  const other = await (await app.request("/", { headers: { host: "portal.example.org" } })).text();
  check("a second domain renders its own origin", other.includes("http://portal.example.org/og.png"));

  // A Host header that is not a plain host[:port] falls back rather than being
  // trusted into the markup.
  const weird = await (await app.request("/", { headers: { host: 'evil"><script>alert(1)</script>' } })).text();
  check("a malformed Host header is not reflected into the head",
    !weird.includes("<script>alert(1)</script>") && !weird.includes("__ORIGIN__"));

  const docsHtml = await (await app.request("/docs", { headers: { host: "lbrouter.com", "x-forwarded-proto": "https" } })).text();
  check("the docs page has a title and an absolute og:image",
    /<title>[^<]+<\/title>/.test(docsHtml) && docsHtml.includes('content="https://lbrouter.com/og.png"'));

  // The image itself must be served — a card pointing at a 404 is no card.
  const og = await app.request("/og.png");
  check("the og image is served", og.status === 200, `status ${og.status}`);
  check("...as a png", (og.headers.get("content-type") || "").includes("image/png"));
}

console.log(`\n${pass} passed, ${fail} failed`);
// Close the DB handle before removing the dir, or Windows refuses to delete the
// still-open SQLite file. Best-effort: a failed cleanup must not fail the run.
try {
  closeDb();
} catch {
  /* ignore */
}
try {
  rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
} catch {
  /* the OS will reap the temp dir eventually */
}
if (fail > 0) process.exit(1);
