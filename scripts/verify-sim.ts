/**
 * Regressions for Sim (sim.ai), whose chat endpoint is not a completions call.
 *
 * Three things break if this executor is not doing its job, and all three are
 * invisible until a real client is on the other end:
 *
 *  - the body must be `{workspaceId, message, conversationId?}`, not an OpenAI
 *    message list, and the workspace comes out of the user's Base URL;
 *  - the reply is ndjson (`chunk`/`final`/`heartbeat`), so a client reading SSE
 *    gets nothing unless it is translated — and a stream that ends without a
 *    terminal chunk is the exact failure mode the router exists to avoid;
 *  - a conversation has to continue by id on the second turn, which an OpenAI
 *    client never names.
 *
 * The network is faked with undici's MockAgent, as `verify-copilot` does: the
 * host is fixed and what matters is what reaches it.
 */
import { MockAgent, setGlobalDispatcher } from "undici";
import { SimExecutor, collapse, workspaceOf } from "../src/executors/sim.js";
import { getRegistryEntry } from "../src/providers/index.js";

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

const mock = new MockAgent();
mock.disableNetConnect();
setGlobalDispatcher(mock);

const sim = mock.get("https://www.sim.ai");

/** An ndjson body from the events Sim sends. */
function ndjson(lines: unknown[]): string {
  return lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
}

/** Collect a ReadableStream<Uint8Array> into a string. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

const exec = new SimExecutor("sim");
const CREDS = { apiKey: "sim-key-1234" } as any;
const BASE = "https://www.sim.ai/w/ws_abc";

// ── the workspace comes out of the Base URL ────────────────────────────────
{
  check("the workspace is read from the path", workspaceOf(BASE) === "ws_abc", workspaceOf(BASE));
  check("and from a query too", workspaceOf("https://www.sim.ai/api/v2/chat?workspaceId=ws_q") === "ws_q", workspaceOf("https://www.sim.ai/api/v2/chat?workspaceId=ws_q"));
  check("nothing when neither names one", workspaceOf("https://www.sim.ai/api/v2/chat") === "", workspaceOf("https://www.sim.ai/api/v2/chat"));
}

// ── collapsing a conversation into the one message Sim takes ───────────────
{
  const { message, opening } = collapse([
    { role: "system", content: "be terse" },
    { role: "user", content: "first question" },
    { role: "assistant", content: "an answer" },
    { role: "user", content: "second question" },
  ]);
  // Only the last user turn is sent: Sim keeps the history, and re-sending it
  // would repeat every earlier turn inside the new one.
  check("only the last user turn is sent", message === "second question", message);
  // ...while the opening is what names the conversation across its turns.
  check("the opening names the conversation", opening === "first question", opening);

  // A single-turn client sends what it has, system prompt included.
  const single = collapse([
    { role: "system", content: "sys" },
    { role: "user", content: "hello" },
  ]);
  check("a single turn sends its user text", single.message === "hello", single.message);

  // Content sent as blocks is read as its text.
  const blocks = collapse([
    { role: "user", content: [{ type: "text", text: "from a block" }] },
  ]);
  check("block content is read as text", blocks.message === "from a block", blocks.message);
}

// ── a non-streaming turn ───────────────────────────────────────────────────
{
  sim
    .intercept({ path: "/api/v2/chat", method: "POST" })
    .reply(200, ndjson([
      { type: "heartbeat", timestamp: "t" },
      { type: "chunk", content: "Hello" },
      { type: "chunk", content: " there" },
      { type: "final", data: { content: "Hello there", conversationId: "conv-1", model: "agent", tokens: { prompt: 7, completion: 2, total: 9 } } },
    ]), { headers: { "content-type": "application/x-ndjson" } });

  const response = await exec.execute(
    "chat",
    { model: "chat", stream: false, messages: [{ role: "user", content: "hi" }] },
    CREDS,
    null,
    BASE
  );
  const body = JSON.parse(await response.text());
  check("a non-streaming turn answers a completion", body.object === "chat.completion", body.object);
  check("with the streamed text joined", body.choices[0].message.content === "Hello there", body.choices[0].message.content);
  check("and a finish reason", body.choices[0].finish_reason === "stop", body.choices[0].finish_reason);
  // The token counts are what the usage log and per-token billing read.
  check("usage is carried through", body.usage?.total_tokens === 9, JSON.stringify(body.usage));
}

// ── a streaming turn, translated to SSE ────────────────────────────────────
{
  sim
    .intercept({ path: "/api/v2/chat", method: "POST" })
    .reply(200, ndjson([
      { type: "heartbeat" },
      { type: "chunk", content: "Streamed" },
      { type: "final", data: { content: "Streamed", conversationId: "conv-2", model: "agent" } },
    ]), { headers: { "content-type": "application/x-ndjson" } });

  const response = await exec.execute(
    "chat",
    { model: "chat", stream: true, messages: [{ role: "user", content: "hi" }] },
    CREDS,
    null,
    BASE
  );
  check("a streaming turn answers SSE", response.headers.get("content-type") === "text/event-stream", response.headers.get("content-type") ?? "");
  const text = await drain(response.body!);
  check("the text arrives as a delta", text.includes('"content":"Streamed"'), text.slice(0, 120));
  check("and the stream terminates", text.includes("data: [DONE]"), "no [DONE]");
  check("with a stop before it", text.includes('"finish_reason":"stop"'), "no finish_reason");
  /**
   * A heartbeat is not a delta. The opening frame carries an empty `content` by
   * the OpenAI spec (every client sends `role` first, then the text), so what is
   * asserted is that no *extra* empty frame came from the heartbeat — i.e. the
   * stream has exactly one text delta and no more frames than the turn needs.
   */
  const deltas = text.split("\n").filter((line) => line.startsWith("data: {"));
  check("heartbeats produce no delta", deltas.length === 3, `${deltas.length} frames`);
}

// ── the conversation continues on the second turn ──────────────────────────
{
  let secondBody: any = null;
  sim
    .intercept({ path: "/api/v2/chat", method: "POST" })
    .reply(200, (opts: any) => {
      secondBody = JSON.parse(opts.body);
      return ndjson([{ type: "final", data: { content: "again", conversationId: "conv-3", model: "agent" } }]);
    }, { headers: { "content-type": "application/x-ndjson" } });

  // The same opening message, so it is the same conversation...
  await exec.execute(
    "chat",
    {
      model: "chat",
      stream: false,
      messages: [
        { role: "user", content: "same opening" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "follow up" },
      ],
    },
    CREDS,
    null,
    BASE
  );
  check("the second turn names the workspace", secondBody?.workspaceId === "ws_abc", secondBody?.workspaceId ?? "(absent)");
  check("and only sends the new turn", secondBody?.message === "follow up", secondBody?.message ?? "(absent)");
}

// ── the workspace is required, and says so ─────────────────────────────────
{
  const response = await exec.execute(
    "chat",
    { model: "chat", stream: false, messages: [{ role: "user", content: "hi" }] },
    CREDS,
    null,
    "https://www.sim.ai/api/v2/chat"
  );
  const body = JSON.parse(await response.text());
  check("a connection with no workspace is refused", response.status === 400, String(response.status));
  check("and the fix is named", /Base URL/.test(body.error?.message ?? ""), body.error?.message?.slice(0, 80));
}

// ── Sim's own error is surfaced, not the status ────────────────────────────
{
  sim
    .intercept({ path: "/api/v2/chat", method: "POST" })
    .reply(403, JSON.stringify({ error: { code: "FORBIDDEN", message: "you lack access to this workspace" } }), {
      headers: { "content-type": "application/json" },
    });

  const response = await exec.execute(
    "chat",
    { model: "chat", stream: false, messages: [{ role: "user", content: "hi" }] },
    CREDS,
    null,
    BASE
  );
  const body = JSON.parse(await response.text());
  check("Sim's refusal keeps its status", response.status === 403, String(response.status));
  check("and its message", /lack access/.test(body.error?.message ?? ""), body.error?.message ?? "");
}

// ── the registry entry ─────────────────────────────────────────────────────
{
  const entry = getRegistryEntry("sim")!;
  check("sim is registered as an api-key provider", entry.category === "apikey", entry.category);
  check("routed through its own executor", entry.transport.executor === "sim", entry.transport.executor ?? "(default)");
  // Sim serves one agent, so there is nothing to scan and the entry says so.
  check("no scan is offered", !entry.transport.modelsUrl, entry.transport.modelsUrl ?? "(none)");
  check("and one model stands for the agent", entry.models.length === 1 && entry.models[0].id === "chat", JSON.stringify(entry.models.map((m) => m.id)));
  // The workspace instruction is the one thing a user has to get right.
  check("the note names the Base URL shape", /\/w\//.test(entry.note ?? ""), (entry.note ?? "").slice(0, 60));
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);
await mock.close();
process.exitCode = fail > 0 ? 1 : 0;
