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

// ── 2. The real generate call, exactly as routing sends it ─────────────────────
const probe = translateRequest(
  { model, messages: [{ role: "user", content: "Say OK" }], stream: false },
  "openai",
  executor.formatFor(model)
);

console.log("\n── generateContent (same envelope as real use, enabledCreditTypes included)");
try {
  const response = await executor.execute(model, probe, fresh.credentials, proxyConfig, fresh.baseUrl);
  const body = await response.text();
  console.log(`   HTTP ${response.status}`);
  console.log(`   request body sent: ${JSON.stringify(probe).slice(0, 400)}`);
  console.log(`   response: ${body.slice(0, 600)}`);
  if (response.status === 429) {
    try {
      const json = JSON.parse(body);
      const details = json?.error?.details ?? [];
      console.log("\n   ── 429 details (the actual reason):");
      console.log(`   ${JSON.stringify(details, null, 2).slice(0, 1200)}`);
    } catch {
      /* non-JSON */
    }
  }
} catch (e: any) {
  console.log(`   request failed: ${e?.message ?? e}`);
}

const { closeDb } = await import("../src/store/db.js");
closeDb();
