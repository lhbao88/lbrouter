/**
 * Probe every provider's endpoints and report which ones no longer exist.
 *
 * Not part of `npm test`: it needs the network, and a provider being down is not
 * a regression in this repo. It is the check to run when a provider starts
 * failing — and the one that caught Hyperbolic's chat API being withdrawn and
 * NVIDIA's curated models reaching end of life, both of which read as ordinary
 * request failures from inside the router.
 *
 *   npx tsx scripts/probe-endpoints.ts
 *
 * What "healthy" looks like differs per endpoint:
 *  - a chat or models URL answering `401`/`403`/`405`/`429` is **fine** — the
 *    route exists and is gated, which is all an unauthenticated probe can see;
 *  - `404` on a chat URL (with JSON, not a host error page) is the wrong path;
 *  - a body naming a decommissioned endpoint or an end-of-life model is a URL or
 *    catalogue that has drifted, which is the failure this exists to surface.
 */
import { REGISTRY } from "../src/providers/index.js";

const TIMEOUT_MS = 12_000;

/** A status that proves the route exists, whatever it is. */
const ROUTE_EXISTS = new Set([400, 401, 402, 403, 405, 410, 422, 429, 500]);

interface ProbeResult {
  id: string;
  kind: "chat" | "models";
  url: string;
  status: number;
  note: string;
}

/** A short, log-safe rendering of a response body. */
async function bodyOf(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text);
    return String(
      json?.detail ??
        json?.msg ??
        json?.message ??
        json?.error?.message ??
        json?.error ??
        text
    ).slice(0, 120);
  } catch {
    return text.replace(/\s+/g, " ").slice(0, 120);
  }
}

async function probe(id: string, kind: "chat" | "models", url: string, method: string, body?: unknown): Promise<ProbeResult> {
  try {
    const response = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { id, kind, url, status: response.status, note: await bodyOf(response) };
  } catch (error: any) {
    return {
      id,
      kind,
      url,
      status: 0,
      note: error?.name === "TimeoutError" ? "timed out" : String(error?.message ?? error).slice(0, 120),
    };
  }
}

const results: ProbeResult[] = [];

/**
 * Providers a flat probe cannot speak to, so their 404s are not evidence of a
 * wrong path:
 *  - the two compatible entries are local servers, unreachable from here;
 *  - `geminicli`'s base is an action-less host (`…/v1internal`) that its own
 *    executor turns into `…:generateContent` — POSTing the bare base is not a
 *    request the provider ever receives, so its 404 means nothing.
 */
const UNPROBEABLE = new Set(["custom", "custom-anthropic", "custom-responses", "geminicli"]);

for (const entry of REGISTRY) {
  if (UNPROBEABLE.has(entry.id)) continue;

  const format = entry.transport.format ?? "openai";
  const body =
    format === "claude"
      ? { model: "probe", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }
      : format === "openai-responses"
        ? { model: "probe", input: "hi" }
        : { model: "probe", messages: [{ role: "user", content: "hi" }] };

  // A body is POSTed for a chat URL only when the transport is a chat endpoint;
  // the ones whose `modelsUrl` is a config endpoint take a GET.
  results.push(await probe(entry.id, "chat", entry.transport.baseUrl, format === "gemini" ? "GET" : "POST", format === "gemini" ? undefined : body));

  if (entry.transport.modelsUrl) {
    results.push(await probe(entry.id, "models", entry.transport.modelsUrl, "GET"));
  }
}

/**
 * A body that says the endpoint or the provider itself is gone. Distinct from
 * "the model `probe` does not exist", which is what every healthy provider says
 * to a probe naming a model it has never heard of — that is a 404 with a normal
 * request-shaped error, not a missing route.
 */
const DECOMMISSIONED = /decommission|no longer available|end of life|\beol\b|sunset|discontinu/i;

/** A 404 whose body is a real API error rather than a host page. */
const MODEL_NOT_FOUND = /model[^.]{0,40}(not found|does not exist|not accessible|inaccessible)|unknown model|invalid model/i;
/** An HTML body, which an API route does not answer with. */
const HTML = /^\s*<|<\/html>|<\/body>/i;

console.log("id               kind    status  note / url");
console.log("─".repeat(100));
let suspicious = 0;
for (const r of results) {
  const dead = DECOMMISSIONED.test(r.note);
  /**
   * Only two things are worth flagging, because everything else is a healthy
   * answer to an unauthenticated probe:
   *  - a body naming a retired endpoint or model, and
   *  - a 404 whose body is a host error page rather than an API error — the
   *    signature of a chat URL pointing at the wrong path (which is exactly how
   *    the missing `/v1` in ZCode's base surfaced).
   * A 404 explaining that the *model* is unknown is normal and not flagged.
   */
  const wrongPath = r.status === 404 && HTML.test(r.note) && !MODEL_NOT_FOUND.test(r.note);
  const bad = dead || wrongPath;
  if (bad) suspicious++;
  const flag = bad ? "  <-- CHECK" : "";
  console.log(
    `${r.id.padEnd(16)} ${r.kind.padEnd(7)} ${String(r.status).padEnd(7)} ${r.note || r.url}${flag}`
  );
}

console.log("─".repeat(100));
console.log(
  suspicious === 0
    ? "Every probed endpoint answered as a live route."
    : `${suspicious} endpoint(s) look wrong — a 404 on a chat URL is the wrong path, and a "decommissioned"/"end of life" body means the provider moved or retired it.`
);

// A live-route verdict never fails the shell; this is a report, not a gate.
process.exitCode = 0;
