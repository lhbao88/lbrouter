/**
 * Print the *reason* behind a Gemini CLI 429, and the account's credit state.
 *
 * Run this ON the server (it uses the live DATA_DIR and the stored connection),
 * from the project root, after `npm run build`:
 *
 *   npx tsx scripts/diag-gemini.ts gemini-3-flash
 *
 * A bare `429 RESOURCE_EXHAUSTED` ("Resource has been exhausted (e.g. check
 * quota)") is the same four-word message whatever caused it — the difference is
 * only in `error.details[].reason`:
 *
 *   RATE_LIMIT_EXCEEDED         a per-model / per-minute limit; clears shortly.
 *   QUOTA_EXHAUSTED             a hard allowance cap for the period.
 *   INSUFFICIENT_G1_CREDITS_BALANCE  subscription credits used up.
 *
 * and in whether the account even has Google One AI credits to draw
 * (`loadCodeAssist` → `paidTier.availableCredits`). This script performs the real
 * request the router makes — same host, same `enabledCreditTypes`, same
 * translation — and prints the raw 429 body plus the credit read, so the next
 * step is chosen from evidence instead of guessed.
 *
 * It never falls back to another host: the request is one POST to the traffic
 * host, so the answer is exactly what real use sees.
 */
import { getAllConnections } from "../src/store/repos.js";
import { ensureFreshConnection } from "../src/oauth/refresh.js";
import { getExecutor } from "../src/executors/index.js";
import { resolveProxyConfig } from "../src/net/resolveProxy.js";
import { translateRequest } from "../src/translate/index.js";
import { proxyFetch } from "../src/net/proxyFetch.js";

const model = process.argv[2] || "gemini-3-flash";

function fail(message: string): never {
  console.error(`\n${message}\n`);
  process.exit(1);
}

const connection = getAllConnections().find((c) => c.provider === "geminicli");
if (!connection) fail("No geminicli connection in this DATA_DIR — run this on the server that has the account signed in.");

console.log(`Using connection ${connection.id} (${connection.label})`);
console.log(`Model: ${model}\n`);

const fresh = await ensureFreshConnection(connection);
const executor = getExecutor("geminicli");
const proxyConfig = resolveProxyConfig(fresh);

// ── 1. The credit read the reference uses (loadCodeAssist → paidTier) ──────────
try {
  const res = await proxyFetch(
    "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fresh.credentials.accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": "antigravity/hub/2.35.2 (aidev_client; os_type=darwin; arch=arm64; cl=1029311855)",
      },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      signal: AbortSignal.timeout(30_000),
    },
    proxyConfig
  );
  const text = await res.text();
  console.log(`── loadCodeAssist: HTTP ${res.status}`);
  try {
    const payload = JSON.parse(text);
    const credits = payload?.paidTier?.availableCredits;
    console.log(`   currentTier: ${payload?.currentTier?.id ?? "(none)"}`);
    console.log(`   paidTier:    ${payload?.paidTier?.id ?? "(none)"}`);
    if (Array.isArray(credits) && credits.length) {
      for (const c of credits) {
        console.log(
          `   credit ${c?.creditType}: amount=${c?.creditAmount} min=${c?.minimumCreditAmountForUsage}`
        );
      }
    } else {
      console.log("   availableCredits: (none — no Google One AI credits on this account)");
    }
    console.log(`   cloudaicompanionProject: ${payload?.cloudaicompanionProject ?? fresh.credentials.providerSpecificData?.projectId ?? "(none)"}`);
  } catch {
    console.log(`   body: ${text.slice(0, 300)}`);
  }
} catch (e: any) {
  console.log(`── loadCodeAssist failed: ${e?.message ?? e}`);
}

// ── 2. Every model on the connection: which actually answer? ───────────────────
/**
 * What a status means for *this* account, per model — three things that look
 * alike from the outside and are not:
 *
 *  200  the account serves this model.
 *  503  "No capacity available for model X" — a *transient* server-side capacity
 *       shortage, not the account. It is worth retrying; it says nothing about
 *       entitlement. (gemini-3-flash answered 200 a moment earlier and 503 here.)
 *  404  "Requested entity was not found" — the id is not available to this
 *       project at all (a codename the account is not rolled into, a retired id).
 *  429  capacity per model, resetting in well under a second — see below.
 *
 * The probe is paced, because these limits are per model and sub-second: a
 * back-to-back sweep of every id trips its own 429s and reports working models
 * as exhausted. Two spaced passes take a model as *served* if either pass says
 * 200, and only report an id as unavailable when it is consistently 404/429.
 */
const ids = connection.models.map((m) => m.id);
const PASSES = 2;
const GAP_MS = 1500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const probeFor = (m: string) =>
  translateRequest(
    { model: m, messages: [{ role: "user", content: "Say OK" }], stream: false },
    "openai",
    executor.formatFor(m)
  );

type Verdict = { status: number; reason: string; reset?: string };
async function probe(m: string): Promise<Verdict> {
  try {
    const response = await executor.execute(m, probeFor(m), fresh.credentials, proxyConfig, fresh.baseUrl);
    const body = await response.text();
    let reason = "";
    let reset = "";
    try {
      const details = JSON.parse(body)?.error?.details ?? [];
      const info = details.find((d: any) => typeof d?.reason === "string");
      reason = info ? String(info.reason) : "";
      const md = details.find((d: any) => d?.metadata?.quotaResetDelay);
      reset = md ? ` resets in ${md.metadata.quotaResetDelay}` : "";
    } catch {
      /* non-JSON */
    }
    return { status: response.status, reason, reset };
  } catch (e: any) {
    return { status: -1, reason: String(e?.message ?? e) };
  }
}

console.log(`\n── probing ${ids.length} models, ${PASSES} spaced passes (${GAP_MS}ms apart)`);
const served: string[] = [];
const noCapacity: string[] = [];
const unavailable: string[] = [];
const rateLimited: string[] = [];
for (let pass = 0; pass < PASSES; pass++) {
  for (const id of ids) {
    if (pass > 0 && served.includes(id)) continue; // already proven
    const v = await probe(id);
    if (v.status === 200) served.push(id);
    else if (v.status === 503) noCapacity.push(id);
    else if (v.status === 404) unavailable.push(id);
    else if (v.status === 429) rateLimited.push(id);
    await sleep(GAP_MS);
  }
}

const unique = (a: string[]) => [...new Set(a)];
console.log("\n── result");
console.log(`  SERVED (200):        ${unique(served).join(", ") || "(none)"}`);
console.log(`  NO CAPACITY (503):   ${unique(noCapacity).filter((m) => !served.includes(m)).join(", ") || "(none)"}  ← retry, not an account limit`);
console.log(`  RATE-LIMITED (429):  ${unique(rateLimited).filter((m) => !served.includes(m)).join(", ") || "(none)"}  ← per-model, resets in <1s`);
console.log(`  UNAVAILABLE (404):   ${unique(unavailable).join(", ") || "(none)"}  ← id not available to this project`);

// ── 3. The next model you named, with its raw 429 details ──────────────────────
const nextModel = process.argv[3];
if (nextModel) {
  console.log(`\n── raw 429 details for ${nextModel}`);
  try {
    const response = await executor.execute(nextModel, probeFor(nextModel), fresh.credentials, proxyConfig, fresh.baseUrl);
    const body = await response.text();
    console.log(`   HTTP ${response.status}`);
    try {
      const details = JSON.parse(body)?.error?.details ?? [];
      console.log(`   ${JSON.stringify(details, null, 2).slice(0, 1500)}`);
    } catch {
      console.log(`   ${body.slice(0, 600)}`);
    }
  } catch (e: any) {
    console.log(`   request failed: ${e?.message ?? e}`);
  }
}

const { closeDb } = await import("../src/store/db.js");
closeDb();
