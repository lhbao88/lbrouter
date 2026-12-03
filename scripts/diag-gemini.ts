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
const bisect = args.includes("--bisect");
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

/**
 * A request shaped like real agent traffic, not the "Say OK" toy.
 *
 * The dashboard's failing rows come from a Claude Code client — a long system
 * prompt, tool declarations and a multi-turn tool exchange — which is a very
 * different payload from a one-line prompt. A Code Assist 429 that appears only
 * on that shape (a tool-heavy body, a large thinking budget) is invisible to a
 * trivial probe, so this builds the same kind of body through the router's own
 * translation and sends it on the same streaming path.
 */
function realisticRequest(m: string, stream: boolean): any {
  const tools = [
    { type: "function", function: { name: "read_file", description: "Read a file from disk", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
    { type: "function", function: { name: "edit_file", description: "Edit a file", parameters: { type: "object", properties: { path: { type: "string" }, contents: { type: "string" } }, required: ["path", "contents"] } } },
  ];
  // Claude Code sends a large output budget and a long system prompt; a per-request
  // token ceiling on the account is exactly the kind of thing that 429s only a
  // real body, so reproduce both here rather than with a small toy request.
  const bigSystem =
    "You are Claude Code, Anthropic's official CLI for coding tasks. " +
    "You are an interactive agent that helps the user with software engineering. ".repeat(40);
  return {
    model: m,
    stream,
    max_tokens: 32000,
    temperature: 1,
    system: bigSystem,
    messages: [
      { role: "user", content: "Read src/index.ts and summarize what the server does in three sentences." },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"src/index.ts"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "import { start } from './server';\nstart();" },
      { role: "user", content: "Now and only now, answer the summarization directly." },
    ],
    tools,
  };
}

/**
 * A request in Anthropic Messages shape — what Claude Code actually sends.
 *
 * The failing Usage rows come from Claude Code on `/v1/messages`, which the
 * router translates through `fromClaudeRequest`, a *different* path from the
 * OpenAI one (`fromOpenAI`) the other probes use. A body that only that path
 * produces — a `thinking` block, Claude tool schemas — can be refused where the
 * OpenAI-shaped one is not, so this reproduces the exact shape a Claude client
 * submits.
 */
function claudeShapedRequest(m: string, stream: boolean): any {
  return {
    model: m,
    stream,
    max_tokens: 32000,
    system: [
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for coding tasks. " + "You help with software engineering, reading and editing files. ".repeat(40) },
    ],
    tools: [
      { name: "Read", description: "Read a file", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
      { name: "Edit", description: "Edit a file", input_schema: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["file_path", "old_string", "new_string"] } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "What does src/index.ts do? Be brief." }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "src/index.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "import { start } from './server';\nstart();" }] },
      { role: "user", content: [{ type: "text", text: "Now answer directly." }] },
    ],
  };
}

/** Probe one model one way (stream or not), attempting a few times when it 429s. */
async function probe(
  fresh: any,
  m: string,
  stream: boolean,
  realistic = false,
  claudeShape = false
): Promise<{ status: number; body: string }> {
  const proxyConfig = resolveProxyConfig(fresh);
  const body = translateRequest(
    claudeShape
      ? claudeShapedRequest(m, stream)
      : realistic
      ? realisticRequest(m, stream)
      : { model: m, messages: [{ role: "user", content: "Say OK" }], stream },
    // The Claude shape comes in as an Anthropic request and is translated by a
    // different inbound path than the OpenAI one — that difference is the point.
    claudeShape ? "claude" : "openai",
    executor.formatFor(m)
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    // A hard ceiling on the whole attempt as a backstop: `execute` already bounds
    // the wait for the first byte, and `readBriefBody` never drains a stream, but
    // one stuck socket must not freeze the run.
    const timed = await Promise.race([
      (async () => {
        const response = await executor.execute(m, body, fresh.credentials, proxyConfig, fresh.baseUrl);
        return { status: response.status, body: await readBriefBody(response) };
      })(),
      sleep(20_000).then(() => ({ status: -2, body: "timed out after 20s" })),
    ]);
    const text = timed.body;
    const status = timed.status;
    // A sub-second per-model 429 clears on its own — retry, do not report it as
    // a refusal. Anything else is the account's real answer.
    if (status !== 429) return { status, body: text };
    if (attempt < 2) await sleep(1200);
    else return { status, body: text };
  }
  return { status: 0, body: "" };
}

/**
 * Read only enough of a response to classify it — never drain a stream.
 *
 * A streaming reply from a thinking model can run for minutes; `.text()` waits
 * for the whole body and then the script hangs on account 1. An error body is
 * small and worth reading; a 2xx stream is answered by its status alone, so its
 * connection is cancelled after a bounded prefix.
 */
async function readBriefBody(response: Response): Promise<string> {
  if (response.status !== 200) {
    // An error body is short — read it whole, but bound it.
    return (await response.text().catch(() => "")).slice(0, 400);
  }
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const { value } = await Promise.race([
    reader.read(),
    sleep(4000).then(() => ({ value: undefined }) as any),
  ]);
  reader.cancel().catch(() => {});
  return value ? new TextDecoder().decode(value).slice(0, 200) : "";
}

console.log(`\nModels: ${allModels ? "(sweep account #1)" : model}`);
console.log(`Accounts: ${accounts.length}\n`);

/**
 * Bisect which part of the body triggers the 429.
 *
 * "Say OK" answers 200 while the agent body 429s on the *same* account — so one
 * field of the body is the trigger. Each case changes exactly one dimension from
 * the 200 baseline and is sent on the streaming path, so the first case that
 * flips to 429 names the cause. Run as account #1 only.
 */
if (bisect) {
  const proAccount = await (async () => {
    for (const c of accounts) {
      const f = await ensureFreshConnection(c);
      const t = await tierOf(f);
      if (!/free-tier/.test(t) || /g1-pro|paid=(?!free)/.test(t)) return f;
    }
    return ensureFreshConnection(accounts[0]);
  })();
  const pc = resolveProxyConfig(proAccount);
  const fmt = executor.formatFor(model);
  const send = async (label: string, payload: any) => {
    const body = translateRequest(payload, "openai", fmt);
    const r = await executor.execute(model, body, proAccount.credentials, pc, proAccount.baseUrl);
    const txt = await readBriefBody(r);
    console.log(`   ${r.status === 200 ? "200 OK " : String(r.status).padEnd(6)} ${label}${r.status === 200 ? "" : "  " + txt.slice(0, 100)}`);
    await sleep(1200);
    return r.status;
  };
  const bigSystem = "You are Claude Code, Anthropic's official CLI for coding tasks. ".repeat(40);
  // The same ~2k *size*, but innocuous, non-repetitive content — isolates size
  // from what the text says. A password-style filler has no abuse-shaped phrase
  // and little repetition an entropy/duplicate classifier could pin.
  const benignBig =
    "This assistant helps with software engineering tasks, reading source files, " +
    "explaining how components fit together, and proposing careful edits. " +
    "It answers concisely, asks when a request is ambiguous, and never invents file contents. ".repeat(15) +
    Array.from({ length: 60 }, (_, i) => `Section ${i}: prefers small, reviewable changes.`).join(" ");
  const tools = [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
  const userMsg = [{ role: "user", content: "What does src/index.ts do? Be brief." }];

  console.log(`Bisecting on ${proAccount.label} (${await tierOf(proAccount)})\n`);
  await send("baseline: Say OK, stream", { model, stream: true, messages: [{ role: "user", content: "Say OK" }] });
  // ── system prompt: size vs content ──────────────────────────────────────────
  await send("system: 'You are Claude Code…' ×1 (short, flagged phrase)", { model, stream: true, system: "You are Claude Code, Anthropic's official CLI for coding tasks.", messages: userMsg });
  await send("system: 'You are Claude Code…' ×40 (big + repetitive)", { model, stream: true, system: bigSystem, messages: userMsg });
  await send("system: benign ~2k, non-repetitive", { model, stream: true, system: benignBig, messages: userMsg });
  await send("system: benign ~8k (size only)", { model, stream: true, system: benignBig.repeat(4), messages: userMsg });
  await send("system: benign ~30k (size only)", { model, stream: true, system: benignBig.repeat(15), messages: userMsg });
  const { closeDb } = await import("../src/store/db.js");
  closeDb();
  process.exit(0);
}

for (const [i, connection] of accounts.entries()) {
  const fresh = await ensureFreshConnection(connection);
  const freshNow = getAllConnections().find((c) => c.id === connection.id) ?? fresh;
  console.log(`── Account ${i + 1}/${accounts.length}: ${connection.id} (${connection.label})`);
  console.log(`   ${await tierOf(fresh)}`);
  // A parked account is why a real request would skip it — printed here so the
  // state is visible, not inferred. Also its last recorded error.
  const cool = freshNow.cooldownUntil;
  const coolLeft = cool ? Math.round((new Date(cool).getTime() - Date.now()) / 1000) : 0;
  console.log(
    `   cooldown: ${cool ? `${cool} (${coolLeft > 0 ? `${coolLeft}s left` : "expired"})` : "none"}` +
      (freshNow.lastError ? `  lastError: ${String(freshNow.lastError).slice(0, 120)}` : "")
  );

  const ids = allModels ? connection.models.map((m) => m.id) : [model];
  for (const id of ids) {
    // Name each step before awaiting it, so a slow reply is visible and a hang is
    // not mistaken for "the script stopped".
    console.log(`   ${id}`);
    process.stdout.write("      non-stream (Say OK):     … ");
    const plain = await probe(fresh, id, false);
    console.log(classify(plain.status, plain.body));
    process.stdout.write("      stream     (Say OK):     … ");
    const streaming = await probe(fresh, id, true);
    console.log(classify(streaming.status, streaming.body));
    process.stdout.write("      stream     (agent body): … ");
    const realistic = await probe(fresh, id, true, true);
    console.log(classify(realistic.status, realistic.body));
    process.stdout.write("      stream     (Claude Code): … ");
    const claude = await probe(fresh, id, true, false, true);
    console.log(classify(claude.status, claude.body));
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
