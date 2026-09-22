/**
 * The streaming deadline bounds the wait for headers, not the whole body.
 *
 * `AbortSignal.timeout(n)` counts from creation. Handed to a request that is
 * created *before* the response starts, it aborts the body `n` ms after the
 * request went out — however long the model then takes to answer. The setting
 * says "how long to wait for the first byte", so a long turn must not be cut
 * off by it: the client sees a stream that stops with no `finish_reason` and no
 * `[DONE]`, which an agent renders as a tool call that never finished.
 *
 * The upstream here sends headers immediately and then streams for several
 * times the configured timeout. With the fix the body runs to its terminal
 * chunk; with `AbortSignal.timeout` it dies part way.
 */
import { createServer } from "node:http";
import { getDb } from "../src/store/db.js";
import { setSetting } from "../src/store/repos.js";
import { getEffectiveSettings } from "../src/settings.js";
import { BaseExecutor } from "../src/executors/base.js";

let passing = 0;
let failing = 0;
const check = (label: string, ok: boolean, detail = ""): void => {
  if (ok) {
    passing++;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    failing++;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
};

getDb();

// The setting's declared minimum, so the wait is as short as the API allows.
const STREAM_TIMEOUT_MS = 5_000;
// Comfortably longer than the deadline: the point is that the body is not cut
// off when the clock runs out.
const BODY_MS = 12_000;
const FRAMES = 8;

const previous = getEffectiveSettings().streamTimeoutMs;
setSetting("streamTimeoutMs", STREAM_TIMEOUT_MS);
check(
  "the stream timeout is the one under test",
  getEffectiveSettings().streamTimeoutMs === STREAM_TIMEOUT_MS,
  `${getEffectiveSettings().streamTimeoutMs}ms`
);

/**
 * A server that answers with headers at once and then dribbles the body out.
 *
 * `wroteHeaders` is set only after `writeHead` has flushed, so the test can
 * tell the header wait apart from the body.
 */
const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.flushHeaders?.();
  let i = 0;
  const timer = setInterval(() => {
    i++;
    res.write(`data: {"choices":[{"index":0,"delta":{"content":"chunk${i} "},"finish_reason":null}]}\n\n`);
    if (i >= FRAMES) {
      clearInterval(timer);
      res.write(`data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }
  }, BODY_MS / FRAMES);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

const executor = new BaseExecutor("custom");
const started = Date.now();
let body = "";
let threw: unknown = null;
let headersAt = 0;

try {
  const response = await executor.execute(
    "test-model",
    { model: "test-model", stream: true, messages: [{ role: "user", content: "hi" }] },
    { apiKey: "test" } as never,
    null,
    `http://127.0.0.1:${port}/v1/chat/completions`
  );
  headersAt = Date.now() - started;

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    body += decoder.decode(value, { stream: true });
  }
} catch (error) {
  threw = error;
}

const elapsed = Date.now() - started;
console.log(`\n  header deadline ${STREAM_TIMEOUT_MS}ms, body duration ${BODY_MS}ms`);
console.log(`  headers after ${headersAt}ms, body finished after ${elapsed}ms\n`);

check("headers arrived inside the deadline", headersAt > 0 && headersAt < STREAM_TIMEOUT_MS, `${headersAt}ms`);
check(
  "the body was not aborted at the deadline",
  threw === null,
  threw ? `${(threw as Error).name}: ${(threw as Error).message}` : ""
);
check("the body outlived the deadline", elapsed > STREAM_TIMEOUT_MS, `${elapsed}ms > ${STREAM_TIMEOUT_MS}ms`);
check("every frame arrived", (body.match(/chunk\d/g) ?? []).length === FRAMES);
check("the terminal chunk arrived", body.includes('"finish_reason":"stop"'));
check("the stream was terminated", body.includes("data: [DONE]"));

/**
 * The deadline still has to do its job.
 *
 * Quietly dropping it would fix the truncation by never giving up on an
 * upstream that never answers, which is the failure the setting exists to
 * prevent — a stalled connection would hold a request, and a client, forever.
 */
const silent = createServer(() => {
  /* accepts the connection and says nothing at all */
});
await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
const silentPort = (silent.address() as { port: number }).port;

const stalledAt = Date.now();
let stalledError: any = null;
try {
  await executor.execute(
    "test-model",
    { model: "test-model", stream: true, messages: [{ role: "user", content: "hi" }] },
    { apiKey: "test" } as never,
    null,
    `http://127.0.0.1:${silentPort}/v1/chat/completions`
  );
} catch (error) {
  stalledError = error;
}
const stalledFor = Date.now() - stalledAt;

check("an upstream that never sends headers is still abandoned", stalledError !== null);
check(
  "it is abandoned at the deadline, not never",
  stalledFor < STREAM_TIMEOUT_MS * 2,
  `${stalledFor}ms`
);
check(
  "and the failure names the header wait",
  /no response headers/i.test(String(stalledError?.cause?.message ?? stalledError?.message ?? "")),
  String(stalledError?.cause?.message ?? stalledError?.message ?? "")
);
silent.close();

setSetting("streamTimeoutMs", previous);
server.close();

console.log(`\n${passing} passing, ${failing} failing`);
process.exit(failing === 0 ? 0 : 1);
