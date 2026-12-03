import { createHash } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";
import { parseSSE } from "../translate/stream.js";
import { obfuscateSystemInstruction, vendorObfuscationEnabled } from "../translate/obfuscate.js";
import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";

/**
 * Gemini CLI, via the Gemini Code Assist API.
 *
 * A Google account sign-in does not give access to `generativelanguage`; it
 * gives access to `cloudcode-pa.googleapis.com`, which is the same API but with
 * three differences that all have to be handled here:
 *
 *  - the method is part of the URL and the model is part of the body, the
 *    opposite of every other Gemini endpoint;
 *  - the payload is nested under `request`, alongside the Cloud project the
 *    account's entitlement is attached to;
 *  - the reply is nested under `response`.
 *
 * The project id is not something the user knows — for a personal account it is
 * a managed project Google creates on first use — so it is resolved here and
 * cached. Unwrapping the reply is what keeps this provider invisible to the rest
 * of the router: the translate layer and streaming clients see plain Gemini.
 */
export class GeminiCliExecutor extends BaseExecutor {
  buildUrl(_model: string, stream: boolean, baseUrlOverride?: string): string {
    const base = trimBase(baseUrlOverride?.trim() || this.config.baseUrl);
    // No `{model}` substitution and no model path segment: Code Assist hangs the
    // method straight off the API version. See transformRequest for the model.
    const method = stream ? "streamGenerateContent" : "generateContent";
    return `${base}:${method}${stream ? "?alt=sse" : ""}`;
  }

  buildHeaders(credentials: ConnectionCredentials, stream: boolean, body?: any): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);
    // The generate/stream call is gated on the Antigravity identity too, not just
    // the project-resolution pre-flight — the same UA the CLI presents.
    headers["User-Agent"] = ANTIGRAVITY_USER_AGENT;
    return headers;
  }

  async prepareCredentials(
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null
  ): Promise<ConnectionCredentials> {
    if (!credentials.accessToken) return credentials;

    const projectId = await resolveProject(ACCOUNT_BASE_URL, credentials, proxyConfig);

    // Carried on the credentials because transformRequest is the next thing to
    // run and has no other channel to reach. Never written back to the store.
    return {
      ...credentials,
      providerSpecificData: { ...credentials.providerSpecificData, projectId },
    };
  }

  /**
   * The account's real model catalogue, which a GET cannot reach.
   *
   * Code Assist has no `GET /models`: the list comes from a POST that names the
   * Cloud project, and comes back keyed by model id rather than as an array — so
   * the generic scan in `discoverModels` would only ever fall back to the
   * registry's list. Doing it properly matters here more than elsewhere, because
   * this catalogue is account-specific and moves quickly (Google ships new
   * `gemini-3.x` ids the curated list has never heard of).
   */
  async fetchModels(
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    modelsUrl: string
  ): Promise<ModelInfo[] | null> {
    const project = credentials.providerSpecificData?.projectId;

    const payload = await request<AvailableModels>(
      modelsUrl,
      {
        method: "POST",
        body: JSON.stringify(
          typeof project === "string" && project ? { project } : {}
        ),
      },
      "fetchAvailableModels",
      credentials.accessToken ?? "",
      proxyConfig
    );

    return catalogue(payload);
  }

  transformRequest(
    model: string,
    body: any,
    stream: boolean,
    credentials: ConnectionCredentials
  ): any {
    // The base strips `model` and `stream` for the gemini format; what is left is
    // exactly the Vertex-shaped payload that belongs under `request`.
    const request = super.transformRequest(model, body, stream, credentials);
    const project = credentials.providerSpecificData?.projectId;

    return {
      model,
      ...(typeof project === "string" && project ? { project } : {}),
      /**
       * Opt the request into the account's Google One AI subscription credits.
       *
       * Without this the backend serves the call only from the account's free
       * Code Assist quota. The reference client writes exactly this field on
       * every generate request, and reads the balance from `loadCodeAssist`'s
       * `paidTier.availableCredits` where `creditType === "GOOGLE_ONE_AI"`; the
       * two are separate — the field merely *enables* the credits to be drawn,
       * it does not conjure a balance. A subscription-only model — or a newer
       * `gemini-3.x` id that is not on the free tier — then answers the same
       * bare `429 RESOURCE_EXHAUSTED` a real out-of-quota account would, even
       * though the account holds credits it never got to spend. That is the
       * "test passes (free-tier id) but a subscription model is exhausted on a
       * fresh account" report. `$ALT` in the reference is a per-request alt
       * suffix, not a scope; only the credit type list is carried here.
       */
      enabledCreditTypes: ["GOOGLE_ONE_AI"],
      request: disguiseVendorNames(request),
    };
  }

  async execute(
    model: string,
    body: any,
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    baseUrlOverride?: string
  ): Promise<Response> {
    const response = await super.execute(
      model,
      body,
      credentials,
      proxyConfig,
      baseUrlOverride
    );

    /**
     * A 429 is the one failure whose cause is entirely in the body's
     * `error.details`, and the dashboard's Error column keeps only the message
     * ("Resource has been exhausted (e.g. check quota)") — which is identical for
     * every cause. The reference client keys its whole response off those
     * details: `reason` is `RATE_LIMIT_EXCEEDED` (a per-model/per-minute limit,
     * worth a short retry), `QUOTA_EXHAUSTED` (a hard allowance cap for the
     * period), or `INSUFFICIENT_G1_CREDITS_BALANCE` (subscription credits used
     * up), each of which needs a different remedy. So the details are written
     * out here, once, to make an otherwise opaque 429 diagnosable from the
     * server's stdout — the body itself is still left exactly as it arrived, so
     * parseError and the Usage log are unchanged.
     */
    if (response.status === 429) await logExhaustion(response, model);

    // A failure body is left exactly as it arrived, so parseError still finds
    // Google's own message instead of an unwrapped fragment of it.
    if (!response.ok) return response;

    return unwrap(response);
  }

  /**
   * Report a 429 with the reason detail folded in, so the dashboard's Error
   * column and the Usage log say *why*, not just "Resource has been exhausted".
   *
   * The bare message is identical for every cause; the difference is only in
   * `error.details[].reason` — `RATE_LIMIT_EXCEEDED` (a short per-model limit,
   * try again), `QUOTA_EXHAUSTED` (a hard cap for the period), or
   * `INSUFFICIENT_G1_CREDITS_BALANCE` (subscription credits used up) — and each
   * needs a different remedy. A `QuotaFailure` on a specific id is the same
   * message too, so a model the account is not entitled to (e.g. a codename id a
   * free-tier account does not serve) read exactly like a real out-of-quota
   * account until the reason was surfaced. Only the 429 is rewritten; every
   * other failure body is handed back exactly as it arrived.
   */
  async parseError(response: Response): Promise<string> {
    /**
     * A 429's detail lives in the raw body, so it is read here rather than from
     * `super.parseError`'s output — that has already reduced the body to its
     * `message` string, which is the same four words for every cause. Every
     * other status defers to the base parser untouched.
     */
    if (response.status !== 429) return super.parseError(response);

    const text = await response.text().catch(() => "");
    let message = "";
    try {
      const json = JSON.parse(text);
      message = json.error?.message || (typeof json.error === "string" ? json.error : "") || json.message || "";
    } catch {
      /* non-JSON */
    }
    if (!message) message = text.slice(0, 400).trim() || `HTTP ${response.status}`;

    const info = describeExhaustion(text);
    /**
     * A 429 with no `error.details` is a different response from the one diag
     * provokes (which carries `RATE_LIMIT_EXCEEDED` and a reset delay), so the
     * reason alone — which then falls back to the bare `RESOURCE_EXHAUSTED`
     * status — cannot say why. Append a bounded slice of the raw body so every
     * occurrence is diagnosable from the Usage row without a re-run: a gateway's
     * HTML, a stripped proxy error and a real Google body all look different here.
     */
    const raw = text.slice(0, 220).replace(/\s+/g, " ").trim();
    const extra = [info.reason, info.detail].filter(Boolean).join(" — ");
    if (extra) return `${message} [${extra}]`;
    return raw && raw !== message ? `${message} — raw: ${raw}` : message;
  }
}

/** The machine-readable cause carried in a 429 body's `error.details`. */
function describeExhaustion(text: string): { reason: string; detail: string } {
  try {
    const payload = JSON.parse(text);
    const err = payload?.error ?? payload;
    const details: any[] = Array.isArray(err?.details) ? err.details : [];
    const info = details.find((d) => d && typeof d.reason === "string");
    const reason = String(info?.reason ?? err?.status ?? "");
    const detail = details
      .map((d) => {
        if (!d || typeof d !== "object") return "";
        if (d.violations) return JSON.stringify(d.violations.slice(0, 3));
        if (d.metadata) return JSON.stringify(d.metadata).slice(0, 200);
        return d["@type"] ? String(d["@type"]).split(".").pop() : "";
      })
      .filter(Boolean)
      .join(" | ");
    return { reason, detail };
  } catch {
    // Not JSON (a gateway's HTML) — no machine reason available.
    return { reason: "", detail: "" };
  }
}

/**
 * Write a 429's reason to stdout, once, so a surviving failure is diagnosable
 * from the server log without a client round trip.
 */
async function logExhaustion(response: Response, model: string): Promise<void> {
  let text = "";
  try {
    text = await response.clone().text();
  } catch {
    return;
  }
  const { reason, detail } = describeExhaustion(text);
  console.warn(
    `[geminicli] 429 on ${model}` +
      (reason ? ` reason=${reason}` : "") +
      (detail ? ` details=${detail}` : "") +
      ` body=${text.slice(0, 300).replace(/\s+/g, " ")}`
  );
}

/**
 * Disguise competing-vendor names in the system instruction.
 *
 * Our own system prompts never name a rival assistant, so this leaves ordinary
 * traffic untouched; it fires only on a Claude Code (or similar) prompt, which
 * Google otherwise refuses with a bare 429. See `translate/obfuscate`.
 */
function disguiseVendorNames(request: any): any {
  if (!vendorObfuscationEnabled()) return request;
  if (!request || typeof request !== "object" || !request.systemInstruction) return request;
  return {
    ...request,
    systemInstruction: obfuscateSystemInstruction(request.systemInstruction),
  };
}

function trimBase(url: string): string {
  return url.replace(/\/+$/, "");
}

// ────────────────────────────────────────────────────────────────────────────────
// Response unwrapping
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Turn `{response: <GenerateContentResponse>, traceId}` back into a plain Gemini
 * reply, for a single JSON body or for every event of an SSE stream.
 *
 * A payload that is already unnested is passed through, so a body that does not
 * carry the wrapper is never damaged.
 */
async function unwrap(response: Response): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? "";
  // A header that affirmatively says SSE is streamed without draining it.
  if (contentType.includes("text/event-stream")) return unwrapStream(response);

  /**
   * The header did not say SSE — but it cannot be trusted to mean JSON. The
   * Code Assist frontend (or an interposed gateway) sometimes labels an SSE body
   * `application/json`, or sends no content-type, and routing that to unwrapJson
   * left the per-event `{response:{…}}` wrapper in place: the downstream Gemini
   * transformer then found no `candidates` and emitted a blank reply from a
   * connection the upstream had actually answered. So the body is read once and
   * sniffed by shape, mirroring the fallback layer's SSE guard.
   */
  const text = await response.text();
  const isSse = /^\s*(?:event|data):/m.test(text);
  const replayed = new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  return isSse ? unwrapStream(replayed) : unwrapJsonText(text, response);
}

/**
 * Headers for a re-encoded body. The original length and encoding described
 * bytes that no longer exist; forwarding either makes a client either truncate
 * the reply or try to gunzip plain text.
 */
function bodyHeaders(response: Response): Headers {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return headers;
}

/** Unwrap an already-read JSON body, reusing the source response's status/headers. */
function unwrapJsonText(text: string, source: Response): Response {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    // Not JSON at all — a gateway's HTML, most likely. Hand it back untouched
    // and let the caller's own parse produce the error.
    return new Response(text, {
      status: source.status,
      statusText: source.statusText,
      headers: bodyHeaders(source),
    });
  }

  return new Response(JSON.stringify(inner(payload)), {
    status: source.status,
    statusText: source.statusText,
    headers: bodyHeaders(source),
  });
}

/** The nested reply, or the payload itself when there is no wrapper. */
function inner(payload: unknown): unknown {
  if (payload && typeof payload === "object" && "response" in payload) {
    const nested = (payload as { response?: unknown }).response;
    if (nested !== undefined && nested !== null) return nested;
  }
  return payload;
}

/**
 * Re-frame an SSE stream with each event's payload unwrapped.
 *
 * parseSSE is reused rather than re-implemented because it already handles the
 * framing details that break streams silently — CRLF endings, `data:` split
 * across several lines, and a final event that EOF cuts off before its blank
 * line. The output is canonical `data: …\n\n` frames, which is all any Gemini
 * consumer reads.
 */
function unwrapStream(response: Response): Response {
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const { data } of parseSSE(response)) {
          if (data === "[DONE]") {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            continue;
          }

          let payload: unknown;
          try {
            payload = JSON.parse(data);
          } catch {
            // One malformed chunk is not worth killing a reply that is already
            // half delivered; the rest of the stream still parses.
            continue;
          }

          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(inner(payload))}\n\n`)
          );
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: bodyHeaders(response),
  });
}

// ────────────────────────────────────────────────────────────────────────────────
// Model catalogue
// ────────────────────────────────────────────────────────────────────────────────

interface AvailableModel {
  displayName?: string;
  maxTokens?: number;
  maxOutputTokens?: number;
  recommended?: boolean;
}

interface AvailableModels {
  /** Keyed by model id — an object, not the array every other provider returns. */
  models?: Record<string, AvailableModel | null>;
  /** What the client would select by default; a good id to test a connection with. */
  defaultAgentModelId?: string;
  /** Ids the editor uses for inline completion, not addressable as chat. */
  tabModelIds?: string[];
  /** Ids that answer with an image rather than a reply. */
  imageGenerationModelIds?: string[];
  /** Ids that transcribe audio. Named as full resource paths, unlike the rest. */
  audioTranscriptionModelIds?: string[];
  /** Superseded ids, each pointing at what replaced it. */
  deprecatedModelIds?: Record<string, { newModelId?: string }>;
}

/**
 * Ids that are in the catalogue but cannot serve a request from this account.
 *
 * `gemini-2.5-pro` is advertised, and recommended, and answers `503 No capacity
 * available for model gemini-2.5-pro on the server` every single time — there is
 * nothing in the catalogue payload that says so. The Pro models that do work are
 * `gemini-pro-agent` and `gemini-3.1-pro-low`. Listed rather than dropped, so an
 * account that does have capacity can switch it back on.
 */
const NO_CAPACITY = new Set(["gemini-2.5-pro"]);

/**
 * Turn the catalogue into a model list, with the entries that cannot carry chat
 * traffic switched off rather than hidden.
 *
 * Google classifies its own catalogue — which ids drive inline completion, which
 * generate images, which are deprecated — so those classifications are used
 * instead of pattern-matching on names. Two different treatments, because they
 * are two different situations: an editor-internal id is noise in a model picker
 * and is dropped, while an image or superseded model is a real model the account
 * really has, so it is listed and left disabled. Disabled means routing and the
 * combo builder skip it, a rescan will not silently re-enable it, and a user who
 * knows better can turn it on.
 */
function catalogue(payload: AvailableModels): ModelInfo[] {
  const entries = Object.entries(payload.models ?? {});

  const internal = new Set(payload.tabModelIds ?? []);
  for (const name of payload.audioTranscriptionModelIds ?? []) {
    // Named as a full resource path in this one list, so both spellings go in —
    // the map's key is what will be compared against, and which form it uses is
    // Google's choice, not ours.
    internal.add(name);
    if (name.startsWith("models/")) internal.add(name.slice(7));
  }

  const unusable = new Set([
    ...Object.keys(payload.deprecatedModelIds ?? {}),
    ...(payload.imageGenerationModelIds ?? []),
    ...NO_CAPACITY,
  ]);

  const models: ModelInfo[] = [];

  for (const [id, entry] of entries) {
    if (!id) continue;
    // `chat_*` and `tab_*` are the editor's own completion models. They carry no
    // display name and are in no published list, so the prefix is the only signal.
    if (internal.has(id) || /^(chat|tab)_/.test(id)) continue;

    const model: ModelInfo = { id, name: entry?.displayName?.trim() || id };
    // The catalogue's `maxTokens` is the input context window; keep it so
    // context-aware routing can steer a long request to a larger model.
    if (typeof entry?.maxTokens === "number" && entry.maxTokens > 0) {
      model.contextWindow = entry.maxTokens;
    }
    if (unusable.has(id)) model.enabled = false;
    models.push(model);
  }

  /**
   * Ordered so the top of the list is worth testing against and worth picking:
   * the catalogue's own default first, then the models it marks recommended,
   * then everything else, alphabetical within each group. A plain alphabetical
   * sort would put a two-generation-old id above the current default.
   */
  const rank = (model: ModelInfo): number => {
    if (model.enabled === false) return 3;
    if (model.id === payload.defaultAgentModelId) return 0;
    return payload.models?.[model.id]?.recommended ? 1 : 2;
  };

  return models.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

// ────────────────────────────────────────────────────────────────────────────────
// Project resolution
// ────────────────────────────────────────────────────────────────────────────────

/**
 * The host that answers questions about the account, as opposed to the one that
 * serves traffic.
 *
 * These genuinely differ: generate/stream go to `daily-cloudcode-pa` because the
 * plain host refuses a personal account with a spurious 429 (see the registry
 * entry), while `loadCodeAssist`/`onboardUser` are asked of the plain host, which
 * is what Antigravity does and what onboarding writes against. Both hosts return
 * the same tier and project for the same token, so this is about following the
 * reference client rather than about a difference we depend on.
 */
const ACCOUNT_BASE_URL = "https://cloudcode-pa.googleapis.com/v1internal";

/** Tier ids the Code Assist API uses. Only the free tier changes what we send. */
const FREE_TIER = "free-tier";
const LEGACY_TIER = "legacy-tier";

/**
 * Client identity the API expects.
 *
 * `ANTIGRAVITY` is not cosmetic: Google now refuses Code Assist for individuals
 * to the old gemini-cli client, and the account is only served when it presents
 * as Antigravity — the OAuth client in the registry entry and this ideType are
 * the two halves of that identity, and they have to agree.
 */
const CLIENT_METADATA = {
  ideType: "ANTIGRAVITY",
  platform: "PLATFORM_UNSPECIFIED",
  pluginType: "GEMINI",
} as const;

/**
 * The Antigravity client version string, sent as the User-Agent on every Code
 * Assist call.
 *
 * **This is a per-model gate, and getting it wrong looks exactly like an
 * exhausted quota.** Cloud Code serves *newer* models only to clients at or
 * above a floor — the reference client pins it and says plainly that anything
 * below 2.23.0 is refused for those models — and the refusal reads as an
 * exhausted quota: `429` / `RESOURCE_EXHAUSTED` ("Resource has been exhausted
 * (e.g. check quota)"). That is the reported bug: a brand-new account whose
 * model *test* (which lands on an older/default id) passes, then answers that
 * message the moment it is used with a gated model, even though the account has
 * spent nothing. The version was pinned at 2.9.1, below the 2.23.0 floor, and
 * the split is per model family — a code-assist Claude model answered 200 on the
 * same account while `gemini-3-flash` 429'd.
 *
 * The real client reads the number from Google's hub updater manifest and
 * advertises it inside parentheses as `aidev_client` metadata plus the matching
 * changelist (`cl`). The reference implementation sends:
 *
 *   antigravity/hub/2.35.2 (aidev_client; os_type=darwin; arch=arm64; cl=1029311855)
 *
 * A pinned current value is enough for the API to accept; the changelist is
 * cosmetic but included so the identity is byte-for-byte what Antigravity sends.
 *
 * VERIFY WHEN MODELS START 429ing ON A FRESH ACCOUNT: re-check this against
 * `router-for-me/CLIProxyAPI` → `internal/misc/antigravity_version.go`
 * (`antigravityFallbackVersion` and the `antigravityHubChangelists` map).
 */
const ANTIGRAVITY_VERSION = "2.35.2";
const ANTIGRAVITY_CHANGELIST = "1029311855";
const ANTIGRAVITY_PLATFORM = "os_type=darwin; arch=arm64";
const ANTIGRAVITY_USER_AGENT =
  `antigravity/hub/${ANTIGRAVITY_VERSION} (aidev_client; ${ANTIGRAVITY_PLATFORM}; cl=${ANTIGRAVITY_CHANGELIST})`;

const PROJECT_TTL_MS = 30 * 60 * 1000;
const ONBOARD_POLL_MS = 2_000;
const ONBOARD_TIMEOUT_MS = 60_000;

interface CachedProject {
  projectId: string;
  expiresAt: number;
}

/**
 * Keyed by a digest of the access token, never the token, matching the Copilot
 * executor. Keying by token means a refresh re-resolves — one extra call an hour
 * against a value that is stable — which is the cheap side of the trade against
 * caching a project id past a sign-out.
 */
const projects = new Map<string, CachedProject>();
/** In-flight resolutions, so concurrent first requests make one round trip. */
const pending = new Map<string, Promise<string>>();

function prune(): void {
  const now = Date.now();
  for (const [key, entry] of projects) {
    if (entry.expiresAt <= now) projects.delete(key);
  }
}

async function resolveProject(
  base: string,
  credentials: ConnectionCredentials,
  proxyConfig: ProxyConfig | null
): Promise<string> {
  // An explicitly stored project wins: it is the escape hatch for a Workspace
  // account, whose entitlement is attached to a project Google will not name.
  const preset = credentials.providerSpecificData?.projectId;
  if (typeof preset === "string" && preset.trim()) return preset.trim();

  const token = credentials.accessToken!;
  const key = createHash("sha256").update(token).digest("hex").slice(0, 16);

  prune();
  const cached = projects.get(key);
  if (cached) return cached.projectId;

  const inFlight = pending.get(key);
  if (inFlight) return inFlight;

  const attempt = discoverProject(base, token, proxyConfig)
    .then((projectId) => {
      projects.set(key, { projectId, expiresAt: Date.now() + PROJECT_TTL_MS });
      return projectId;
    })
    .finally(() => pending.delete(key));

  pending.set(key, attempt);
  return attempt;
}

interface Tier {
  id?: string;
  name?: string;
  isDefault?: boolean;
}

interface LoadCodeAssistResponse {
  currentTier?: Tier | null;
  allowedTiers?: Tier[];
  cloudaicompanionProject?: string;
  ineligibleTiers?: Array<{ reasonMessage?: string }>;
}

interface Operation {
  name?: string;
  done?: boolean;
  response?: { cloudaicompanionProject?: { id?: string } };
}

/**
 * A project id named in the environment, as gemini-cli reads it.
 *
 * A numeric value is the project *number*, which the API rejects in a way that
 * looks like a permission problem — worth catching before the round trip.
 */
function envProjectId(): string {
  const value = (
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT_ID ||
    ""
  ).trim();

  if (value && /^\d+$/.test(value)) {
    throw new Error(
      `GOOGLE_CLOUD_PROJECT is set to "${value}", which is a project number. Use the string project id (for example "my-project-123").`
    );
  }

  return value;
}

/**
 * Ask the account which project its Code Assist entitlement lives on, onboarding
 * it first when it has never used Code Assist before.
 *
 * The order here follows gemini-cli's own setup step rather than a shortcut,
 * because this is an internal API that cannot be exercised without a real Google
 * account: matching the reference flow is the only available correctness check.
 */
async function discoverProject(
  base: string,
  token: string,
  proxyConfig: ProxyConfig | null
): Promise<string> {
  const envProject = envProjectId();

  const load = await callMethod<LoadCodeAssistResponse>(
    base,
    "loadCodeAssist",
    {
      cloudaicompanionProject: envProject || undefined,
      metadata: { ...CLIENT_METADATA, duetProject: envProject || undefined },
    },
    token,
    proxyConfig
  );

  if (load.currentTier) {
    if (load.cloudaicompanionProject) return load.cloudaicompanionProject;
    if (envProject) return envProject;
    // On a tier, but with no project on either side. Onboarding cannot conjure
    // one for an account in this state.
    throw ineligible(load);
  }

  const tierId = load.allowedTiers?.find((tier) => tier.isDefault)?.id ?? LEGACY_TIER;

  /**
   * The free tier runs on a project Google manages, and naming one in the
   * onboarding request is a `Precondition Failed` rather than an override.
   */
  const request =
    tierId === FREE_TIER
      ? { tierId, cloudaicompanionProject: undefined, metadata: CLIENT_METADATA }
      : {
          tierId,
          cloudaicompanionProject: envProject || undefined,
          metadata: { ...CLIENT_METADATA, duetProject: envProject || undefined },
        };

  let operation = await callMethod<Operation>(base, "onboardUser", request, token, proxyConfig);

  const startedAt = Date.now();
  while (!operation.done && operation.name) {
    if (Date.now() - startedAt > ONBOARD_TIMEOUT_MS) {
      throw new Error(
        "Gemini Code Assist onboarding did not finish in time — test this connection again in a minute"
      );
    }
    await new Promise((resolve) => setTimeout(resolve, ONBOARD_POLL_MS));
    operation = await getOperation(base, operation.name, token, proxyConfig);
  }

  const onboarded = operation.response?.cloudaicompanionProject?.id;
  if (onboarded) return onboarded;
  if (envProject) return envProject;
  throw ineligible(load);
}

/**
 * Why an account cannot use Code Assist, in the API's own words when it gave
 * any. The fallback names the one thing a user can actually do about it.
 */
function ineligible(load: LoadCodeAssistResponse): Error {
  const reasons = (load.ineligibleTiers ?? [])
    .map((tier) => tier.reasonMessage)
    .filter((reason): reason is string => Boolean(reason))
    .join("; ");

  if (reasons) {
    return new Error(`This Google account cannot use Gemini Code Assist: ${reasons}`);
  }

  return new Error(
    "This Google account has no Gemini Code Assist project. Set GOOGLE_CLOUD_PROJECT to a Cloud project id with the Gemini for Google Cloud API enabled, then test again."
  );
}

/** POST one of the `v1internal:<method>` calls. */
async function callMethod<T>(
  base: string,
  method: string,
  body: unknown,
  token: string,
  proxyConfig: ProxyConfig | null
): Promise<T> {
  return request<T>(
    `${base}:${method}`,
    { method: "POST", body: JSON.stringify(body) },
    method,
    token,
    proxyConfig
  );
}

/** Poll a long-running operation. Its name is already a full resource path. */
async function getOperation(
  base: string,
  name: string,
  token: string,
  proxyConfig: ProxyConfig | null
): Promise<Operation> {
  return request<Operation>(
    `${base}/${name}`,
    { method: "GET" },
    "getOperation",
    token,
    proxyConfig
  );
}

async function request<T>(
  url: string,
  init: RequestInit,
  label: string,
  token: string,
  proxyConfig: ProxyConfig | null
): Promise<T> {
  const response = await proxyFetch(
    url,
    {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        // The account is only served Code Assist when it looks like Antigravity;
        // the ideType in the body and this UA are the two halves of that.
        "User-Agent": ANTIGRAVITY_USER_AGENT,
      },
      // The same egress as the request this is setting up, so a pinned proxy is
      // not bypassed by the pre-flight.
      signal: AbortSignal.timeout(30_000),
    },
    proxyConfig
  );

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    /**
     * Spelled out because these two arrive here, before any model is contacted,
     * and would otherwise surface as an unexplained failure on a connection the
     * user just signed in to.
     */
    const hint =
      response.status === 401
        ? " — the Google sign-in has expired, sign in again for this connection"
        : response.status === 403
          ? " — this Google account has no Gemini Code Assist access"
          : "";
    throw new Error(`Code Assist ${label} failed (HTTP ${response.status})${hint}: ${detail}`);
  }

  return (await response.json()) as T;
}

/** Drop cached project ids. Exported for tests; the cache is self-managing. */
export function clearGeminiCliProjectCache(): void {
  projects.clear();
  pending.clear();
}
