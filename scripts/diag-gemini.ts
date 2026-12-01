/**
 * Diagnose a Gemini CLI (Code Assist) failure across *every* signed-in account.
 *
 * A brouter install can hold several Google accounts, and they are not equal: a
 * free-tier account serves only a subset of models, a paid one serves the rest.
 * A model that fails then is usually being sent to the *wrong* account — the
 * free one — not being broken. This script answers three questions at once:
 *
 *  1. For each Gemini account: its tier (`free-tier` / `PRO` / …) and credits.
 *  2. For a given model, on each account, in BOTH the non-streaming path and the
 *     streaming path real clients use: does it answer, and with what error?
 *  3. Whether routing would put that model on an account that can actually serve
 *     it (the resolved target order), so a misroute is visible before a request.
 *
 * Usage, on the server, from the project root:
 *
 *   npx tsx scripts/diag-gemini.ts                     # all accounts, gemini-4-hydrogen-high
 *   npx tsx scripts/diag-gemini.ts gemini-4-hydrogen-high
 *   npx tsx scripts/diag-gemini.ts --all-models         # sweep every id on account #1
 *
 * It never falls back and never writes: each call is one request to the traffic
 * host with the connection's own credentials, so the answer is exactly what real
 * use sees from that account.
 */
import { getAllConnections } from "../src/store/repos.js";
import { ensureFreshConnection } from "../src/oauth/refresh.js";
import { getExecutor } from "../src/executors/index.js";
import { resolveProxyConfig } from "../src/net/resolveProxy.js";
import { translateRequest } from "../src/translate/index.js";
import { proxyFetch } from "../src/net/proxyFetch.js";
import { resolveDirectAll } from "../src/strategies/resolve.js";

const UA = "antigravity/hub/2.35.2 (aidev_client; os_type=darwin; arch=arm64; cl=1029311855)";
const args = process.argv.slice(2);
const allModels = args.includes("--all-models");
const model = args.find((a) => !a.startsWith("--")) || "gemini-4-hydrogen-high";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const accounts = getAllConnections().filter((c) => c.provider === "geminicli");
if (accounts.length === 0) {
  console.error("\nNo geminicli connection in this DATA_DIR — run this on the server that has the account signed in.\n");
  process.exit(1);
}

const executor = getExecutor("geminicli");

/** One account's tier and credit state, read from loadCodeAssist. */
async function tierOf(fresh: any): Promise<string> {
  const proxyConfig = resolveProxyConfig(fresh);
  try {
    const res = await proxyFetch(
      "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${fresh.credentials.accessToken}`, "Content-Type": "application/json", "User-Agent": UA },
        body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );
    const text = await res.text();
    const p = JSON.parse(text);
    const current = p?.currentTier?.id ?? "(none)";
    const paid = p?.paidTier?.id ?? "(none)";
    const credits = Array.isArray(p?.paidTier?.availableCredits) ? p.paidTier.availableCredits : [];
    const one = credits.find((c: any) => String(c?.creditType).toUpperCase() === "GOOGLE_ONE_AI");
    const credit = one ? `credits=${one.creditAmount} (min ${one.minimumCreditAmountForUsage ?? 0})` : "no-credits";
    return `tier=${current} paid=${paid} ${credit}`;
  } catch (e: any) {
    return `loadCodeAssist failed: ${e?.message ?? e}`;
  }
}

/** What one request returned, in a word and the raw detail. */
function classify(status: number, body: string): string {
  if (status === 200) return "200 OK";
  let reason = "";
  try {
    const details = JSON.parse(body)?.error?.details ?? [];
    const info = details.find((d: any) => typeof d?.reason === "string");
    reason = info ? String(info.reason) : "";
  } catch {
    /* non-JSON */
  }
  const tag = status === 503 ? "503 no-capacity" : status === 404 ? "404 unavailable" : `${status}${reason ? " " + reason : ""}`;
  return `${tag}  ${body.slice(0, 140).replace(/\s+/g, " ")}`;
}

/** Probe one model one way (stream or not), attempting a few times when it 429s. */
async function probe(fresh: any, m: string, stream: boolean): Promise<{ status: number; body: string }> {
  const proxyConfig = resolveProxyConfig(fresh);
  const body = translateRequest(
    { model: m, messages: [{ role: "user", content: "Say OK" }], stream },
    "openai",
    executor.formatFor(m)
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await executor.execute(m, body, fresh.credentials, proxyConfig, fresh.baseUrl);
    const text = await response.text();
    // A sub-second per-model 429 clears on its own — retry, do not report it as
    // a refusal. Anything else is the account's real answer.
    if (response.status !== 429) return { status: response.status, body: text };
    if (attempt < 2) await sleep(1200);
    else return { status: response.status, body: text };
  }
  return { status: 0, body: "" };
}

console.log(`\nModels: ${allModels ? "(sweep account #1)" : model}`);
console.log(`Accounts: ${accounts.length}\n`);

for (const [i, connection] of accounts.entries()) {
  const fresh = await ensureFreshConnection(connection);
  console.log(`── Account ${i + 1}/${accounts.length}: ${connection.id} (${connection.label})`);
  console.log(`   ${await tierOf(fresh)}`);

  const ids = allModels ? connection.models.map((m) => m.id) : [model];
  for (const id of ids) {
    const plain = await probe(fresh, id, false);
    const streaming = await probe(fresh, id, true);
    console.log(`   ${id}`);
    console.log(`      non-stream: ${classify(plain.status, plain.body)}`);
    console.log(`      stream:     ${classify(streaming.status, streaming.body)}`);
    if (!allModels) await sleep(1200);
  }

  // Routing: which account(s) would a direct `geminicli/<model>` request go to?
  if (!allModels) {
    try {
      const targets = resolveDirectAll("geminicli", model);
      const order = targets.map((t) => `${t.connection.label}(${t.connection.id})`);
      console.log(`   → routing for "${model}": ${order.length ? order.join(" , ") : "(no target — model disabled on every account)"}`);
      console.log(`     this account is ${order[0]?.includes(connection.id) ? "FIRST" : "not first"} in that order`);
    } catch (e: any) {
      console.log(`   → routing resolve failed: ${e?.message ?? e}`);
    }
  }
  console.log("");
}

const { closeDb } = await import("../src/store/db.js");
closeDb();
