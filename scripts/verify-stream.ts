/**
 * Regressions for the streaming layer: SSE framing, per-provider transforms,
 * and the token accounting that only exists once a stream ends.
 *
 * Streaming is how chat clients actually talk to this router, and none of it
 * was covered — the parser dropped events on CRLF input and Gemini streaming
 * could not work at all.
 *
 * Runs against a throwaway database. Most of this file is pure transformer
 * tests, but the last block drives the real request path through
 * `executeFallback`, which logs usage — and it calls `clearUsageLogs()` to
 * start from a known state. Without a `DATA_DIR` of its own that emptied the
 * operator's real usage log on every run; see the note on the assignment below.
 */
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A private data directory, set before any `src` import.
 *
 * `config.ts` resolves DATA_DIR at module load, so this has to come first — and
 * it has to exist at all: this script reaches `clearUsageLogs()` and
 * `createConnection()`, both of which write where the *running* deployment
 * points. Run directly (`npx tsx scripts/verify-stream.ts`) it therefore wiped
 * the live `~/.brouter/brouter.sqlite` usage table. `verify-all.ts` passes a
 * temp DATA_DIR to every child, so `npm test` was never affected; only the
 * direct invocation — the one a developer reaches for while iterating — was.
 */
const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-stream-"));
process.env.DATA_DIR = TEMP_DATA_DIR;

const { parseSSE, transformClaudeStream, transformGeminiStream, transformOpenAIToClaudeStream, transformOpenAIToResponsesStream, transformResponsesStream, passOpenAIStream, assembleCompletion } = await import("../src/translate/stream.js");
const { getExecutor } = await import("../src/executors/index.js");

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

function sse(text: string): Response {
  return new Response(new TextEncoder().encode(text), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

/** Pull the delta text a client would reassemble from OpenAI-shaped chunks. */
function assemble(chunks: string[]): string {
  return chunks
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
    .map((l) => {
      try { return JSON.parse(l.slice(5).trim())?.choices?.[0]?.delta?.content ?? ""; } catch { return ""; }
    })
    .join("");
}

const publicResponses = await collect(transformOpenAIToResponsesStream(
  sse(
    'data: {"id":"chat_1","model":"vision-model","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"},"finish_reason":null}]}\n\n' +
    'data: {"id":"chat_1","model":"vision-model","choices":[{"index":0,"delta":{"content":" world"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n' +
    'data: [DONE]\n\n'
  ),
  "requested-model"
));
const publicResponsesText = publicResponses.join("");
check("chat stream becomes Responses lifecycle events", /event: response\.created/.test(publicResponsesText) && /event: response\.completed/.test(publicResponsesText));
check("Responses stream preserves output text", publicResponsesText.includes('"delta":"Hello"') && publicResponsesText.includes('"delta":" world"'));
check("Responses stream completes with token usage", publicResponsesText.includes('"input_tokens":3') && publicResponsesText.includes('"output_tokens":2'));

// An upstream failure the inner transformer flagged with an `error` chunk must
// close as response.failed, not a fake response.completed — otherwise a
// Codex/Responses client reads a failed turn as a clean success and fallback
// never sees the failure.
const responsesFailed = (await collect(transformOpenAIToResponsesStream(
  sse(
    'data: {"id":"c","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"error":{"message":"upstream exploded","type":"upstream_error"}}\n\n'
  ),
  "m"
))).join("");
check("an error chunk closes as response.failed", /event: response\.failed/.test(responsesFailed), responsesFailed.slice(-300));
check("and does not fake a response.completed", !/event: response\.completed/.test(responsesFailed));
check("the failure message is carried", responsesFailed.includes("upstream exploded"));

// A max-tokens truncation must close as response.incomplete, not completed.
const responsesTrunc = (await collect(transformOpenAIToResponsesStream(
  sse(
    'data: {"id":"c","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"cut"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":1,"completion_tokens":9}}\n\n' +
    'data: [DONE]\n\n'
  ),
  "m"
))).join("");
check("a length finish closes as response.incomplete", /event: response\.incomplete/.test(responsesTrunc) && /max_output_tokens/.test(responsesTrunc), responsesTrunc.slice(-300));
check("and not a clean response.completed", !/event: response\.completed/.test(responsesTrunc));

// ── SSE framing ────────────────────────────────────────────────────────────
// Each of these dropped or corrupted events before.

const basic = await collect(parseSSE(sse("data: one\n\ndata: two\n\n")));
check("parses consecutive events", basic.length === 2 && basic[1].data === "two", JSON.stringify(basic));

// Every proxy and many Windows servers emit CRLF; this used to yield nothing.
const crlf = await collect(parseSSE(sse("data: one\r\n\r\ndata: two\r\n\r\n")));
check("CRLF framing is understood", crlf.length === 2 && crlf[0].data === "one", JSON.stringify(crlf));

// The spec joins repeated data: fields with a newline; only the last survived.
const multi = await collect(parseSSE(sse("data: line1\ndata: line2\n\n")));
check("multi-line data is joined, not overwritten", multi[0]?.data === "line1\nline2", JSON.stringify(multi));

// A stream cut off at EOF without its trailing blank line lost its last event.
const unterminated = await collect(parseSSE(sse("data: first\n\ndata: last\n")));
check("a final event without a blank line is emitted", unterminated.length === 2 && unterminated[1].data === "last", JSON.stringify(unterminated));

// JSON payloads always contain colons; only the first may be the field separator.
const colon = await collect(parseSSE(sse('data: {"a":"b: c"}\n\n')));
check("a colon inside the payload is preserved", colon[0]?.data === '{"a":"b: c"}', JSON.stringify(colon));

// Heartbeat comments must not be mistaken for data.
const comment = await collect(parseSSE(sse(": keep-alive\n\ndata: real\n\n")));
check("comment lines are ignored", comment.length === 1 && comment[0].data === "real", JSON.stringify(comment));

// A multi-byte character split across reads must not be mangled.
const bytes = new TextEncoder().encode('data: {"t":"日本語"}\n\n');
const splitStream = new ReadableStream({
  start(c) { c.enqueue(bytes.slice(0, 14)); c.enqueue(bytes.slice(14)); c.close(); },
});
const utf8 = await collect(parseSSE(new Response(splitStream)));
check("UTF-8 split across chunks survives", utf8[0]?.data === '{"t":"日本語"}', JSON.stringify(utf8));

const named = await collect(parseSSE(sse("event: message_stop\ndata: {}\n\n")));
check("event names are captured", named[0]?.event === "message_stop", JSON.stringify(named));

// ── Claude ─────────────────────────────────────────────────────────────────

let claudeUsage: any = null;
const claudeChunks = await collect(
  transformClaudeStream(
    sse(
      'event: message_start\ndata: {"message":{"usage":{"input_tokens":42,"output_tokens":0}}}\n\n' +
        'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"Hel"}}\n\n' +
        'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"lo"}}\n\n' +
        'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n' +
        "event: message_stop\ndata: {}\n\n"
    ),
    (u) => (claudeUsage = u)
  )
);
check("claude deltas reassemble", assemble(claudeChunks) === "Hello", JSON.stringify(assemble(claudeChunks)));

// The OpenAI contract has every chunk of one completion share an id; a fresh
// Date.now() per chunk made each delta look like a separate completion.
const claudeIds = new Set(
  claudeChunks.join("").split("\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
    .map((l) => { try { return JSON.parse(l.slice(5).trim()).id; } catch { return null; } })
);
check("all claude chunks share one id", claudeIds.size === 1, `${claudeIds.size} distinct id(s)`);
check("claude stitches usage from both events", claudeUsage?.promptTokens === 42 && claudeUsage?.completionTokens === 7, JSON.stringify(claudeUsage));
check("claude maps end_turn to stop", claudeChunks.join("").includes('"finish_reason":"stop"'));
check("claude terminates with [DONE]", claudeChunks.join("").trimEnd().endsWith("data: [DONE]"));

// Cache tokens ride on message_start alongside input_tokens and must surface in
// the usage sink, so a cached turn's saving is logged rather than lost.
let claudeCacheUsage: any = null;
await collect(
  transformClaudeStream(
    sse(
      'event: message_start\ndata: {"message":{"usage":{"input_tokens":5,"output_tokens":0,"cache_read_input_tokens":900,"cache_creation_input_tokens":40}}}\n\n' +
        'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"hi"}}\n\n' +
        'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n' +
        "event: message_stop\ndata: {}\n\n"
    ),
    (u) => (claudeCacheUsage = u)
  )
);
check(
  "claude stream reports cache tokens",
  claudeCacheUsage?.cacheReadTokens === 900 && claudeCacheUsage?.cacheWriteTokens === 40,
  JSON.stringify(claudeCacheUsage)
);

// ── Auto mode verdicts survive both stream paths ────────────────────────────
// Claude Desktop on 3P asks the *provider* to review Auto mode's actions and
// reads the verdict off `message_delta`. The intermediate OpenAI-normalised
// chunk and the final Anthropic `message_delta` are both rebuilt from scratch,
// so an unhandled field is dropped twice — and the session then reports that
// something on the path lost its verdict and stops the turn.
const verdict = [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: { toolu_1: { outcome: "not_flagged" } } } }];
const verdictSse =
  'event: message_start\ndata: {"message":{"usage":{"input_tokens":3}}}\n\n' +
  'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"ok"}}\n\n' +
  'event: message_delta\ndata: ' +
  JSON.stringify({ delta: { stop_reason: "end_turn", safeguard_results: verdict }, usage: { output_tokens: 1 } }) +
  "\n\nevent: message_stop\ndata: {}\n\n";

const verdictChunks = await collect(transformClaudeStream(sse(verdictSse)));
const verdictCarried = verdictChunks.join("").split("\n")
  .map((l) => { try { return JSON.parse(l.slice(5).trim()); } catch { return null; } })
  .find((p) => p && "safeguard_results" in p)?.safeguard_results;
check(
  "claude->openai stream carries safeguard_results",
  JSON.stringify(verdictCarried) === JSON.stringify(verdict),
  JSON.stringify(verdictCarried)
);

// And back out through the Anthropic adapter, on the delta the session reads.
const verdictClaude = (await collect(
  transformOpenAIToClaudeStream(sse(verdictChunks.join("")), "m")
)).join("");
const finalDelta = verdictClaude.split("\n\n").find((b) => /"type":"message_delta"/.test(b)) ?? "";
check(
  "openai->claude stream restores safeguard_results on message_delta",
  JSON.stringify(JSON.parse(finalDelta.split("data: ")[1] ?? "{}").delta?.safeguard_results) === JSON.stringify(verdict),
  finalDelta.slice(0, 200)
);
// A turn with no verdict must not invent an empty field for every other caller.
const plainDelta = (await collect(
  transformOpenAIToClaudeStream(sse(
    'data: {"id":"c","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n"
  ), "m")
)).join("");
check("a turn without a verdict gains no safeguard_results", !plainDelta.includes("safeguard_results"));

const claudeToolChunks = await collect(
  transformClaudeStream(
    sse(
      'event: content_block_start\ndata: {"index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n\n' +
      'event: content_block_delta\ndata: {"index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n' +
      'event: message_delta\ndata: {"delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":4}}\n\n' +
      'event: message_stop\ndata: {}\n\n'
    )
  )
);
const claudeToolWire = claudeToolChunks.join("");
check("Claude stream keeps tool id and name", /"id":"toolu_1"/.test(claudeToolWire) && /"name":"read_file"/.test(claudeToolWire), claudeToolWire);
check("Claude stream keeps tool JSON and finish reason", /\\"path\\":\\"a.ts\\"/.test(claudeToolWire) && /"finish_reason":"tool_calls"/.test(claudeToolWire), claudeToolWire);

// An Anthropic endpoint that stops without `message_stop` — a dropped
// connection — used to leave the OpenAI client with a stream that never
// closed, since `[DONE]` was emitted only on that event.
const claudeCut = (await collect(transformClaudeStream(
  sse('event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"half"}}\n\n')
))).join("");
check("a truncated Claude stream still terminates", claudeCut.trimEnd().endsWith("data: [DONE]"), claudeCut);
check("a truncated Claude stream still gets a finish reason", /"finish_reason":"stop"/.test(claudeCut), claudeCut);

// A truncated tool turn resolves as tool_calls, so the calls are not re-issued.
const claudeToolCut = (await collect(transformClaudeStream(
  sse(
    'event: content_block_start\ndata: {"index":0,"content_block":{"type":"tool_use","id":"toolu_9","name":"read_file","input":{}}}\n\n' +
      'event: content_block_delta\ndata: {"index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n'
  )
))).join("");
check("a truncated Claude tool turn ends as tool_calls", /"finish_reason":"tool_calls"/.test(claudeToolCut) && claudeToolCut.trimEnd().endsWith("data: [DONE]"), claudeToolCut);

/**
 * ── an upstream that *dies* mid-turn, rather than closing cleanly ──
 *
 * The tests above hand the transformer a complete Response whose body simply
 * ends. A real dropped connection is not that: the read *throws*, and the
 * generator's own `for await` propagates the throw out to the caller. Every
 * closing event after it — `content_block_stop`, `message_delta`,
 * `message_stop`, `[DONE]` — was never reached, so a client was left holding a
 * tool call that could never resolve. An agent renders that as an interrupted
 * tool use, and it is the reason a half-read file gets read again and again.
 *
 * A real socket is destroyed here rather than a Response faked, because the
 * failure being tested is the transport error itself.
 */
async function diesMidTurn(frames: string[]): Promise<() => Promise<Response>> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders?.();
    for (const frame of frames) res.write(frame);
    // No finish_reason, no [DONE] — the connection just goes away.
    setTimeout(() => res.destroy(), 30);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  return async () => {
    try {
      return await fetch(`http://127.0.0.1:${port}/v1/stream`);
    } finally {
      setTimeout(() => server.close(), 100);
    }
  };
}

/** Drain a generator that is expected to throw, collecting what it yielded. */
async function collectThenThrow<T>(gen: AsyncGenerator<T>): Promise<{ out: T[]; threw: any }> {
  const out: T[] = [];
  let threw: any = null;
  try {
    for await (const item of gen) out.push(item);
  } catch (error) {
    threw = error;
  }
  return { out, threw };
}

const toolFrame = `data: ${JSON.stringify({
  id: "c1", model: "m",
  choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Read", arguments: '{"file_path":"/a.php"' } }] } }],
})}\n\n`;

const deadClaude = await collectThenThrow(
  transformOpenAIToClaudeStream(await (await diesMidTurn([toolFrame]))(), "m")
);
const deadClaudeWire = deadClaude.out.join("");
check("a dying upstream still throws to the caller", deadClaude.threw !== null, String(deadClaude.threw?.message ?? "no throw"));
check(
  "the open tool block is still closed",
  /event: content_block_stop/.test(deadClaudeWire),
  deadClaudeWire.slice(-160)
);
check("the turn still ends", /event: message_stop/.test(deadClaudeWire), deadClaudeWire.slice(-160));
check(
  "and it reports the tool call it died on",
  /"stop_reason":"tool_use"/.test(deadClaudeWire),
  deadClaudeWire.slice(-160)
);

const deadOpenAI = await collectThenThrow(passOpenAIStream(await (await diesMidTurn([toolFrame]))()));
const deadOpenAIWire = deadOpenAI.out.join("");
check("a dying upstream throws on the passthrough too", deadOpenAI.threw !== null, String(deadOpenAI.threw?.message ?? "no throw"));
check(
  "the passthrough completes its ending",
  /"finish_reason":"tool_calls"/.test(deadOpenAIWire) && deadOpenAIWire.trimEnd().endsWith("data: [DONE]"),
  deadOpenAIWire.slice(-160)
);

// A clean close must not be given a second ending by the error path.
const emptyFrame = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n';
const cleanClaude = (await collect(transformOpenAIToClaudeStream(await (await diesMidTurn([emptyFrame]))(), "m"))).join("");
check(
  "a declared finish reason is not re-reported by the closer",
  (cleanClaude.match(/event: message_stop/g) ?? []).length === 1,
  `${(cleanClaude.match(/event: message_stop/g) ?? []).length} message_stop`
);

/**
 * Usage that arrives *after* the finish reason must still reach the client.
 *
 * OpenAI sends `finish_reason` on the last content chunk and a final chunk with
 * an empty `choices` array carrying usage. Returning at the finish reason made
 * every `input_tokens` on the `/v1/messages` surface zero and dropped the cache
 * counts entirely.
 */
let trailingUsage: any = null;
const trailing = await collect(transformOpenAIToClaudeStream(
  sse(
    'data: {"id":"chatcmpl_t","model":"m","choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\n' +
    'data: {"id":"chatcmpl_t","model":"m","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":80}}}\n\n' +
    'data: [DONE]\n\n'
  ),
  "m",
  (u) => (trailingUsage = u)
));
const trailingWire = trailing.join("");
/**
 * The Responses dialect's own cache spelling.
 *
 * Codex answers in Responses shape, where the cached count is
 * `input_tokens_details.cached_tokens`. The stream transformers read usage with
 * `readUsage`, which only knew the chat-completions and Anthropic spellings, so
 * every streamed Codex turn logged zero cache while the same reply read
 * non-streamed logged the real count — a working cache that looked absent.
 */
let responsesCacheUsage: any = null;
await collect(transformResponsesStream(
  sse(
    'data: {"type":"response.output_text.delta","delta":"Hi"}\n\n' +
    'data: {"type":"response.completed","response":{"id":"r1","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hi"}]}],"usage":{"input_tokens":240542,"output_tokens":9,"total_tokens":240551,"input_tokens_details":{"cached_tokens":237952}}}}\n\n'
  ),
  (u) => (responsesCacheUsage = u)
));
check(
  "a Responses stream reports its cached tokens",
  responsesCacheUsage?.cacheReadTokens === 237952,
  JSON.stringify(responsesCacheUsage)
);
check(
  "and the cached prefix is not counted as fresh input",
  responsesCacheUsage?.promptTokens === 240542 - 237952,
  JSON.stringify(responsesCacheUsage)
);

check(
  "usage after the finish reason still reaches the sink",
  trailingUsage?.promptTokens === 20 && trailingUsage?.completionTokens === 7 && trailingUsage?.cacheReadTokens === 80,
  JSON.stringify(trailingUsage)
);
check(
  "the final message_delta reports input and cache tokens",
  /"usage":\{[^}]*"input_tokens":20/.test(trailingWire) &&
    /"cache_read_input_tokens":80/.test(trailingWire),
  trailingWire.slice(trailingWire.lastIndexOf("message_delta"))
);
check(
  "the turn still ends exactly once",
  (trailingWire.match(/event: message_stop/g) ?? []).length === 1,
  `${(trailingWire.match(/event: message_stop/g) ?? []).length} message_stop`
);

/**
 * DeepSeek over SSE: usage arrives in the final chunk in its own spelling
 * (`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`), which the stream
 * sink must carry through just as it does for every other provider — the
 * Usage tab's cache columns read from this sink, so a dropped count here is a
 * column that stays 0 for all DeepSeek traffic.
 */
let deepseekStreamUsage: any = null;
const deepseekWire = (
  await collect(
    transformOpenAIToClaudeStream(
      sse(
        'data: {"id":"chatcmpl_ds","model":"deepseek-chat","choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\n' +
        'data: {"id":"chatcmpl_ds","model":"deepseek-chat","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":7,"prompt_cache_hit_tokens":900,"prompt_cache_miss_tokens":100}}\n\n' +
        'data: [DONE]\n\n'
      ),
      "deepseek-chat",
      (u) => (deepseekStreamUsage = u)
    )
  )
).join("");
check(
  "deepseek stream: cache hit/miss reach the usage sink",
  deepseekStreamUsage?.cacheReadTokens === 900 && deepseekStreamUsage?.cacheWriteTokens === 100,
  JSON.stringify(deepseekStreamUsage)
);
check(
  "deepseek stream: fresh input is the miss share",
  deepseekStreamUsage?.promptTokens === 100,
  JSON.stringify(deepseekStreamUsage)
);
check(
  "deepseek stream: the cache counts ride the final message_delta",
  /"cache_read_input_tokens":900/.test(deepseekWire) && /"cache_creation_input_tokens":100/.test(deepseekWire),
  deepseekWire.slice(deepseekWire.lastIndexOf("message_delta"))
);

let publicClaudeUsage: any = null;
const publicClaude = await collect(transformOpenAIToClaudeStream(
  sse(
    'data: {"id":"chatcmpl_1","model":"m","choices":[{"delta":{"content":"Hi"},"finish_reason":null}]}\n\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n' +
    'data: [DONE]\n\n'
  ),
  "requested-model",
  (u) => (publicClaudeUsage = u)
));
const publicClaudeText = publicClaude.join("");
check("OpenAI stream becomes Messages lifecycle events", /event: message_start/.test(publicClaudeText) && /event: content_block_delta/.test(publicClaudeText) && /event: message_stop/.test(publicClaudeText), publicClaudeText);
check("Messages stream preserves text and stop reason", /"text":"Hi"/.test(publicClaudeText) && /"stop_reason":"end_turn"/.test(publicClaudeText), publicClaudeText);
check("Messages stream reports final usage", publicClaudeUsage?.promptTokens === 4 && publicClaudeUsage?.completionTokens === 2, JSON.stringify(publicClaudeUsage));

/**
 * ── an upstream that omits `tool_calls[].index` ──
 *
 * TheHive (and other OpenAI-compatible backends) stream a call as one delta
 * carrying `id` + `function.name` followed by deltas carrying only argument
 * fragments — and no `index` anywhere. Keying those by `map.size` made every
 * fragment a fresh call, so ONE `Read` became several tool_use blocks with the
 * same name and file: a client executes them all, the first is served and the
 * rest come back "Wasted call — file unchanged since your last Read", and the
 * agent retries the call it thinks failed. That loop is the bug.
 */
const noIndexFrames = [
  { delta: { tool_calls: [{ id: "call-1", type: "function", function: { name: "Read", arguments: "" } }] } },
  { delta: { tool_calls: [{ function: { arguments: '{"file_path":' } }] } },
  { delta: { tool_calls: [{ function: { arguments: '"/a.php"}' } }] } },
];
const noIndexBody =
  noIndexFrames.map((c) => `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, ...c }] })}\n\n`).join("") +
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n` +
  "data: [DONE]\n\n";

const noIndexWire = (await collect(transformOpenAIToClaudeStream(sse(noIndexBody), "m"))).join("");
check(
  "one call without an index stays one tool_use block",
  (noIndexWire.match(/"type":"tool_use"/g) ?? []).length === 1,
  `${(noIndexWire.match(/"type":"tool_use"/g) ?? []).length} block(s)`
);
check(
  "its arguments are not split across blocks",
  (noIndexWire.match(/input_json_delta/g) ?? []).length === 2 &&
    /file_path/.test(noIndexWire) &&
    /a\.php/.test(noIndexWire)
);

// Two calls with no index must still be two: a second `id` opens a new block,
// so the fallback cannot simply pin every delta to the first call.
const twoCallBody =
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ id: "call-a", function: { name: "Read", arguments: "" } }] } }] })}\n\n` +
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '{"p":1}' } }] } }] })}\n\n` +
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ id: "call-b", function: { name: "Grep", arguments: "" } }] } }] })}\n\n` +
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '{"q":2}' } }] } }] })}\n\n` +
  "data: [DONE]\n\n";
const twoCallWire = (await collect(transformOpenAIToClaudeStream(sse(twoCallBody), "m"))).join("");
check(
  "a second id without an index opens its own block",
  (twoCallWire.match(/"type":"tool_use"/g) ?? []).length === 2 &&
    /"name":"Read"/.test(twoCallWire) &&
    /"name":"Grep"/.test(twoCallWire),
  `${(twoCallWire.match(/"type":"tool_use"/g) ?? []).length} block(s)`
);

// The same fragment-keying bug lived in the OpenAI-shape assembly, which is
// what a non-streaming client and the Responses surface read.
const assembled = await assembleCompletion(passOpenAIStream(sse(noIndexBody)));
check(
  "assembling a stream does not multiply one call",
  assembled?.choices?.[0]?.message?.tool_calls?.length === 1,
  JSON.stringify(assembled?.choices?.[0]?.message?.tool_calls?.map((t: any) => t.id))
);

/**
 * ── tool-call ids must never be reused across turns ──
 *
 * TheHive numbers its calls positionally *within each turn*: `call-0-0`,
 * `call-0-1`, then back to `call-0-0` on the next. Handed through unchanged,
 * one id named two different calls in a single conversation — turn 1's `Read`
 * and turn 2's `Grep` were both `call-0`. A client pairs a result with its call
 * by that id, so the earlier result attached to the wrong call, the model saw a
 * call it believed unanswered and issued it again, and the client refused the
 * duplicate as "Wasted call". The turn never resolved.
 *
 * Anthropic ids are opaque to the client and upstreams accept a self-minted one
 * on replay, so brouter owns them on the way out.
 */
const callBody = (upstreamId: string) =>
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: upstreamId, type: "function", function: { name: "Read", arguments: "{}" } }] } }] })}\n\n` +
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n` +
  "data: [DONE]\n\n";

const idsOf = (wire: string) => [...wire.matchAll(/"type":"tool_use","id":"([^"]+)"/g)].map((m) => m[1]);

const turn1 = idsOf((await collect(transformOpenAIToClaudeStream(sse(callBody("call-0-0")), "m"))).join(""));
const turn2 = idsOf((await collect(transformOpenAIToClaudeStream(sse(callBody("call-0-0")), "m"))).join(""));
check(
  "the same upstream id in two turns becomes two different client ids",
  turn1.length === 1 && turn2.length === 1 && turn1[0] !== turn2[0],
  `${turn1[0]} vs ${turn2[0]}`
);
check(
  "the client id is prefixed, so it cannot collide with another provider's",
  turn1[0]?.startsWith("toolu_br") === true,
  String(turn1[0])
);

// Two calls in ONE turn must also be distinct, whatever the upstream sent.
const twoCallIdsBody =
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call-0-0", function: { name: "Read", arguments: "{}" } }] } }] })}\n\n` +
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call-0-1", function: { name: "Grep", arguments: "{}" } }] } }] })}\n\n` +
  `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n` +
  "data: [DONE]\n\n";
const twoCallIdsWire = (await collect(transformOpenAIToClaudeStream(sse(twoCallIdsBody), "m"))).join("");
const sameIdSameTurn = idsOf(twoCallIdsWire);
check(
  "two calls in one turn get two ids",
  sameIdSameTurn.length === 2 && new Set(sameIdSameTurn).size === 2,
  sameIdSameTurn.join(", ")
);

// The minted id must reach the OpenAI assembly too — a non-streaming client
// stores these and replays them as `tool_call_id`.
const assembledIds = (await assembleCompletion(passOpenAIStream(sse(callBody("call-0-0")))))
  ?.choices?.[0]?.message?.tool_calls?.map((t: any) => t.id);
check(
  "the assembly uses the same minted ids",
  Array.isArray(assembledIds) && assembledIds.length === 1 && String(assembledIds[0]).startsWith("toolu_br"),
  JSON.stringify(assembledIds)
);

// ── Gemini ────────────────────────���────────────────────────────────────────
// Gemini streaming was broken both ways: the URL asked for the JSON-array form
// while the transformer expected newline-delimited JSON.

const geminiExecutor = getExecutor("gemini");
const streamUrl = geminiExecutor.buildUrl("gemini-2.0-flash", true);
check("gemini stream URL requests SSE framing", streamUrl.includes("alt=sse"), streamUrl);
check("gemini non-stream URL is unchanged", !geminiExecutor.buildUrl("gemini-2.0-flash", false).includes("alt=sse"));

let geminiUsage: any = null;
const geminiChunks = await collect(
  transformGeminiStream(
    sse(
      'data: {"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]}\n\n' +
        'data: {"candidates":[{"content":{"parts":[{"text":"lo"}]}}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":3}}\n\n'
    ),
    (u) => (geminiUsage = u)
  )
);
check("gemini SSE deltas reassemble", assemble(geminiChunks) === "Hello", JSON.stringify(assemble(geminiChunks)));
check("gemini reports usage", geminiUsage?.promptTokens === 11 && geminiUsage?.completionTokens === 3, JSON.stringify(geminiUsage));

// A non-STOP reason is mapped into OpenAI's vocabulary, not forwarded raw:
// SAFETY becomes content_filter, which is the value an OpenAI client knows.
const geminiSafety = await collect(
  transformGeminiStream(sse('data: {"candidates":[{"finishReason":"SAFETY"}]}\n\n'))
);
check("gemini maps a non-STOP finish reason to OpenAI's set", geminiSafety.join("").includes('"finish_reason":"content_filter"'), geminiSafety.join(""));

// A normal end must still terminate with an explicit finish_reason:"stop"
// chunk — every OpenAI stream ends with one, and a raw OpenAI client reads a
// stream that lacks it as truncated.
const geminiStop = await collect(
  transformGeminiStream(sse('data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"STOP"}]}\n\n'))
);
check("gemini ends a normal turn with finish_reason stop", geminiStop.join("").includes('"finish_reason":"stop"'), geminiStop.join(""));

// A functionCall part must become an OpenAI tool_call delta, or an agentic
// request comes back as an empty 200 — the model called a tool and the client
// was told nothing. This was the "thinking… then nothing" bug in VS Code.
const geminiTool = await collect(
  transformGeminiStream(
    sse(
      'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"a.ts"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":4}}\n\n'
    )
  )
);
const geminiToolWire = geminiTool.join("");
check("gemini emits a tool_call for a functionCall part", /"tool_calls"/.test(geminiToolWire) && /\\"path\\":\\"a.ts\\"/.test(geminiToolWire), geminiToolWire);
check("gemini names the called function", /"name":"read_file"/.test(geminiToolWire), geminiToolWire);
check("gemini ends a tool turn with finish_reason tool_calls", geminiToolWire.includes('"finish_reason":"tool_calls"'), geminiToolWire);

/**
 * Every stream must open with `{role:"assistant"}`.
 *
 * It is how a client learns the assistant's turn has started, and an agent
 * runtime keys its state machine off it — VS Code's Copilot agent will not
 * attach a tool call to a turn it was never told began, so it re-issues the same
 * call until the turn times out. The failure is silent: the stream parses, the
 * text arrives, and only an agent notices.
 */
{
  const deltasOf = (wire: string): any[] =>
    wire.split("\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => { try { return JSON.parse(l.slice(6)).choices?.[0]?.delta; } catch { return null; } })
      .filter(Boolean);

  const gemDeltas = deltasOf(geminiToolWire);
  check(
    "a gemini tool stream opens with the assistant role",
    gemDeltas[0]?.role === "assistant",
    JSON.stringify(gemDeltas[0])
  );

  const gemTextDeltas = deltasOf(await collect(transformGeminiStream(
    sse('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n')
  )).then((c) => c.join("")));
  check(
    "a gemini text stream opens with the assistant role too",
    gemTextDeltas[0]?.role === "assistant",
    JSON.stringify(gemTextDeltas[0])
  );

  // Reasoning arrives before the call in a thinking model; the opener must still
  // be first, or the reasoning reads as a continuation of the user's message.
  const reasonedDeltas = deltasOf(await collect(transformGeminiStream(
    sse('data: {"candidates":[{"content":{"parts":[{"text":"thinking","thought":true},{"thoughtSignature":"S","functionCall":{"name":"f","args":{}}}]},"finishReason":"STOP"}]}\n\n')
  )).then((c) => c.join("")));
  check(
    "the role opener precedes reasoning and the call",
    reasonedDeltas[0]?.role === "assistant" && reasonedDeltas.length >= 3,
    JSON.stringify(reasonedDeltas.map((d) => Object.keys(d).join("+")))
  );

  // And the Claude transformer, which /v1/messages also goes through.
  const claudeDeltas = deltasOf(await collect(transformClaudeStream(
    sse(
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0}}}\n\n' +
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"f"}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    )
  )).then((c) => c.join("")));
  check(
    "a claude tool stream opens with the assistant role",
    claudeDeltas[0]?.role === "assistant",
    JSON.stringify(claudeDeltas[0])
  );
}

// A thinking model's reasoning must not be dumped into the answer content.
const geminiThought = await collect(
  transformGeminiStream(
    sse('data: {"candidates":[{"content":{"parts":[{"text":"pondering","thought":true},{"text":"answer"}]},"finishReason":"STOP"}]}\n\n')
  )
);
const geminiThoughtWire = geminiThought.join("");
check("gemini routes thoughts to reasoning_content, not content", /"reasoning_content":"pondering"/.test(geminiThoughtWire) && /"content":"answer"/.test(geminiThoughtWire) && !/"content":"pondering"/.test(geminiThoughtWire), geminiThoughtWire);

// ── OpenAI passthrough ─────────────────────────────────────────────────────
// Bytes must survive untouched: re-serialising would drop fields this router
// does not model. A real deepseek stream carries reasoning_content.

const raw =
  'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n' +
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":89,"completion_tokens":9}}\n\n' +
  "data: [DONE]\n\n";

let openaiUsage: any = null;
const passed = (await collect(passOpenAIStream(sse(raw), (u) => (openaiUsage = u)))).join("");
check("openai passthrough is byte-exact", passed === raw, `${passed.length} vs ${raw.length} bytes`);
check("passthrough keeps fields the router does not model", passed.includes("reasoning_content"));
check("passthrough extracts usage", openaiUsage?.promptTokens === 89 && openaiUsage?.completionTokens === 9, JSON.stringify(openaiUsage));

// A stream with no usage chunk must simply report nothing, not zeroes.
let noUsage: any = "untouched";
await collect(passOpenAIStream(sse('data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n'), (u) => (noUsage = u)));
check("no usage chunk leaves the sink unused", noUsage === "untouched", JSON.stringify(noUsage));

// ── passthrough termination ────────────────────────────────────────────────
// An upstream that stops without a terminal event leaves an agent client
// holding a tool call that never resolved, which it shows as an interrupted
// tool use. The ending is completed when missing.

const truncated = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
const completed = (await collect(passOpenAIStream(sse(truncated)))).join("");
check("a stream cut off mid-turn still gets a finish_reason", /"finish_reason":"stop"/.test(completed), completed);
check("a stream cut off mid-turn still gets [DONE]", completed.trimEnd().endsWith("data: [DONE]"), completed);

// A declared reason is not overwritten, and a closed stream is left alone.
const toolCut = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":"{}"}}]},"finish_reason":null}]}\n\n' +
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
const toolDone = (await collect(passOpenAIStream(sse(toolCut)))).join("");
check("a truncated tool-call stream gets [DONE] and keeps its reason",
  toolDone.startsWith(toolCut) && /"finish_reason":"tool_calls"/.test(toolDone) && !/"finish_reason":"stop"/.test(toolDone) && toolDone.includes("[DONE]"), toolDone);

// Nothing is synthesised when the upstream ended properly.
const cleanWithStop = toolCut + "data: [DONE]\n\n";
const cleanOut = (await collect(passOpenAIStream(sse(cleanWithStop)))).join("");
check("a well-formed stream passes through byte for byte", cleanOut === cleanWithStop, `${cleanOut.length} vs ${cleanWithStop.length}`);

// ── include_usage opt-in ───────────────────────────────────────────────────

const openaiExecutor = getExecutor("openai");
const streamBody = openaiExecutor.transformRequest("gpt-4o", { messages: [] }, true, { apiKey: "k" });
check("streams ask for usage", streamBody.stream_options?.include_usage === true, JSON.stringify(streamBody.stream_options));

const plainBody = openaiExecutor.transformRequest("gpt-4o", { messages: [] }, false, { apiKey: "k" });
check("non-streams do not", plainBody.stream_options === undefined);

const callerChoice = openaiExecutor.transformRequest(
  "gpt-4o", { messages: [], stream_options: { include_usage: false } }, true, { apiKey: "k" }
);
check("a caller's own stream_options is respected", callerChoice.stream_options.include_usage === false);

const claudeBody = getExecutor("anthropic").transformRequest("claude-x", { messages: [] }, true, { apiKey: "k" });
check("stream_options is not sent to a non-OpenAI format", claudeBody.stream_options === undefined);

// ── end to end: streamed usage reaches the usage log ────────────────────────

const upstream = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const asked = JSON.parse(body || "{}").stream_options?.include_usage === true;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"Hi"}}]}\r\n\r\n'); // CRLF on purpose
    if (asked) {
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":31,"completion_tokens":5}}\r\n\r\n');
    }
    res.write("data: [DONE]\r\n\r\n");
    res.end();
  });
});
await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
const upPort = (upstream.address() as any).port;

const repos = await import("../src/store/repos.js");
const conn = repos.createConnection({
  provider: "custom", label: "stream-usage-fixture", authType: "apikey",
  credentials: { apiKey: "no-auth" },
  baseUrl: `http://127.0.0.1:${upPort}/v1/chat/completions`,
  proxyIds: [], proxyStrategy: "none", enabled: true,
  cooldownUntil: null, lastError: null, weight: 1, priority: 0,
  models: [{ id: "stream-fixture", name: "stream-fixture" }],
});

const { executeFallback } = await import("../src/strategies/fallback.js");
const { resolveDirectAll } = await import("../src/strategies/resolve.js");

repos.clearUsageLogs();
const targets = resolveDirectAll("custom", "stream-fixture").filter((t) => t.connection.id === conn.id);
const streamed = await executeFallback(targets, {
  model: "stream-fixture", messages: [{ role: "user", content: "hi" }], stream: true,
});
const streamedText = await streamed.response.text();
check("router streams CRLF content through", streamedText.includes("Hi"), JSON.stringify(streamedText.slice(0, 60)));

await new Promise((r) => setTimeout(r, 120));
const row = repos.getUsageLogs(5)[0];
check("streamed usage is logged, not zero", row?.promptTokens === 31 && row?.completionTokens === 5, `${row?.promptTokens}/${row?.completionTokens}`);

repos.deleteConnection(conn.id);
repos.clearUsageLogs();

/**
 * A Responses stream's reasoning has to be kept for the next turn.
 *
 * xAI's backend expects a replayed tool exchange to carry the `reasoning` items
 * the model produced alongside the call. An OpenAI-shaped client cannot hold
 * them, so the transformer caches them at the call ids it issued while the raw
 * items are still visible on `response.completed`.
 */
{
  const replay = await import("../src/translate/reasoningReplay.js");
  replay.clearReasoningReplay();

  const responsesStream = await collect(
    (await import("../src/translate/stream.js")).transformResponsesStream(
      sse(
        'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_9","encrypted_content":"BLOB-9","summary":[]}}\n\n' +
          'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_s1","name":"list_dir","arguments":""}}\n\n' +
          'data: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{}"}\n\n' +
          'data: {"type":"response.completed","response":{"id":"resp_1","output":[{"type":"reasoning","id":"rs_9","encrypted_content":"BLOB-9"},{"type":"function_call","id":"fc_1","call_id":"call_s1","name":"list_dir","arguments":"{}"}],"usage":{"input_tokens":5,"output_tokens":2}}}\n\n'
      )
    )
  );
  const streamed = responsesStream.join("");
  check("a responses tool call reaches the client as a chat tool_call", streamed.includes('"name":"list_dir"'), streamed.slice(0, 120));

  const restored = replay.reasoningReplayFor(["call_s1"]);
  check(
    "the turn's reasoning is cached against its call",
    restored.length === 1 && (restored[0] as any).encrypted_content === "BLOB-9",
    JSON.stringify(restored)
  );

  // A text-only turn has no call to attach reasoning to, so nothing is stored.
  replay.clearReasoningReplay();
  await collect(
    (await import("../src/translate/stream.js")).transformResponsesStream(
      sse(
        'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_x","encrypted_content":"BLOB-X"}}\n\n' +
          'data: {"type":"response.completed","response":{"id":"resp_2","output":[{"type":"reasoning","id":"rs_x","encrypted_content":"BLOB-X"}],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n'
      )
    )
  );
  check(
    "reasoning from a turn with no tool call is not cached",
    replay.reasoningReplayFor(["call_s1"]).length === 0
  );
  replay.clearReasoningReplay();
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);

// Release handles and let Node exit on its own: process.exit() while the fake
// server is closing and stdout is a pipe aborts inside libuv.
await new Promise<void>((resolve) => upstream.close(() => resolve()));
(await import("../src/store/db.js")).closeDb();
try {
  rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
} catch {
  // Windows can hold the WAL files briefly; a leftover temp dir is harmless.
}
process.exitCode = fail > 0 ? 1 : 0;
