import { createHash, randomUUID } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";
import type { ConnectionCredentials, ProviderFormat, ProxyConfig } from "../types.js";

/**
 * GitHub Copilot.
 *
 * The device-flow login produces a *GitHub* token (`gho_…`/`ghu_…`), and
 * `api.githubcopilot.com` does not accept one: it wants a short-lived Copilot
 * token minted from it, which expires roughly every half hour. Sending the
 * GitHub token straight through — which is what happened before this executor —
 * is a 401 on every request, so a Copilot connection could be signed in,
 * enabled, and completely unusable.
 *
 * The exchange is cached until just before it expires and shared between
 * concurrent requests, so a busy router mints one token per half hour rather
 * than one per request.
 */
export class CopilotExecutor extends BaseExecutor {
  /**
   * Which of Copilot's three endpoints serves a model.
   *
   * Copilot used to answer every model on `/chat/completions`. It no longer
   * does: the catalogue now spans three surfaces, and a model is served by
   * exactly one of them —
   *
   *   - Claude models  → `/v1/messages`     (Anthropic Messages)
   *   - GPT-5.x / 6.x, Grok, MAI → `/responses`   (OpenAI Responses)
   *   - Gemini, Kimi, and older GPT-4/o-series → `/chat/completions`
   *
   * Posting a Responses-only model to `/chat/completions` (or the reverse) is a
   * 400 from the endpoint, so the request has to be translated, addressed and
   * parsed for the surface the model actually lives on. The mapping is derived
   * from the model id, which is stable and needs no network at routing time; a
   * model the map does not recognise keeps the old Chat-Completions behaviour,
   * which is what every pre-2026 account still serves.
   */
  formatFor(model: string): ProviderFormat {
    const id = model.toLowerCase();

    if (id.startsWith("claude-")) return "claude";

    // OpenAI's Responses surface: the GPT-5.x/6.x line, Grok, and Microsoft's
    // MAI coding models. Anything still on Chat Completions (gpt-4o, o1, o3…)
    // must NOT match here, so the prefix test is deliberately narrow.
    if (
      /^gpt-(5|6)(\.|$|-)/.test(id) ||
      id.startsWith("grok-") ||
      id.startsWith("mai-code-") ||
      id.startsWith("mai-")
    ) {
      return "openai-responses";
    }

    return "openai";
  }

  /** Path each format is served on. ChatGPT's `/responses` has no `/v1`. */
  private static readonly ENDPOINT: Record<string, string> = {
    "openai": "/chat/completions",
    "claude": "/v1/messages",
    "openai-responses": "/responses",
  };

  /**
   * Append the endpoint the model's format lives on to Copilot's host.
   *
   * The registry's `baseUrl` is the bare `https://api.githubcopilot.com`;
   * `resolveUrlForFormat` is where the base executor lets a multi-surface
   * provider decide the path, and this is that decision. A connection that
   * supplied its own full URL (an enterprise proxy ending in one of these
   * paths) is left as-is, so an operator override keeps working.
   */
  protected resolveUrlForFormat(url: string, format: ProviderFormat, baseUrlOverride?: string): string {
    const endpoint = CopilotExecutor.ENDPOINT[format];
    if (!endpoint) return url;
    // Already carries a surface path (operator pointed straight at one).
    if (/\/(chat\/completions|v1\/messages|responses)(\?|$)/.test(url)) return url;
    return url.replace(/\/+$/, "") + endpoint;
  }

  async prepareCredentials(
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null
  ): Promise<ConnectionCredentials> {
    // A user may also paste a GitHub token in as an API key; both are the same
    // thing to the exchange.
    const github = credentials.accessToken || credentials.apiKey;
    if (!github) return credentials;

    const copilot = await exchange(github, proxyConfig);

    /**
     * The Copilot token replaces the GitHub one for this request only — it is
     * never written back to the database, because it is stale within the hour
     * and the stored GitHub token is what can mint another.
     */
    return { ...credentials, accessToken: copilot, apiKey: undefined };
  }

  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    // Copilot logs and rate-limits per request id; it is also what support asks
    // for when a request misbehaves.
    headers["X-Request-Id"] = randomUUID();

    /**
     * An image reaches the model only when the request is declared as a vision
     * request. Without this the attachment is silently ignored, or the whole
     * call is rejected, depending on the model.
     */
    if (hasImage(body)) headers["Copilot-Vision-Request"] = "true";

    /**
     * Copilot bills "agent" turns differently from something a human just typed.
     * A conversation whose last turn is not the user's is a continuation the
     * caller is driving programmatically, which is exactly what `agent` means.
     */
    headers["X-Initiator"] = isAgentTurn(body) ? "agent" : "user";

    return headers;
  }
}

/** GitHub's token-mint endpoint. Not public API, but it is what every editor uses. */
const EXCHANGE_URL = "https://api.github.com/copilot_internal/v2/token";

/** Re-mint this far before the stated expiry rather than racing it. */
const EXPIRY_MARGIN_MS = 60_000;

interface CachedToken {
  token: string;
  expiresAt: number;
}

/**
 * Keyed by a digest of the GitHub token, never the token itself, so nothing that
 * inspects or dumps this map can leak a credential.
 */
const tokens = new Map<string, CachedToken>();

/**
 * Bound on the token table. One entry per GitHub account in use — normally a
 * handful — but an operator pasting and removing keys must not grow it forever.
 */
const MAX_TOKENS = 256;
/** In-flight exchanges, so N concurrent requests mint one token between them. */
const pending = new Map<string, Promise<string>>();

async function exchange(githubToken: string, proxyConfig: ProxyConfig | null): Promise<string> {
  const key = createHash("sha256").update(githubToken).digest("hex").slice(0, 16);

  const cached = tokens.get(key);
  if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return cached.token;

  const inFlight = pending.get(key);
  if (inFlight) return inFlight;

  const attempt = mint(githubToken, proxyConfig)
    .then((minted) => {
      tokens.delete(key);
      tokens.set(key, minted);
      while (tokens.size > MAX_TOKENS) {
        const oldest = tokens.keys().next();
        if (oldest.done) break;
        tokens.delete(oldest.value);
      }
      return minted.token;
    })
    .finally(() => pending.delete(key));

  pending.set(key, attempt);
  return attempt;
}

async function mint(githubToken: string, proxyConfig: ProxyConfig | null): Promise<CachedToken> {
  const response = await proxyFetch(
    EXCHANGE_URL,
    {
      method: "GET",
      headers: {
        // A GitHub token goes to github.com as `token …`, not `Bearer …`.
        Authorization: `token ${githubToken}`,
        Accept: "application/json",
        "User-Agent": "GitHubCopilotChat/0.22.4",
        "Editor-Version": "vscode/1.95.0",
        "Editor-Plugin-Version": "copilot-chat/0.22.4",
      },
      signal: AbortSignal.timeout(20_000),
    },
    proxyConfig
  );

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    /**
     * Worth spelling out: a 401 here means the GitHub sign-in has to be redone,
     * while a 403 usually means the account simply has no Copilot subscription.
     * Both used to surface as an opaque 401 from the chat endpoint instead.
     */
    const hint =
      response.status === 403
        ? " — this GitHub account may not have an active Copilot subscription"
        : response.status === 401
          ? " — the GitHub sign-in has expired, sign in again"
          : "";
    throw new Error(`Copilot token exchange failed (HTTP ${response.status})${hint}: ${detail}`);
  }

  const payload = (await response.json()) as any;
  const token = payload?.token;
  if (typeof token !== "string" || !token) {
    throw new Error("Copilot token exchange returned no token");
  }

  return { token, expiresAt: expiryOf(token, payload?.expires_at) };
}

/**
 * When the minted token stops working.
 *
 * The token itself carries the authoritative answer as `exp=<unix>` inside a
 * semicolon-separated blob (`tid=…;exp=1771511394;…`); `expires_at` is the same
 * value alongside it, and an hour is the documented default when neither is
 * readable. Trusting only the field would leave a token in the cache after the
 * server had already stopped honouring it.
 */
function expiryOf(token: string, expiresAt: unknown): number {
  const fromToken = /(?:^|;)exp=(\d+)/.exec(token)?.[1];
  if (fromToken) return Number(fromToken) * 1000;
  if (typeof expiresAt === "number" && expiresAt > 0) return expiresAt * 1000;
  return Date.now() + 3_600_000;
}

/** Whether any message in the request carries an image part. */
function hasImage(body: any): boolean {
  for (const message of body?.messages ?? []) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part?.type === "image_url" || part?.type === "image") return true;
    }
  }
  return false;
}

/** Whether the last turn came from something other than the user. */
function isAgentTurn(body: any): boolean {
  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return messages[messages.length - 1]?.role !== "user";
}

/** Drop cached tokens. Exported for tests; the cache is otherwise self-managing. */
export function clearCopilotTokenCache(): void {
  tokens.clear();
  pending.clear();
}
