import type { ApiKey } from "../types.js";

/**
 * Whether this key's replies must hide which upstream actually answered.
 *
 * An **operator key** (`userId == null`) is the system owner's own credential:
 * naming the provider and the model origin on failure is exactly what makes a
 * broken connection diagnosable, and there is nobody to hide it from.
 *
 * A **portal key** (`userId != null`) is a resold, multi-tenant credential. The
 * user bought access to a `@combo`; which provider, which upstream model id, and
 * which gateway answered is the operator's supply chain, not the customer's
 * business. Every error body and every reply that would have named it is
 * rewritten to speak only in the combo's own terms.
 */
export function mustRedact(apiKey: Pick<ApiKey, "userId"> | null | undefined): boolean {
  return !!apiKey?.userId;
}

/**
 * Patterns that mean the request itself is fixable by the caller.
 *
 * A context-length rejection is the one upstream failure worth relaying verbatim
 * to a portal user: it tells them to shorten the prompt, and the message is
 * about *tokens*, not about who served it. Everything else is collapsed to a
 * neutral sentence, because raw upstream text is where provider names, wallet
 * balances and the occasional key fragment leak through.
 */
const CONTEXT_LIMIT =
  /context[_ ]length[_ ]exceeded|maximum context length|max(imum)?[_ ]?tokens/i;
const CONTEXT_LIMIT_PROSE =
  /(prompt|input|messages?|request)[^.]{0,40}(too (long|large|big)|exceed(s|ed)?)/i;
const CONTEXT_LIMIT_REDUCE = /reduce the length of (the )?(messages|prompt|input|conversation)/i;

/**
 * The message a portal user may read for an upstream failure.
 *
 * `upstream` is the provider's raw text, used only to recognise the one
 * actionable case (a too-long prompt); it is never returned otherwise, so no
 * provider name, model id or quota detail can ride out on it.
 */
export function safeUpstreamMessage(status: number, upstream: string): string {
  if (status === 429) return "Rate limit reached. Please slow down and retry shortly.";
  if (status === 401 || status === 403) {
    return "The model service is temporarily unable to authenticate this request. Please try again later.";
  }
  if (status === 402) return "This model is temporarily unavailable. Please try again later.";
  if (status >= 500) {
    return "The model service is temporarily unavailable. Please try again shortly.";
  }
  if (
    CONTEXT_LIMIT.test(upstream) ||
    CONTEXT_LIMIT_PROSE.test(upstream) ||
    CONTEXT_LIMIT_REDUCE.test(upstream)
  ) {
    // Actionable and provider-neutral: shortening the prompt will help.
    return upstream;
  }
  return "The request was rejected by the model. Check the input and try again.";
}

/** A full error body for a portal key: no provider, no per-target attempts. */
export function redactedErrorBody(status: number, upstream: string): unknown {
  return {
    error: {
      message: safeUpstreamMessage(status, upstream),
      type: status === 429 ? "rate_limit_error" : status >= 500 ? "api_error" : "invalid_request_error",
      code: status,
    },
  };
}

/**
 * Rewrite one strategy/upstream response so it never names its origin.
 *
 * Applied only for portal keys. Handles the three shapes a strategy can return:
 *
 *  - **JSON success** — the upstream `model` field is replaced with the model
 *    the caller asked for (the combo name), so a completion does not reveal the
 *    provider's real model id in `choices[].model`/`model`.
 *  - **JSON error** — collapsed to {@link redactedErrorBody}: the raw upstream
 *    message, the `provider` field and the per-target `attempts` list are all
 *    dropped.
 *  - **SSE stream** — every `data:` frame is scanned; a `model` field is
 *    rewritten to the public name and any mid-stream `error` is scrubbed, while
 *    `[DONE]` and non-data lines pass through untouched.
 *
 * `publicModel` is the string the caller sent (`@combo`), which is what they
 * know the model by.
 */
export async function redactResponse(response: Response, publicModel: string): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("text/event-stream")) {
    return redactStream(response, publicModel);
  }

  const text = await response.text();

  let payload: any;
  try {
    payload = JSON.parse(text);
  } catch {
    // A non-JSON body (an HTML proxy page, an empty 200) is not something to
    // show a portal user; report a neutral failure if it was an error status.
    if (!response.ok) {
      return jsonResponse(redactedErrorBody(response.status, text), response.status);
    }
    return new Response(text, { status: response.status, headers: { "Content-Type": contentType || "text/plain" } });
  }

  if (!response.ok || (payload && typeof payload === "object" && payload.error)) {
    const upstream =
      (typeof payload?.error === "string" ? payload.error : payload?.error?.message) ??
      payload?.message ??
      text;
    return jsonResponse(redactedErrorBody(response.status, String(upstream)), response.status);
  }

  if (payload && typeof payload === "object") {
    if ("model" in payload || response.ok) payload.model = publicModel;
  }
  return jsonResponse(payload, response.status);
}

/**
 * Headers that must not survive onto a re-framed body.
 *
 * `content-encoding`/`content-length` described the upstream's compressed bytes;
 * the body has been decoded and rewritten here, so keeping them tells the client
 * to gunzip plain text and to expect the wrong byte count.
 */
const STRIPPED = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

/** Re-frame an SSE stream, rewriting `model` and scrubbing mid-stream errors. */
function redactStream(response: Response, publicModel: string): Response {
  const reader = response.body?.getReader();
  if (!reader) return response;

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  const rewrite = (line: string): string => {
    const trimmed = line.replace(/\r$/, "");
    if (!trimmed.startsWith("data:")) return line;
    const raw = trimmed.slice(5).trim();
    if (raw === "" || raw === "[DONE]") return line;

    let chunk: any;
    try {
      chunk = JSON.parse(raw);
    } catch {
      return line; // A partial/unparseable frame is left as-is.
    }
    if (!chunk || typeof chunk !== "object") return line;

    if ("model" in chunk) chunk.model = publicModel;
    if (chunk.error) {
      const msg = typeof chunk.error?.message === "string" ? chunk.error.message : "";
      chunk.error = { message: safeUpstreamMessage(200, msg), type: "upstream_error" };
    }
    return `data: ${JSON.stringify(chunk)}`;
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        if (buffer) {
          controller.enqueue(encoder.encode(rewrite(buffer)));
          buffer = "";
        }
        controller.close();
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const out: string[] = [];
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        out.push(rewrite(line));
      }
      if (out.length > 0) controller.enqueue(encoder.encode(out.join("\n") + "\n"));
    },
    cancel(reason) {
      reader.cancel(reason).catch(() => {});
    },
  });

  const headers = new Headers();
  for (const [key, value] of response.headers) {
    if (!STRIPPED.has(key.toLowerCase())) headers.set(key, value);
  }
  return new Response(stream, { status: response.status, headers });
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
