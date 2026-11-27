import type { ConnectionCredentials, ModelInfo, ProviderFormat, ProxyConfig } from "../types.js";
import { PROVIDERS } from "../providers/index.js";
import type { ResolvedTransport } from "../providers/schema.js";
import {
  proxyFetch,
  resolveRoute,
  describeFetchError,
  TransportConfigError,
} from "../net/proxyFetch.js";
import { getSettings } from "../settings.js";
import { isCloudflareAiUrl, withoutCloudflareAccount } from "../net/cloudflare.js";

export class BaseExecutor {
  protected provider: string;
  protected config: ResolvedTransport;

  constructor(provider: string) {
    this.provider = provider;
    this.config = PROVIDERS[provider];
    if (!this.config) {
      throw new Error(`Unknown provider: ${provider}`);
    }
  }

  getProvider(): string {
    return this.provider;
  }

  getFormat(): ProviderFormat {
    return this.config.format;
  }

  /**
   * The wire format for one specific model.
   *
   * Every provider but Copilot speaks a single protocol, so this is normally
   * just `getFormat()`. Copilot is the exception: its catalogue now spreads
   * models across three endpoints — Chat Completions, Anthropic Messages and
   * OpenAI Responses — and which one serves a given model is decided per model.
   * The strategy layer asks this (rather than `getFormat`) so the request is
   * translated, addressed and parsed for the right surface. It is sync because
   * the answer comes from the model id alone (see `CopilotExecutor`), not from a
   * network call at routing time.
   */
  formatFor(_model: string): ProviderFormat {
    return this.config.format;
  }

  /**
   * Whether this endpoint only answers in SSE.
   *
   * The ChatGPT Codex backend is one: it rejects `stream:false` outright. The
   * strategy layer asks so it knows the body it gets back is a stream that has
   * to be reassembled before a non-streaming client can be given a completion.
   */
  forcesStream(): boolean {
    return this.config.forceStream === true;
  }

  /**
   * The reasoning level this provider wants when the caller named none.
   *
   * Read by the strategy layer and handed to the translate layer, which is
   * where there is a body to put it in. `undefined` means the endpoint's own
   * default is the right one — the ordinary case.
   */
  defaultReasoningEffort(): string | undefined {
    return this.config.defaultReasoningEffort;
  }

  /**
   * Build full URL for request.
   *
   * `baseUrlOverride` lets one provider entry serve many endpoints, which is how
   * self-hosted OpenAI-compatible servers work without a registry entry each.
   */
  buildUrl(model: string, stream: boolean, baseUrlOverride?: string): string {
    let url = baseUrlOverride?.trim() || this.config.baseUrl;
    const format = this.formatFor(model);

    // Gemini uses model in path
    if (format === "gemini") {
      const action = stream ? "streamGenerateContent" : "generateContent";
      url = url.replace("{model}", model) + `:${action}`;
      // Without alt=sse, streamGenerateContent returns one incrementally
      // delivered JSON *array* ("[{...}\n,\n{...}]"), which cannot be parsed
      // chunk by chunk. alt=sse gives normal SSE framing instead.
      if (stream) url += url.includes("?") ? "&alt=sse" : "?alt=sse";
    }

    return this.resolveUrlForFormat(url, format, baseUrlOverride);
  }

  /**
   * Adjust a base URL when a provider serves more than one surface from one
   * host. A no-op for every ordinary provider; Copilot overrides it to append
   * the endpoint its catalogue chose. Kept a hook (not a hardcoded check) so the
   * base executor stays provider-agnostic.
   */
  protected resolveUrlForFormat(url: string, _format: ProviderFormat, _baseUrlOverride?: string): string {
    return url;
  }

  /**
   * Last chance to turn stored credentials into something the endpoint accepts.
   *
   * Nearly every provider sends what was stored. GitHub Copilot cannot: the
   * OAuth token it hands out is only good for minting a short-lived Copilot
   * token, so that exchange happens here — asynchronously, and through the same
   * proxy as the request that needs it.
   */
  async prepareCredentials(
    credentials: ConnectionCredentials,
    _proxyConfig: ProxyConfig | null
  ): Promise<ConnectionCredentials> {
    return credentials;
  }

  /**
   * Build request headers.
   *
   * `body` is the already-translated payload, for the few providers whose
   * headers depend on what is being sent (Copilot wants to be told when a
   * request carries an image). It is absent when there is no body — a model
   * scan, for instance.
   */
  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.config.headers,
    };

    // Add auth header
    const authConfig = this.config.auth || { header: "Authorization", scheme: "bearer" };
    const token = credentials.accessToken || credentials.apiKey;

    if (token) {
      const value = authConfig.scheme === "raw" ? token : `Bearer ${token}`;
      headers[authConfig.header] = value;
    }

    return headers;
  }

  /**
   * Provider-specific model discovery, for endpoints a plain GET cannot reach.
   *
   * `discoverModels` asks the provider's `modelsUrl` with a GET and reads an
   * OpenAI/Gemini-shaped list, which covers every provider but one: Antigravity's
   * catalogue is a POST that has to name the account's Cloud project, and answers
   * with a map keyed by model id rather than an array. Returning `null` means "the
   * generic GET is fine", so only the provider that needs this overrides it.
   */
  async fetchModels(
    _credentials: ConnectionCredentials,
    _proxyConfig: ProxyConfig | null,
    _modelsUrl: string
  ): Promise<ModelInfo[] | null> {
    return null;
  }

  /**
   * Apply the last provider-specific touches to an already-translated body.
   *
   * The body arrives in the provider's own shape from the translate layer; all
   * this adds is the routing target and the transport-level flags that live in
   * different places per format.
   */
  transformRequest(
    model: string,
    body: any,
    stream: boolean,
    credentials: ConnectionCredentials
  ): any {
    const transformed: any = { ...body };
    const format = this.formatFor(model);

    /**
     * Gemini takes neither of these in the body.
     *
     * The model is a path segment and streaming is a different method name, both
     * handled in buildUrl. Sending them anyway is not merely redundant: the
     * generateContent endpoint validates against a protobuf schema and rejects
     * unknown top-level fields outright, so `model` and `stream` in the payload
     * turned every Gemini request into `400 Unknown name "model"`.
     */
    if (format === "gemini") {
      delete transformed.model;
      delete transformed.stream;
      return transformed;
    }

    transformed.model = model;
    transformed.stream = stream;

    // An OpenAI-compatible server only reports token counts on a stream when
    // asked to, so without this every streamed request logs zero usage. The
    // extra final chunk it produces is part of the OpenAI streaming spec.
    // A caller that set stream_options itself keeps its own choice.
    if (stream && format === "openai" && transformed.stream_options === undefined) {
      transformed.stream_options = { include_usage: true };
    }

    return transformed;
  }

  /**
   * Check if status code should trigger retry
   */
  shouldRetry(status: number): boolean {
    // Retry on transient errors
    return status === 429 || status === 502 || status === 503 || status === 504;
  }

  /**
   * Parse error from response
   *
   * A body that is not JSON is returned as it arrived, truncated. It used to be
   * discarded in favour of `response.statusText`, which is not the upstream's
   * text at all but the phrase Node derives from the status line — so an
   * upstream that answered `500` with an empty body or an HTML error page was
   * logged as `Internal Server Error`, and a body that was present but
   * unparseable (a proxy's error page, a truncation) vanished entirely. What a
   * provider actually said is the whole value of this field.
   */
  async parseError(response: Response): Promise<string> {
    const text = await response.text().catch(() => "");
    try {
      const json = JSON.parse(text);
      return json.error?.message || json.error || json.message || text || `HTTP ${response.status}`;
    } catch {
      return text.slice(0, 400).trim() || `HTTP ${response.status}`;
    }
  }

  /**
   * Wrap a transport failure so the log names the hop that failed.
   *
   * A request can die in two places with the same four-word message. Through a
   * proxy, `fetch failed` means the proxy was unreachable — nothing to do with
   * the provider, and fixed by enabling another proxy or removing the
   * assignment. Without one it is this host's own network. The usage row only
   * has the message to go on, so the distinction is written into it at the
   * point the route is still known.
   */
  private transportError(
    error: any,
    url: string,
    proxyConfig: ProxyConfig | null
  ): Error {
    // Already diagnosed, already actionable — leave it alone.
    if (error instanceof TransportConfigError) return error;

    const route = resolveRoute(url, proxyConfig);
    const detail = describeFetchError(error);
    const where = route.proxyUrl
      ? `proxy ${route.proxyUrl}`
      : route.unavailable
        ? "no usable proxy (strictProxy refused a direct request)"
        : `direct connection to ${new URL(url).host}`;

    const wrapped = new Error(`Network error via ${where}: ${detail}`);
    // `AbortSignal.timeout` reports a `TimeoutError`, and the strategy layer
    // reads that name to say "Request timed out" instead of relaying the
    // browser-worded default. Wrapping must not erase it.
    wrapped.name = error?.name === "TimeoutError" ? "TimeoutError" : "Error";
    wrapped.cause = error;
    return wrapped;
  }

  /**
   * Execute request with proxy support
   */
  async execute(
    model: string,
    body: any,
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    baseUrlOverride?: string,
    /**
     * Headers the translated body cannot express, applied last so they win over
     * the registry's defaults.
     *
     * Two kinds arrive here: the caller's own (`anthropic-beta`), and the
     * endpoint's configured headers (`Connection.headers` — what a gateway's
     * server demands of every caller). Because they win, the admin route refuses
     * the names the request itself depends on (auth, content type, framing).
     *
     * An executor that overrides `execute` must forward this argument: dropping
     * it silently unconfigures every compatible endpoint behind that executor.
     */
    extraHeaders?: Record<string, string>
  ): Promise<Response> {
    // An endpoint that only speaks SSE is asked for a stream regardless of what
    // the client wanted; the strategy layer reassembles it. Asking for
    // stream:false there is a 400, not a plain response.
    const stream = body.stream || this.forcesStream() || false;
    const url = this.buildUrl(model, stream, baseUrlOverride);
    // Some endpoints need an auth pre-flight before a single header can be built.
    const ready = await this.prepareCredentials(credentials, proxyConfig);
    const transformedBody = this.transformRequest(model, body, stream, ready);
    /**
     * A key pasted as `account_id:api_token` carries half its information in the
     * URL's own account segment; sending the whole string as the bearer is
     * rejected. Done in one place here so no executor has to know, and only for
     * Cloudflare — every other provider's key is passed through untouched.
     */
    const wire = isCloudflareAiUrl(url) ? withoutCloudflareAccount(ready) : ready;
    const headers = { ...this.buildHeaders(wire, stream, transformedBody), ...(extraHeaders ?? {}) };
    const { requestTimeoutMs, streamTimeoutMs } = getSettings();

    /**
     * A streaming request is bounded until it *starts*, not until it ends.
     *
     * `AbortSignal.timeout(n)` counts from the moment it is created, and this
     * one is created before the request is sent — so handing it to a stream
     * aborts the response body `n` milliseconds after the *request went out*,
     * however long the model then takes to answer. The setting is documented as
     * "how long to wait for the first byte"; applied this way it was really a
     * cap on the whole turn.
     *
     * What that looks like on the client is a stream that stops mid-sentence
     * with no terminal chunk: no `finish_reason`, no `[DONE]`, and — when a tool
     * call was in flight — an interrupted tool use. It happened on long turns,
     * which is why it looked intermittent.
     *
     * A non-streaming request keeps the whole-request ceiling it always had:
     * there, the setting means what it says, and the reply is one read.
     */
    if (!stream) {
      try {
        return await proxyFetch(
          url,
          {
            method: "POST",
            headers,
            body: JSON.stringify(transformedBody),
            // Without a ceiling a hung upstream holds the client socket forever.
            signal: AbortSignal.timeout(requestTimeoutMs),
          },
          proxyConfig
        );
      } catch (error: any) {
        // A response is a response, however unwelcome the status. Only a
        // transport failure reaches here, and only that gets relabelled.
        throw this.transportError(error, url, proxyConfig);
      }
    }

    // Streaming: the deadline covers the wait for headers only, and is cleared
    // as soon as they arrive. After that the body runs unbounded, which is what
    // a streaming reply needs — a client that stops reading is handled by the
    // stream's own cancel path, and a dead upstream by the socket timing out.
    const controller = new AbortController();
    const deadline = setTimeout(
      () => controller.abort(new Error(`No response headers within ${streamTimeoutMs}ms`)),
      streamTimeoutMs
    );

    let response: Response;
    try {
      response = await proxyFetch(
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify(transformedBody),
          signal: controller.signal,
        },
        proxyConfig
      );
    } catch (error: any) {
      // The deadline may have fired while headers were on their way back; it
      // is this deadline's failure even if the transport reports something else
      // (a socket closed under an abort often surfaces as a plain ECONNRESET).
      if (controller.signal.aborted) {
        clearTimeout(deadline);
        throw this.transportError(controller.signal.reason, url, proxyConfig);
      }
      clearTimeout(deadline);
      throw this.transportError(error, url, proxyConfig);
    }

    // An HTTP error carries no model output, so its body is the strategy's to
    // read; only a 2xx stream has a first byte worth waiting on.
    if (!response.ok) {
      clearTimeout(deadline);
      return response;
    }

    /**
     * The header deadline covers more than the headers on an SSE body.
     *
     * An upstream answers `200 text/event-stream` as soon as it decides to
     * stream — before the model has produced anything — so "headers arrived"
     * can be milliseconds into a turn that then sends nothing for minutes. The
     * client sees a silent stream and hangs up, and the usage log records a
     * client abort (499) that says nothing about the real cause: the upstream
     * never started answering.
     *
     * So on an SSE response the deadline runs on to the first `data:` line, the
     * point the model has actually begun. A turn that times out here is closed
     * rather than handed over, and thrown as a `TimeoutError` — the only thing
     * the strategy layer can fall back on, since by now the caller has no
     * response at all.
     */
    if (response.body && isEventStream(response)) {
      /**
       * A fresh deadline, because headers blinked in ahead of the first one.
       * Reusing the header timer would charge the model only what was left of
       * the header wait, and a header that came in at 4.9s of a 5s deadline
       * would leave 100ms for the reply. What the setting bounds on this path is
       * the wait for the model to start — from now.
       */
      clearTimeout(deadline);
      const firstByte = setTimeout(
        () =>
          controller.abort(
            Object.assign(new Error(`No stream data within ${streamTimeoutMs}ms`), {
              name: "TimeoutError",
            })
          ),
        streamTimeoutMs
      );
      try {
        response = await firstEventWithin(response, controller.signal, streamTimeoutMs);
      } catch (error: any) {
        response.body?.cancel().catch(() => {});
        throw this.transportError(error, url, proxyConfig);
      } finally {
        clearTimeout(firstByte);
      }
    }

    // The model is answering. It may take as long as it needs.
    clearTimeout(deadline);
    return response;
  }
}

/** Whether this response is the SSE stream the first-byte wait applies to. */
function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
}

/**
 * Read `response` far enough to see its first event, then return a response
 * carrying what was read plus whatever followed.
 *
 * A `Response` body cannot be "unread", so the bytes consumed while sniffing
 * are put in front of the original stream — the strategy, and every client
 * behind it, sees the stream exactly as the upstream sent it. A body that ends
 * before any event is replayed in full, so a short, complete reply is not lost.
 */
async function firstEventWithin(
  response: Response,
  signal: AbortSignal,
  withinMs: number
): Promise<Response> {
  const body = response.body!;
  const reader = body.getReader();
  const ReceivedEarlyEOF = Symbol("early-eof");
  const readFirst = (async (): Promise<string | typeof ReceivedEarlyEOF> => {
    const decoder = new TextDecoder();
    let seen = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return ReceivedEarlyEOF;
      seen += decoder.decode(value, { stream: true });
      // Same framing rule `parseSSE` applies: a `data:` field is the event.
      if (/(?:^|\n)data:/.test(seen)) return seen;
    }
  })();
  // The reader stops at the timeout; nothing owns it after that, so drop it.
  readFirst.catch(() => {});

  /** The request deadline may also fire while an event is slow in arriving. */
  const abortReason = () => (signal.reason instanceof Error ? signal.reason : new Error("Stream aborted"));

  /** The one deadline both a reason and an outcome report as. */
  const NotYet = Symbol("not-yet");
  const timeoutReason = () => Object.assign(new Error(`No stream data within ${withinMs}ms`), { name: "TimeoutError" });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof NotYet>((resolve) => {
    timer = setTimeout(() => resolve(NotYet), withinMs);
  });
  const aborted = new Promise<typeof NotYet>((resolve) => {
    if (signal.aborted) return resolve(NotYet);
    signal.addEventListener("abort", () => resolve(NotYet), { once: true });
  });
  /**
   * The read failing is an outcome too — a socket reset mid-wait arrives as a
   * rejection, and without this it bypassed the race entirely and took the slow
   * path out through the proxy's fallback-to-direct retry.
   */
  const failed = new Promise<typeof NotYet>((resolve) => {
    readFirst.then(
      () => {},
      () => resolve(NotYet)
    );
  });

  try {
    const outcome = await Promise.race([readFirst, expired, aborted, failed]).then((r) =>
      r === NotYet ? null : r
    );
    if (outcome === null) {
      // Whichever settled first. A transport that failed the read is replayed as
      // itself — it is not a deadline, and must not be reported as one.
      throw signal.aborted ? abortReason() : timeoutReason();
    }
    const prefix = outcome;
    const encoder = new TextEncoder();
    const replayed = new ReadableStream<Uint8Array>({
      async start(controller) {
        if (prefix !== ReceivedEarlyEOF) controller.enqueue(encoder.encode(prefix));
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) {
        reader.cancel(reason).catch(() => {});
      },
    });
    /**
     * A brand-new Response, not a patched one: the original's internal body is
     * already marked consumed by the read above, and `.text()`/`.json()` on it
     * refuse with "Body has already been read" however its `body` looks. So the
     * whole object is rebuilt, preserving status and headers.
     */
    return new Response(replayed, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}
