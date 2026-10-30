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

    // Gemini uses model in path
    if (this.config.format === "gemini") {
      const action = stream ? "streamGenerateContent" : "generateContent";
      url = url.replace("{model}", model) + `:${action}`;
      // Without alt=sse, streamGenerateContent returns one incrementally
      // delivered JSON *array* ("[{...}\n,\n{...}]"), which cannot be parsed
      // chunk by chunk. alt=sse gives normal SSE framing instead.
      if (stream) url += url.includes("?") ? "&alt=sse" : "?alt=sse";
    }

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

    /**
     * Gemini takes neither of these in the body.
     *
     * The model is a path segment and streaming is a different method name, both
     * handled in buildUrl. Sending them anyway is not merely redundant: the
     * generateContent endpoint validates against a protobuf schema and rejects
     * unknown top-level fields outright, so `model` and `stream` in the payload
     * turned every Gemini request into `400 Unknown name "model"`.
     */
    if (this.config.format === "gemini") {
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
    if (stream && this.config.format === "openai" && transformed.stream_options === undefined) {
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
     * Headers the caller supplied that the translated body cannot express —
     * `anthropic-beta`, today. Applied last so they win over the registry's
     * defaults, but never over the auth header built below.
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

    try {
      const response = await proxyFetch(
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify(transformedBody),
          signal: controller.signal,
        },
        proxyConfig
      );

      // Headers are in. The body may take as long as the model needs.
      clearTimeout(deadline);
      return response;
    } catch (error: any) {
      clearTimeout(deadline);
      throw this.transportError(error, url, proxyConfig);
    }
  }
}
