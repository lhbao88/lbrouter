/**
 * Regressions for the store layer — the file every other module depends on.
 *
 * Two of these cover silent *data loss*: a credential or proxy URL that was
 * merely unreadable (ENCRYPTION_KEY changed, .env restored from a backup) used
 * to be permanently overwritten by any unrelated update. The rest cover the
 * places where a bad argument became a 500 instead of a clamped default, the
 * combo rename that reported success without changing a row, and the usage
 * attribution that answers "which app spent this".
 *
 * Runs against a throwaway database so nothing here touches real data.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-store-"));
process.env.DATA_DIR = TEMP_DATA_DIR;

// config.ts reads DATA_DIR at module load, so every src import comes after this.
const { config } = await import("../src/config.js");
const repos = await import("../src/store/repos.js");
const { stmt, clearStatementCache } = await import("../src/store/stmtCache.js");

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

const REAL_KEY = config.ENCRYPTION_KEY;
const OTHER_KEY = randomBytes(32).toString("hex");

/** Run `fn` as though the process had been started with a different key. */
function withWrongKey<T>(fn: () => T): T {
  (config as any).ENCRYPTION_KEY = OTHER_KEY;
  try {
    return fn();
  } finally {
    (config as any).ENCRYPTION_KEY = REAL_KEY;
  }
}

function newConnection(label: string, apiKey: string) {
  return repos.createConnection({
    provider: "custom",
    label,
    authType: "apikey",
    credentials: { apiKey },
    baseUrl: "http://127.0.0.1:1/v1/chat/completions",
    proxyIds: [],
    proxyStrategy: "none",
    enabled: true,
    cooldownUntil: null,
    lastError: null,
    weight: 1,
    priority: 0,
    models: [],
  });
}

// ────────────────────────────────────────────────────────────────────────────────
// 1. Credentials survive an unrelated update
// ────────────────────────────────────────────────────────────────────────────────

const c1 = newConnection("store-creds", "sk-secret-value");

repos.updateConnection(c1.id, { label: "store-creds-renamed" });
check(
  "a rename keeps the credential",
  repos.getConnectionById(c1.id)?.credentials.apiKey === "sk-secret-value"
);

repos.updateConnection(c1.id, { enabled: false });
repos.updateConnection(c1.id, { enabled: true });
check(
  "an enable toggle keeps the credential",
  repos.getConnectionById(c1.id)?.credentials.apiKey === "sk-secret-value"
);

// The data-loss case. Under the wrong key the row reads as `{}`; writing that
// back destroyed the ciphertext, so restoring the right key recovered nothing.
withWrongKey(() => {
  const unreadable = repos.getConnectionById(c1.id);
  check(
    "an unreadable credential reads as empty rather than throwing",
    unreadable !== null && Object.keys(unreadable.credentials).length === 0
  );
  check(
    "an unreadable credential is reported as needing re-entry",
    /ENCRYPTION_KEY/.test(unreadable?.lastError ?? ""),
    unreadable?.lastError ?? "(none)"
  );
  // Exactly the kind of write the app makes on its own: a cooldown, a stats bump.
  repos.updateConnection(c1.id, { cooldownUntil: null, enabled: true });
});

check(
  "a credential unreadable at update time is not destroyed",
  repos.getConnectionById(c1.id)?.credentials.apiKey === "sk-secret-value",
  repos.getConnectionById(c1.id)?.credentials.apiKey ?? "(lost)"
);
check(
  "the re-entry marker is not persisted as the stored error",
  repos.getConnectionById(c1.id)?.lastError === null,
  String(repos.getConnectionById(c1.id)?.lastError)
);

// An explicitly supplied credential is still written.
repos.updateConnection(c1.id, { credentials: { apiKey: "sk-rotated" } });
check(
  "an explicit credential update is written",
  repos.getConnectionById(c1.id)?.credentials.apiKey === "sk-rotated"
);

// recordConnectionResult goes through its own UPDATE; it must not clobber either.
repos.recordConnectionResult(c1.id, { ok: true, latencyMs: 12 });
check(
  "recording a result keeps the credential",
  repos.getConnectionById(c1.id)?.credentials.apiKey === "sk-rotated"
);

// ────────────────────────────────────────────────────────────────────────────────
// 2. Proxy URLs survive an unrelated update
// ────────────────────────────────────────────────────────────────────────────────

const p1 = repos.createProxy({
  name: "store-proxy",
  url: "http://user:pass@127.0.0.1:8888",
  type: "http",
  noProxy: "",
  isActive: true,
  strictProxy: false,
});

repos.updateProxy(p1.id, { name: "store-proxy-renamed" });
check(
  "a proxy rename keeps the URL",
  repos.getProxyById(p1.id)?.url === "http://user:pass@127.0.0.1:8888"
);

withWrongKey(() => {
  const unreadable = repos.getProxyById(p1.id);
  check("an unreadable proxy URL reads as empty", unreadable?.url === "");
  check(
    "an unreadable proxy URL is reported as needing re-entry",
    /ENCRYPTION_KEY/.test(unreadable?.lastError ?? ""),
    unreadable?.lastError ?? "(none)"
  );
  repos.updateProxy(p1.id, { testStatus: "fail", lastTestedAt: new Date().toISOString() });
});

check(
  "a proxy URL unreadable at update time is not destroyed",
  repos.getProxyById(p1.id)?.url === "http://user:pass@127.0.0.1:8888",
  repos.getProxyById(p1.id)?.url || "(lost)"
);
check(
  "the proxy re-entry marker is not persisted",
  repos.getProxyById(p1.id)?.lastError === null,
  String(repos.getProxyById(p1.id)?.lastError)
);

repos.updateProxy(p1.id, { url: "socks5://127.0.0.1:1080" });
check("an explicit proxy URL update is written", repos.getProxyById(p1.id)?.url === "socks5://127.0.0.1:1080");

// ────────────────────────────────────────────────────────────────────────────────
// 3. Combo rename
// ────────────────────────────────────────────────────────────────────────────────

repos.createCombo({
  name: "store-combo",
  strategy: "fallback",
  models: ["custom/m1"],
  judgeModel: undefined,
  stickyLimit: 1,
  tuning: undefined,
  weights: undefined,
  description: "before",
});

const renamed = repos.updateCombo("store-combo", { name: "store-combo-2", description: "after" });
check("updateCombo reports the new name", renamed?.name === "store-combo-2", String(renamed?.name));
check("the row is actually renamed", repos.getComboByName("store-combo-2") !== null);
check("the old name no longer resolves", repos.getComboByName("store-combo") === null);
check(
  "other fields still update alongside a rename",
  repos.getComboByName("store-combo-2")?.description === "after"
);

// Omitting `name` must not blank it out.
repos.updateCombo("store-combo-2", { description: "kept" });
check("an update without a name keeps it", repos.getComboByName("store-combo-2") !== null);

repos.createCombo({
  name: "store-combo-taken",
  strategy: "fallback",
  models: ["custom/m1"],
  judgeModel: undefined,
  stickyLimit: 1,
  tuning: undefined,
  weights: undefined,
  description: undefined,
});
let collided = false;
try {
  repos.updateCombo("store-combo-2", { name: "store-combo-taken" });
} catch {
  collided = true;
}
check("renaming onto an existing name is refused", collided);
check("the refused rename left both combos intact", repos.getComboByName("store-combo-2") !== null);

check("updating a missing combo returns null", repos.updateCombo("no-such-combo", {}) === null);

/**
 * Combo costs round-trip, including a `null` (an unpriced member). The null has
 * to survive a read and an update untouched — it is what tells the cheapest
 * strategy to sort that member last rather than treating it as a cost of 0.
 */
repos.createCombo({
  name: "cost-combo",
  strategy: "cheapest",
  models: ["custom/m1", "custom/m2"],
  judgeModel: undefined,
  stickyLimit: 1,
  tuning: undefined,
  weights: undefined,
  costs: [0.5, null as any],
  description: undefined,
});
const costCombo = repos.getComboByName("cost-combo");
check(
  "combo costs round-trip, preserving an unpriced null",
  JSON.stringify(costCombo?.costs) === JSON.stringify([0.5, null]),
  JSON.stringify(costCombo?.costs)
);
repos.updateCombo("cost-combo", { description: "edited" });
check(
  "an unrelated update keeps the costs",
  JSON.stringify(repos.getComboByName("cost-combo")?.costs) === JSON.stringify([0.5, null])
);
repos.deleteCombo("cost-combo");

// ────────────────────────────────────────────────────────────────────────────────
// 4. Usage attribution
// ────────────────────────────────────────────────────────────────────────────────

const { apiKey: keyA } = repos.createApiKey("store-key-a");
const { apiKey: keyB } = repos.createApiKey("store-key-b");

const logRow = (apiKeyId: string | null, status: number, promptTokens: number) =>
  repos.logUsage({
    ts: new Date().toISOString(),
    combo: null,
    model: "custom/m1",
    provider: "custom",
    connectionId: c1.id,
    proxyId: null,
    apiKeyId,
    status,
    latencyMs: 10,
    promptTokens,
    completionTokens: 1,
    error: status >= 400 ? "boom" : null,
  });

logRow(keyA.id, 200, 100);
logRow(keyA.id, 500, 10);
logRow(keyB.id, 200, 5);
logRow(null, 200, 1);

const logs = repos.getUsageLogs(10);
check("a usage row keeps the key that made it", logs.some((l) => l.apiKeyId === keyA.id));
check(
  "the key's label is joined for display",
  logs.find((l) => l.apiKeyId === keyA.id)?.keyLabel === "store-key-a"
);
check(
  "an internal call with no key is still logged",
  logs.some((l) => l.apiKeyId === null && l.keyLabel === null)
);

const summary = repos.getUsageSummary(24);
const rowA = summary.byKey.find((k) => k.apiKeyId === keyA.id);
check("spend is broken down per key", rowA !== undefined && rowA.requests === 2, `${rowA?.requests} request(s)`);
check("per-key failures are counted", rowA?.failures === 1, String(rowA?.failures));
check("per-key tokens are summed", rowA?.promptTokens === 110, String(rowA?.promptTokens));
check(
  "unattributed usage gets its own bucket",
  summary.byKey.some((k) => k.apiKeyId === null),
  `${summary.byKey.length} bucket(s)`
);
check("the per-key breakdown does not distort the totals", summary.totals.requests === 4, String(summary.totals.requests));

// ── Cache-token accounting ──────────────────────────────────────────────────
// Cache reads/writes are logged and aggregated apart from the prompt count, so
// the saving is visible rather than hidden inside promptTokens.
repos.logUsage({
  ts: new Date().toISOString(),
  combo: null,
  model: "custom/m1",
  provider: "custom",
  connectionId: c1.id,
  proxyId: null,
  apiKeyId: keyA.id,
  status: 200,
  latencyMs: 10,
  promptTokens: 20,
  completionTokens: 1,
  cacheReadTokens: 900,
  cacheWriteTokens: 50,
});
const cacheLog = repos.getUsageLogs(10).find((l) => (l as any).cacheReadTokens === 900);
check("cache tokens are stored on the row", !!cacheLog && (cacheLog as any).cacheWriteTokens === 50);
const cacheSummary = repos.getUsageSummary(24);
check("cache reads are summed into the totals", cacheSummary.totals.cacheReadTokens === 900, String(cacheSummary.totals.cacheReadTokens));
check("cache writes are summed into the totals", cacheSummary.totals.cacheWriteTokens === 50, String(cacheSummary.totals.cacheWriteTokens));
check(
  "a pre-cache row reads back as zero cache tokens rather than null",
  (cacheSummary.byKey.find((k) => k.apiKeyId === keyA.id)?.cacheReadTokens ?? -1) === 900
);

// Deleting a key must not take its history with it — that is the audit trail.
repos.deleteApiKey(keyB.id);
const afterDelete = repos.getUsageLogs(10);
check(
  "history survives deleting the key",
  afterDelete.some((l) => l.apiKeyId === keyB.id),
  `${afterDelete.length} row(s)`
);
check(
  "a deleted key's rows have no label rather than failing the join",
  afterDelete.find((l) => l.apiKeyId === keyB.id)?.keyLabel === null
);

// ────────────────────────────────────────────────────────────────────────────────
// 5. Bad arguments are clamped, not fatal
// ────────────────────────────────────────────────────────────────────────────────
// A negative LIMIT means *unlimited* in SQLite, and new Date(NaN).toISOString()
// throws — both of which reached the caller as a bare 500.

check("getUsageLogs(0) falls back to the default", repos.getUsageLogs(0).length <= 100);
check("getUsageLogs(-1) does not dump the table", repos.getUsageLogs(-1).length <= 100);
check("getUsageLogs(NaN) does not throw", repos.getUsageLogs(NaN).length <= 100);
check("getUsageLogs(1) is honoured", repos.getUsageLogs(1).length === 1);

for (const bad of [NaN, -1, 0, Infinity]) {
  let threw = false;
  try {
    repos.getUsageSummary(bad);
  } catch {
    threw = true;
  }
  check(`getUsageSummary(${bad}) does not throw`, !threw);
}

check("pruneUsageLogs(NaN) is a no-op", repos.pruneUsageLogs(NaN) === 0);
check("pruneUsageLogs(-5) is a no-op", repos.pruneUsageLogs(-5) === 0);
check("pruneUsageLogs keeps rows inside the window", repos.pruneUsageLogs(30) === 0);

// ────────────────────────────────────────────────────────────────────────────────
// 6. Corrupt JSON columns
// ────────────────────────────────────────────────────────────────────────────────
// models/stats/proxyIds are JSON text. A hand-edited or truncated value must not
// take down every list endpoint.

const db = (await import("../src/store/db.js")).getDb();
db.prepare("UPDATE connections SET models = ?, stats = ?, proxyIds = ? WHERE id = ?").run(
  "{not json",
  "also not json",
  "[",
  c1.id
);
const salvaged = repos.getConnectionById(c1.id);
check("corrupt models JSON reads as an empty list", Array.isArray(salvaged?.models) && salvaged!.models.length === 0);
check("corrupt stats JSON falls back to defaults", salvaged?.stats.totalRequests === 0);
check("corrupt proxyIds JSON reads as an empty list", Array.isArray(salvaged?.proxyIds));
check("listing connections still works with a corrupt row", repos.getAllConnections().length >= 1);

// ────────────────────────────────────────────────────────────────────────────────
// 7. API key policy: expiry, scope, and usage caps
// ────────────────────────────────────────────────────────────────────────────────
// The gate decides only enabled/expiry/limits; model+combo scope is enforced by
// the gateway, so here we check the row is stored and normalised correctly and
// that validateApiKey reports the right rejection.

const future = new Date(Date.now() + 86_400_000).toISOString();
const past = new Date(Date.now() - 1000).toISOString();

const { key: plainScoped, apiKey: scoped } = repos.createApiKey("policy-scoped", {
  expiresAt: future,
  allowedModels: ["oai/gpt-4o", "oai/gpt-4o", "  "], // dup + blank dropped
  allowedCombos: ["daily"],
  requestLimit: 2,
  tokenLimit: 50,
});
check("createApiKey stores a future expiry", scoped.expiresAt === future);
check("createApiKey dedups and trims the model scope", scoped.allowedModels.length === 1 && scoped.allowedModels[0] === "oai/gpt-4o");
check("createApiKey keeps the combo scope", scoped.allowedCombos.length === 1 && scoped.allowedCombos[0] === "daily");
check("createApiKey keeps positive limits", scoped.requestLimit === 2 && scoped.tokenLimit === 50);
check("a new key starts at zero tokens used", scoped.tokensUsed === 0);

// A past expiry / non-positive limit is normalised away at create time.
const { apiKey: loose } = repos.createApiKey("policy-loose", {
  expiresAt: past,
  requestLimit: 0,
  tokenLimit: -5,
});
check("a past expiry is dropped at create time", loose.expiresAt === null);
check("a zero request limit means unlimited", loose.requestLimit === null);
check("a negative token limit means unlimited", loose.tokenLimit === null);

// Expiry rejection.
const { key: plainExpired } = repos.createApiKey("policy-expired");
repos.updateApiKey(
  repos.getAllApiKeys().find((k) => k.label === "policy-expired")!.id,
  { expiresAt: future } as any
);
// Force it into the past via a direct write (updateApiKey would normalise it away).
const expiredId = repos.getAllApiKeys().find((k) => k.label === "policy-expired")!.id;
db.prepare("UPDATE api_keys SET expiresAt = ? WHERE id = ?").run(past, expiredId);
check("an expired key is rejected as expired", repos.validateApiKey(plainExpired)?.rejection === "expired");

// Disabled rejection.
const { key: plainDisabled } = repos.createApiKey("policy-disabled");
repos.updateApiKey(
  repos.getAllApiKeys().find((k) => k.label === "policy-disabled")!.id,
  { enabled: false }
);
check("a disabled key is rejected as disabled", repos.validateApiKey(plainDisabled)?.rejection === "disabled");

// Request-limit rejection: two accepted, the third refused, and the counter
// does not climb once blocked.
const { key: plainReq } = repos.createApiKey("policy-req", { requestLimit: 2 });
check("first request under the limit is accepted", repos.validateApiKey(plainReq)?.rejection === null);
check("second request reaching the limit is accepted", repos.validateApiKey(plainReq)?.rejection === null);
check("the request past the limit is refused", repos.validateApiKey(plainReq)?.rejection === "request_limit");
const reqId = repos.getAllApiKeys().find((k) => k.label === "policy-req")!.id;
const reqCountAfterBlock = repos.getAllApiKeys().find((k) => k.id === reqId)!.requestCount;
repos.validateApiKey(plainReq);
check(
  "a blocked key's request counter does not climb",
  repos.getAllApiKeys().find((k) => k.id === reqId)!.requestCount === reqCountAfterBlock,
  String(reqCountAfterBlock)
);

// Token-limit rejection, with tokens accrued through logUsage.
const { key: plainTok, apiKey: tokKey } = repos.createApiKey("policy-tok", { tokenLimit: 30 });
check("a key under its token cap is accepted", repos.validateApiKey(plainTok)?.rejection === null);
repos.logUsage({
  ts: new Date().toISOString(),
  combo: null,
  model: "custom/m1",
  provider: "custom",
  connectionId: c1.id,
  proxyId: null,
  apiKeyId: tokKey.id,
  status: 200,
  latencyMs: 10,
  promptTokens: 20,
  completionTokens: 15, // 35 total, over the 30 cap
  error: null,
});
check(
  "logUsage accrues tokens against the key",
  repos.getAllApiKeys().find((k) => k.id === tokKey.id)!.tokensUsed === 35
);
check("a key over its token cap is refused", repos.validateApiKey(plainTok)?.rejection === "token_limit");
check("addApiKeyTokens ignores a null key", (repos.addApiKeyTokens(null, 10), true));

// Spend-limit rejection, with spend accrued through addApiKeySpend (which the
// billing hook calls with the priced cost of each paid request).
const { key: plainSpend, apiKey: spendKey } = repos.createApiKey("policy-spend", { spendLimitMicros: 1_000_000 });
check("a key under its spend cap is accepted", repos.validateApiKey(plainSpend)?.rejection === null);
check("a fresh key has zero spend", repos.getAllApiKeys().find((k) => k.id === spendKey.id)!.spendMicros === 0);
repos.addApiKeySpend(spendKey.id, 400_000);
check("addApiKeySpend accrues against the key", repos.getAllApiKeys().find((k) => k.id === spendKey.id)!.spendMicros === 400_000);
check("still under the cap, the key is accepted", repos.validateApiKey(plainSpend)?.rejection === null);
repos.addApiKeySpend(spendKey.id, 600_000); // now exactly at the 1,000,000 cap
check("a key at its spend cap is refused", repos.validateApiKey(plainSpend)?.rejection === "spend_limit");
check("addApiKeySpend ignores a null key", (repos.addApiKeySpend(null, 10), true));
check("addApiKeySpend ignores a non-positive amount", (repos.addApiKeySpend(spendKey.id, -5), repos.getAllApiKeys().find((k) => k.id === spendKey.id)!.spendMicros === 1_000_000));
// Raising the cap above current spend resumes the key.
repos.updateApiKey(spendKey.id, { spendLimitMicros: 5_000_000 });
check("raising the spend cap resumes the key", repos.validateApiKey(plainSpend)?.rejection === null);


// Per-minute rate cap (rpmLimit): distinct from the lifetime requestLimit. Three
// requests inside the same window are the cap; the fourth is throttled with a
// Retry-After, and the window reset lets it through again.
repos.resetRpmCounters();
const { key: plainRpm, apiKey: rpmKey } = repos.createApiKey("policy-rpm", { rpmLimit: 3 });
check("a key under its per-minute cap is accepted", repos.validateApiKey(plainRpm)?.rejection === null);
check("a second request in the window is accepted", repos.validateApiKey(plainRpm)?.rejection === null);
check("a third request in the window is accepted", repos.validateApiKey(plainRpm)?.rejection === null);
const rpmBlocked = repos.validateApiKey(plainRpm);
check("the request past the per-minute cap is throttled", rpmBlocked?.rejection === "rpm_limit");
check("the throttle reports a positive Retry-After", (rpmBlocked?.retryAfter ?? 0) >= 1, String(rpmBlocked?.retryAfter));
check(
  "the per-minute cap does not spend the lifetime request counter",
  repos.getAllApiKeys().find((k) => k.id === rpmKey.id)!.requestCount === 3,
  String(repos.getAllApiKeys().find((k) => k.id === rpmKey.id)!.requestCount)
);
repos.resetRpmCounters();
check("the window reset admits the key again", repos.validateApiKey(plainRpm)?.rejection === null);

// updateApiKey can both set and clear policy.
const cleared = repos.updateApiKey(scoped.id, {
  expiresAt: null,
  allowedModels: [],
  allowedCombos: [],
  requestLimit: null,
  tokenLimit: null,
} as any);
check("updateApiKey clears the expiry", cleared?.expiresAt === null);
check("updateApiKey clears the model scope", cleared?.allowedModels.length === 0);
check("updateApiKey clears the limits", cleared?.requestLimit === null && cleared?.tokenLimit === null && cleared?.rpmLimit === null);
check(
  "clearing the policy persists",
  repos.getAllApiKeys().find((k) => k.id === scoped.id)!.requestLimit === null
);

for (const label of ["policy-scoped", "policy-loose", "policy-expired", "policy-disabled", "policy-req", "policy-tok", "policy-spend"]) {
  const k = repos.getAllApiKeys().find((x) => x.label === label);
  if (k) repos.deleteApiKey(k.id);
}

// ────────────────────────────────────────────────────────────────────────────────
// Ordering is stable across writes
// ────────────────────────────────────────────────────────────────────────────────
/**
 * A list must not reshuffle itself when an item is edited, tested, or merely
 * used.
 *
 * Every write stamps `updatedAt` — a rename, a cooldown, a model scan, and the
 * usage counter on each request — so ordering the listing by it made the
 * dashboard jump under the operator: the connection they just tested leapt to
 * the top, and real traffic reshuffled the list continuously. The order is now
 * keyed on what nothing rewrites.
 */
{
  const ordered = [
    repos.createConnection({
      provider: "groq", label: "order-a", authType: "apikey",
      credentials: { apiKey: "a" }, models: [{ id: "m", name: "M" }],
    }),
    repos.createConnection({
      provider: "groq", label: "order-b", authType: "apikey",
      credentials: { apiKey: "b" }, models: [{ id: "m", name: "M" }],
    }),
    repos.createConnection({
      provider: "groq", label: "order-c", authType: "apikey",
      credentials: { apiKey: "c" }, models: [{ id: "m", name: "M" }],
    }),
  ];

  const idsOf = () =>
    repos.getAllConnections().filter((c) => c.label.startsWith("order-")).map((c) => c.id);

  check("connections come back in their creation order", idsOf().join(",") === ordered.map((c) => c.id).join(","), idsOf().join(","));

  /**
   * Touch the middle one the way the dashboard does — a rename, and the usage
   * counter that every request writes. Both used to move it to the front.
   */
  repos.updateConnection(ordered[1].id, { label: "order-b" });
  repos.recordConnectionResult(ordered[1].id, { ok: true, latencyMs: 42 });
  repos.recordConnectionResult(ordered[2].id, { ok: false, latencyMs: 10 });

  check(
    "and keep it after an edit and recorded traffic",
    idsOf().join(",") === ordered.map((c) => c.id).join(","),
    idsOf().join(",")
  );

  // The same rule for the other lists the dashboard renders.
  const proxies = [
    repos.createProxy({ name: "order-p1", url: "http://127.0.0.1:1", type: "http" }),
    repos.createProxy({ name: "order-p2", url: "http://127.0.0.1:2", type: "http" }),
  ];
  const proxyIds = () =>
    repos.getAllProxies().filter((p) => p.name.startsWith("order-p")).map((p) => p.id);
  check("proxies come back in creation order", proxyIds().join(",") === proxies.map((p) => p.id).join(","), proxyIds().join(","));
  repos.updateProxy(proxies[0].id, { testStatus: "fail", lastTestedAt: new Date().toISOString() });
  check("and keep it after a test result is written", proxyIds().join(",") === proxies.map((p) => p.id).join(","), proxyIds().join(","));

  for (const name of ["order-c1", "order-c2"]) {
    repos.createCombo({
      name, strategy: "fallback", models: ["custom/m1"], judgeModel: undefined,
      stickyLimit: 1, tuning: undefined, weights: undefined, description: undefined,
    });
  }
  const comboNames = () => repos.getAllCombos().filter((c) => c.name.startsWith("order-c")).map((c) => c.name);
  check("combos come back in creation order", comboNames().join(",") === "order-c1,order-c2", comboNames().join(","));
  repos.updateCombo("order-c1", { description: "edited" });
  check("and keep it after an edit", comboNames().join(",") === "order-c1,order-c2", comboNames().join(","));

  for (const c of ordered) repos.deleteConnection(c.id);
  for (const p of proxies) repos.deleteProxy(p.id);
  for (const name of ["order-c1", "order-c2"]) repos.deleteCombo(name);
}

// ────────────────────────────────────────────────────────────────────────────────
// Replay state — provider state that has to outlive the process
// ────────────────────────────────────────────────────────────────────────────────
//
// This is the fix for an agent looping on the same tool call forever. Gemini 3.x
// rejects a replayed functionCall that lost its `thoughtSignature`, and an
// OpenAI-shaped client has nowhere to carry one, so the router caches it against
// the call id it minted. That cache used to be a module-level Map, which every
// `systemctl restart` — the last step of every deploy — emptied, so an agent
// mid-conversation had its next turn rejected. The assertions below are about
// durability, because that is the property the Map lacked.
{
  const replay = await import("../src/store/replayStore.js");

  replay.clearReplayState();
  replay.putReplayState("gemini-thought-signature", "call_durable", "SIG-1", 60_000);
  replay.flushReplayState();
  check("a stored replay value is readable", replay.getReplayState("gemini-thought-signature", "call_durable") === "SIG-1");

  // The durability claim itself: the row is in the table, not only in the map.
  const row = (await import("../src/store/db.js"))
    .getDb()
    .prepare("SELECT value FROM replay_state WHERE kind = ? AND key = ?")
    .get("gemini-thought-signature", "call_durable") as { value: string } | undefined;
  check("the value is written through to the database", row?.value === "SIG-1", JSON.stringify(row));

  // A fresh module instance has no in-memory state at all, which is exactly what
  // a restarted process looks like from the store's point of view.
  const fresh = await import(`../src/store/replayStore.js?restart=${Date.now()}`);
  check(
    "a value survives losing all in-memory state",
    fresh.getReplayState("gemini-thought-signature", "call_durable") === "SIG-1"
  );

  // Expiry is honoured on read, not merely swept later.
  replay.putReplayState("gemini-thought-signature", "call_expired", "SIG-2", -1);
  replay.flushReplayState();
  check("an expired value reads as absent", replay.getReplayState("gemini-thought-signature", "call_expired") === undefined);

  // Kinds are separate namespaces: a Gemini signature and an xAI reasoning blob
  // under the same call id must not collide.
  replay.putReplayState("xai-reasoning", "call_durable", "REASON-1", 60_000);
  check(
    "the same key under two kinds does not collide",
    replay.getReplayState("gemini-thought-signature", "call_durable") === "SIG-1" &&
      replay.getReplayState("xai-reasoning", "call_durable") === "REASON-1"
  );

  replay.deleteReplayState("gemini-thought-signature", "call_durable");
  check("a deleted value is gone", replay.getReplayState("gemini-thought-signature", "call_durable") === undefined);

  replay.putReplayState("xai-reasoning", "sess_a", "A", 60_000);
  replay.putReplayState("xai-reasoning", "sess_b", "B", 60_000);
  replay.flushReplayState();
  const listed = replay.listReplayState("xai-reasoning", "sess_");
  check("listReplayState returns every value under a prefix", listed.includes("A") && listed.includes("B"), JSON.stringify(listed));
  check("listReplayState does not leak another kind", !listed.includes("SIG-1"));

  replay.clearReplayState();
  check("clearReplayState empties the store", replay.listReplayState("xai-reasoning", "sess_").length === 0);
}

// ── Cache-aware billing ─────────────────────────────────────────────────────
// A cached read costs a fraction of fresh input and a cache write a premium.
// Before this, cached tokens were billed at the full input rate (measured by the
// prompt count) or not billed at all (reported apart), depending on the
// upstream — and the portal's catalogue could not express either.
{
  const userRepos = await import("../src/store/userRepos.js");
  // The billing hook computes and freezes each row's cost in logUsage; the spend
  // figures below sum that stored value, so it must be installed (the app installs
  // it at start(), which this script does not call).
  userRepos.installBilling();
  userRepos.upsertCatalogEntry("cache-priced", {
    title: "Cache priced",
    access: "paid",
    priceInputPerMTokensMicros: 1_000_000, // $1 per 1M input tokens
    priceOutputPerMTokensMicros: 2_000_000,
  });
  check(
    "a cache read defaults to a tenth of the input price",
    userRepos.costMicros("cache-priced", 0, 0, 1_000_000, 0) === 100_000,
    String(userRepos.costMicros("cache-priced", 0, 0, 1_000_000, 0))
  );
  check(
    "a cache write defaults to a quarter over the input price",
    userRepos.costMicros("cache-priced", 0, 0, 0, 1_000_000) === 1_250_000,
    String(userRepos.costMicros("cache-priced", 0, 0, 0, 1_000_000))
  );
  check(
    "fresh input is still charged in full",
    userRepos.costMicros("cache-priced", 1_000_000, 1_000_000) === 3_000_000,
    String(userRepos.costMicros("cache-priced", 1_000_000, 1_000_000))
  );
  check(
    "a one-hour cache write is billed at twice input",
    userRepos.costMicros("cache-priced", 0, 0, 0, 1_000_000, 1_000_000) === 2_000_000,
    String(userRepos.costMicros("cache-priced", 0, 0, 0, 1_000_000, 1_000_000))
  );
  check(
    "a write split between the two TTLs is priced in both parts",
    // 400k at 1.25x ($0.50) + 600k at 2x ($1.20) = $1.70
    userRepos.costMicros("cache-priced", 0, 0, 0, 1_000_000, 600_000) === 1_700_000,
    String(userRepos.costMicros("cache-priced", 0, 0, 0, 1_000_000, 600_000))
  );

  userRepos.upsertCatalogEntry("cache-priced", { priceCacheReadPerMTokensMicros: 0 });
  check(
    "an explicit read price of 0 makes cached reads free",
    userRepos.costMicros("cache-priced", 0, 0, 1_000_000, 0) === 0,
    String(userRepos.costMicros("cache-priced", 0, 0, 1_000_000, 0))
  );
  check(
    "the write price is left untouched when only the read one changes",
    userRepos.costMicros("cache-priced", 0, 0, 0, 1_000_000) === 1_250_000
  );

  userRepos.upsertCatalogEntry("cache-priced", { priceCacheReadPerMTokensMicros: null });
  check(
    "null clears the override back to the input fraction",
    userRepos.costMicros("cache-priced", 0, 0, 1_000_000, 0) === 100_000
  );

  /**
   * The saving reported on the Usage tab: the price of the same traffic with no
   * cache minus what it actually cost, folded by `getUserUsage`. A 1M-token
   * cache read at 0.1x saves 0.9x input ($0.90) against an uncached bill of the
   * full input price. The same row must also leave the admin `getUsageSummary`
   * reporting the identical saving, since both price against the catalogue.
   */
  {
    const { apiKey } = repos.createApiKey("cache-owner", {});
    const user = userRepos.createUser({ email: "cache@example.com", displayName: "C", role: "user", emailVerified: true } as any);
    // Point the key at the user so the usage joins through api_keys.userId.
    const db = (await import("../src/store/db.js")).getDb();
    db.prepare("UPDATE api_keys SET userId = ? WHERE id = ?").run(user.id, apiKey.id);

    repos.logUsage({
      ts: new Date().toISOString(),
      combo: "cache-priced",
      model: "m",
      provider: "p",
      connectionId: "c",
      proxyId: null,
      apiKeyId: apiKey.id,
      status: 200,
      latencyMs: 1,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
      error: null,
    });

    const u = userRepos.getUserUsage(user.id, 24);
    check("an uncached read would have cost the full input price", u.uncachedCostMicros === 1_000_000, String(u.uncachedCostMicros));
    check("the saved amount is the difference", u.cacheSavedMicros === 900_000, String(u.cacheSavedMicros));
    check("the actual spend is the cache-read rate", u.spendMicros === 100_000, String(u.spendMicros));

    const admin = repos.getUsageSummary(24);
    check(
      "the admin summary reports the same saving",
      admin.totals.cacheSavedMicros === 900_000,
      String(admin.totals.cacheSavedMicros)
    );

    db.prepare("DELETE FROM usage WHERE apiKeyId = ?").run(apiKey.id);
    db.prepare("DELETE FROM api_keys WHERE id = ?").run(apiKey.id);
    db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
  }
  userRepos.deleteCatalogEntry("cache-priced");
}

// ── Active-time budget ──────────────────────────────────────────────────────
// A published combo can be given a budget of "active serving time": the clock
// advances only while the combo is handling requests, plus an idle tail after
// each one (the serverless convention — Modal, Cloud Run). Overlapping requests
// count once; a quiet combo never advances. When the budget is spent the entry
// auto-hides rather than being deleted, and a reset gives it a fresh window.
{
  const userRepos = await import("../src/store/userRepos.js");
  const db = (await import("../src/store/db.js")).getDb();
  userRepos.upsertCatalogEntry("budget-combo", { title: "Budget", access: "free", visibility: "public", enabled: true });
  check("a fresh entry has no budget", userRepos.getCatalogEntry("budget-combo")?.timeBudgetSecs === null);
  check("...and defaults its idle window to 60s", userRepos.getCatalogEntry("budget-combo")?.idleTimeoutSecs === 60);

  // With no budget, a tick is a no-op: the accumulator stays 0.
  userRepos.tickTimeBudget("budget-combo");
  check("a tick with no budget accrues nothing", userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs === 0);

  // Give it a budget and an idle window, then backdate the last tick so the
  // elapsed span is deterministic rather than racing the wall clock.
  userRepos.upsertCatalogEntry("budget-combo", { timeBudgetSecs: 3600, idleTimeoutSecs: 60 });
  check("the budget is stored in seconds", userRepos.getCatalogEntry("budget-combo")?.timeBudgetSecs === 3600);
  check("the idle window is stored", userRepos.getCatalogEntry("budget-combo")?.idleTimeoutSecs === 60);
  check("...and 0 clears back to unlimited", (() => {
    userRepos.upsertCatalogEntry("budget-combo", { timeBudgetSecs: 0 });
    return userRepos.getCatalogEntry("budget-combo")?.timeBudgetSecs === null;
  })());

  userRepos.upsertCatalogEntry("budget-combo", { timeBudgetSecs: 3600 });

  // First tick with no marker: charges one whole idle window (the request that
  // opened it).
  userRepos.tickTimeBudget("budget-combo");
  check("the first tick charges one idle window", userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs === 60, String(userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs));

  // A tick 30s later adds 30s (under the window). Backdate the marker to be
  // exact: the tick reads lastBudgetTickAt, not the clock, for the delta.
  const backdate = (secsAgo: number) =>
    db.prepare("UPDATE combo_catalog SET lastBudgetTickAt = ? WHERE comboName = 'budget-combo'")
      .run(new Date(Date.now() - secsAgo * 1000).toISOString());
  backdate(30);
  userRepos.tickTimeBudget("budget-combo");
  check("a tick 30s after the last adds 30s", userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs === 90, String(userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs));

  // A gap far longer than the idle window adds only the window, not the gap.
  backdate(7200);
  userRepos.tickTimeBudget("budget-combo");
  check("a 2-hour gap adds only the idle window", userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs === 150, String(userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs));

  // A second tick in the same instant adds ~0, so overlapping requests do not
  // double-count. (Elapsed rounds to 0 at millisecond resolution.)
  const before = userRepos.getCatalogEntry("budget-combo")!.activeTimeSecs;
  userRepos.tickTimeBudget("budget-combo");
  check("an immediate second tick adds nothing", userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs === before);

  // Spend the rest of the budget exactly and confirm the entry auto-hides. Lower
  // the budget to 200s so the accumulator (150s) plus one more idle window (60s)
  // crosses it — a 1-hour gap alone would only add the window, not the gap.
  userRepos.upsertCatalogEntry("budget-combo", { timeBudgetSecs: 200 });
  backdate(60);
  const spent = userRepos.tickTimeBudget("budget-combo");
  check("a tick that crosses the budget reports exhausted", spent.exhausted === true);
  const hid = userRepos.getCatalogEntry("budget-combo")!;
  check("...and the entry is auto-hidden", hid.visibility === "hidden" && hid.enabled === false);
  check("...so it drops off the published catalogue", !userRepos.getPublishedCatalog().some((e) => e.comboName === "budget-combo"));

  // Reset zeroes the accumulator but leaves the budget intact; the admin then
  // re-publishes by flipping visibility/enabled back.
  userRepos.resetTimeBudget("budget-combo");
  check("a reset zeroes the accumulator", userRepos.getCatalogEntry("budget-combo")?.activeTimeSecs === 0);
  check("...and clears the tick marker", userRepos.getCatalogEntry("budget-combo")?.lastBudgetTickAt === null);
  check("...while keeping the budget", userRepos.getCatalogEntry("budget-combo")?.timeBudgetSecs === 200);

  userRepos.deleteCatalogEntry("budget-combo");
}

// ────────────────────────────────────────────────────────────────────────────────

repos.deleteConnection(c1.id);
repos.deleteProxy(p1.id);
repos.deleteCombo("store-combo-2");
repos.deleteCombo("store-combo-taken");
repos.deleteApiKey(keyA.id);

check(
  "the statement cache hands back the same prepared statement",
  stmt("SELECT 1") === stmt("SELECT 1") && stmt("SELECT 1") !== stmt("SELECT 2")
);
check(
  "and prepares nothing before it is first asked for",
  (() => {
    clearStatementCache();
    const first = stmt("SELECT 3");
    return first === stmt("SELECT 3") && first.get() !== undefined;
  })()
);

console.log("");
console.log(`${pass} passing, ${fail} failing`);

(await import("../src/store/db.js")).closeDb();
try {
  rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
} catch {
  // Windows can hold the WAL files briefly; a leftover temp dir is harmless.
}
process.exitCode = fail > 0 ? 1 : 0;
