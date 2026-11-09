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

/**
 * ── Headers are not the first byte ────────────────────────────────────────
 *
 * An upstream answers `200 text/event-stream` the moment it decides to stream,
 * before the model has produced anything. If "headers arrived" clears the
 * deadline, a turn that then sends nothing sits silent until the client gives
 * up — the "client disconnected" 499 with a two-minute latency in the usage
 * log. The deadline must run on to the first `data:` line, and a stream that
 * never reaches it must be failed here, where the strategy can still fall back.
 */
const lateData = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.flushHeaders?.();
  setTimeout(() => {
    res.write(`data: {"choices":[{"index":0,"delta":{"content":"late"},"finish_reason":"stop"}]}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  }, STREAM_TIMEOUT_MS * 2);
});
await new Promise<void>((resolve) => lateData.listen(0, "127.0.0.1", resolve));
const latePort = (lateData.address() as { port: number }).port;

const lateAt = Date.now();
let lateError: any = null;
try {
  await executor.execute(
    "test-model",
    { model: "test-model", stream: true, messages: [{ role: "user", content: "hi" }] },
    { apiKey: "test" } as never,
    null,
    `http://127.0.0.1:${latePort}/v1/chat/completions`
  );
} catch (error) {
  lateError = error;
}
const lateFor = Date.now() - lateAt;
lateData.close();

check("a stream with headers but no data is abandoned", lateError !== null);
check("...at the deadline, not never", lateFor < STREAM_TIMEOUT_MS * 1.8, `${lateFor}ms`);
check(
  "as a TimeoutError, so the strategy can fall back",
  lateError?.name === "TimeoutError",
  `${lateError?.name}: ${lateError?.message}`
);

/**
 * The other side of the same rule: an answer that *does* start is never
 * touched. The healthy stream above already proves that, and a stream whose
 * first event is a comment (a heartbeat) must not be mistaken for silence
 * either — the sniff waits for `data:`, not for any bytes at all.
 */
const heartbeatFirst = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(": ping\n\n");
  setTimeout(() => {
    res.write(`data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  }, STREAM_TIMEOUT_MS * 1.4);
});
await new Promise<void>((resolve) => heartbeatFirst.listen(0, "127.0.0.1", resolve));
const hbPort = (heartbeatFirst.address() as { port: number }).port;

let hbBody = "";
let hbError: any = null;
try {
  const response = await executor.execute(
    "test-model",
    { model: "test-model", stream: true, messages: [{ role: "user", content: "hi" }] },
    { apiKey: "test" } as never,
    null,
    `http://127.0.0.1:${hbPort}/v1/chat/completions`
  );
  hbBody = await response.text();
} catch (error) {
  hbError = error;
}
heartbeatFirst.close();

check(
  "a heartbeat is not the first event — the wait continues past it",
  hbError?.name === "TimeoutError",
  hbError ? `${hbError.name}: ${hbError.message}` : "streamed"
);

/**
 * And the far side of that: an upstream that sends nothing for *nearly* the
 * deadline and then starts must be streamed whole, with the bytes consumed
 * during the wait replayed first — the sniff must not eat the first event.
 */
const slowStart = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  setTimeout(() => {
    res.write(`data: {"choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]}\n\n`);
    res.write(`data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  }, STREAM_TIMEOUT_MS * 0.6);
});
await new Promise<void>((resolve) => slowStart.listen(0, "127.0.0.1", resolve));
const slowPort = (slowStart.address() as { port: number }).port;

let slowBody = "";
let slowError: any = null;
try {
  const response = await executor.execute(
    "test-model",
    { model: "test-model", stream: true, messages: [{ role: "user", content: "hi" }] },
    { apiKey: "test" } as never,
    null,
    `http://127.0.0.1:${slowPort}/v1/chat/completions`
  );
  slowBody = await response.text();
} catch (error) {
  slowError = error;
}
slowStart.close();

check("a stream that starts late is streamed, not failed", slowError === null, slowError?.message);
check("...with its first event intact", slowBody.includes('"content":"first"'), slowBody.slice(0, 120));
check("...and its ending intact", slowBody.includes("data: [DONE]"));

setSetting("streamTimeoutMs", previous);
server.close();

console.log(`\n${passing} passing, ${failing} failing`);
process.exit(failing === 0 ? 0 : 1);
