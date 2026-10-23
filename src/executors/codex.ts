import { createHash } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";
import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";

/**
 * The ChatGPT Codex backend.
 *
 * It is not a normal OpenAI endpoint. It speaks the Responses dialect, but as a
 * closed allow-list rather than a superset: every field it does not expect is a
 * flat 400, and so is every field it expects and does not get. Four things have
 * to be true of a request, and each of them fails in a way that reads like a
 * credentials or account problem rather than a payload one:
 *
 *  - `chatgpt-account-id` names which ChatGPT account the token belongs to. It is
 *    not in the token response — it is a claim inside the id_token, so it has to
 *    be decoded out of the JWT at request time.
 *  - `store` must be present and `false`. Absent is `{"detail":"Store must be set
 *    to false"}`, and so is `true`; the translate layer already sends `false`, so
 *    the only job here is to keep it that way.
 *  - `stream` must be `true` (`forceStream` in the registry entry handles it).
 *  - everything in `REJECTED` must be gone, `session_id` included. The backend
 *    used to require a session id and now refuses one, which is worth spelling
 *    out because it is the reverse of what the field name suggests.
 *
 * Without this executor an OAuth "Sign in with ChatGPT" connection authenticates
 * successfully and then fails every single request.
 */
export class CodexExecutor extends BaseExecutor {
  buildHeaders(credentials: ConnectionCredentials, stream: boolean): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream);

    const accountId = accountIdFrom(credentials);
    if (accountId) headers["chatgpt-account-id"] = accountId;

    return headers;
  }

  transformRequest(
    model: string,
    body: any,
    stream: boolean,
    credentials: ConnectionCredentials
  ): any {
    const transformed = super.transformRequest(model, body, stream, credentials);

    /**
     * Required, and required to be `false`. `toResponses` defaults it to `false`
     * already; a caller that asked for server-side retention cannot have it here,
     * so the value is pinned rather than passed through — an honest `store:true`
     * would fail the whole request instead of just not being honoured.
     */
    transformed.store = false;

    for (const field of REJECTED) delete transformed[field];

    /**
     * The conversation key the backend groups a prompt cache by.
     *
     * The backend accepts `prompt_cache_key` but nothing was sending one, so
     * every turn of a conversation arrived anonymous: the backend still caches
     * automatically, but it has no stated hint that these requests belong
     * together, and an account carrying several conversations at once gives it
     * no way to tell them apart. Derived from the stable head of the
     * conversation, so all its turns agree and no server-side state is invented
     * here — the same reasoning as the Grok CLI entry above.
     */
    if (typeof transformed.prompt_cache_key !== "string" || !transformed.prompt_cache_key) {
      transformed.prompt_cache_key = conversationKey(transformed);
    }

    return transformed;
  }

  /**
   * The account's real model catalogue.
   *
   * Worth doing properly rather than curating, because the slugs here are not
   * OpenAI's public model names and share no pattern with them — a ChatGPT
   * account is served `gpt-5.6-luna` and `gpt-5.6-terra`, and answers `400 The
   * 'gpt-5' model is not supported when using Codex with a ChatGPT account` for
   * every id a reasonable person would guess. The list is also gated by plan, so
   * it genuinely differs between accounts.
   *
   * The generic GET in `discoverModels` cannot read it: entries are keyed `slug`,
   * which `normaliseModelList` does not look at, and the interesting part is the
   * metadata (`visibility`, `priority`) rather than the ids.
   */
  async fetchModels(
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    modelsUrl: string
  ): Promise<ModelInfo[] | null> {
    const headers = this.buildHeaders(credentials, false);
    delete headers["Content-Type"];
    headers.Accept = "application/json";

    const response = await proxyFetch(
      withClientVersion(modelsUrl),
      { method: "GET", headers, signal: AbortSignal.timeout(30_000) },
      proxyConfig
    );

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      throw new Error(`Codex model catalogue failed (HTTP ${response.status}): ${detail}`);
    }

    return catalogue((await response.json()) as CodexCatalogue);
  }

  /**
   * Say what a rejected request actually needs changing.
   *
   * This backend reports its own validation failures as `{"detail": "..."}`, which
   * no other provider does and the base parser has no reason to know about — so
   * the UI showed the literal JSON, `{"detail":"Store must be set to false"}`,
   * with nothing to act on. Two of the messages are worth expanding, because both
   * name a cause the user cannot see: an unsupported model on an account whose
   * catalogue is nothing like OpenAI's public one, and a parameter the caller very
   * likely did not send itself.
   */
  /**
   * Say what a rejected request actually needs changing.
   *
   * The body is read here rather than through `super.parseError`, because this
   * backend uses two envelopes and the base parser can only see through one:
   * validation failures come back as `{"detail": "..."}` — which reached the
   * dashboard as literal JSON, `{"detail":"Store must be set to false"}`, with
   * nothing to act on — while quota failures use `{"error": {...}}` and carry the
   * one useful field in a member the base parser drops.
   */
  async parseError(response: Response): Promise<string> {
    const text = await response.text().catch(() => "");

    let payload: any = null;
    try {
      payload = JSON.parse(text);
    } catch {
      return text.slice(0, 400) || response.statusText || `HTTP ${response.status}`;
    }

    /**
     * A quota failure is the one error here that is nobody's mistake, and the
     * backend says exactly when it lifts. "Out of quota" alone leaves the user
     * guessing whether to wait a minute or a fortnight; on a free plan the answer
     * is often days away, and `plan_type` is what says which of those they are in.
     */
    const quota = payload?.error;
    if (quota?.type === "usage_limit_reached") {
      const when = resetTime(quota.resets_at);
      const plan = typeof quota.plan_type === "string" ? ` on the ${quota.plan_type} plan` : "";
      return `${quota.message || "The usage limit has been reached"}${plan}${when ? ` — resets ${when}` : ""}.`;
    }

    const detail = typeof payload?.detail === "string" ? payload.detail : null;
    if (!detail) {
      return quota?.message || payload?.message || text.slice(0, 400);
    }

    if (/model is not supported when using Codex/i.test(detail)) {
      return `${detail} A ChatGPT account is served Codex's own model ids, not OpenAI's public ones — rescan this connection's models and pick one from the list.`;
    }

    if (/^Unsupported (parameter|service_tier)/i.test(detail)) {
      return `${detail} — the Codex backend accepts a fixed set of fields, so this one has to be dropped rather than forwarded.`;
    }

    return detail;
  }
}

/** A `resets_at` unix timestamp as a date. Anything unparseable says nothing. */
function resetTime(resetsAt: unknown): string | null {
  const seconds = Number(resetsAt);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;

  const at = new Date(seconds * 1000);
  if (Number.isNaN(at.getTime())) return null;

  return `${at.toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

/**
 * A conversation id derived from the part of the request that does not change
 * between its turns: the instructions and the first input item.
 *
 * Hashed so the instructions — which can hold the user's own text — never form
 * the key itself, and truncated so it is a plain token the backend can index.
 */
function conversationKey(body: any): string {
  const instructions = typeof body?.instructions === "string" ? body.instructions.slice(0, 4096) : "";
  const input = Array.isArray(body?.input) ? body.input : [];
  const first = input[0];
  const head =
    typeof first === "string"
      ? first
      : JSON.stringify(first?.content ?? first?.text ?? "").slice(0, 4096);
  return createHash("sha256")
    .update(instructions)
    .update("\u0000")
    .update(head)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Fields the backend refuses. Each one is `400 Unsupported parameter: <name>`,
 * verified against the live endpoint rather than inferred, and each is something
 * the Responses translation legitimately produces for other providers.
 *
 * `session_id` is here for a different reason: it is not sent by anything, but an
 * earlier version of this executor injected one, and the backend now rejects it.
 *
 * Not listed, i.e. accepted: `instructions`, `input`, `prompt_cache_key`,
 * `reasoning`, `include`, `tools`, `parallel_tool_calls`, `tool_choice`, `text`.
 */
const REJECTED = [
  "session_id",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "service_tier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
] as const;

// ────────────────────────────────────────────────────────────────────────────────
// Model catalogue
// ────────────────────────────────────────────────────────────────────────────────

/**
 * The Codex CLI version the catalogue is asked on behalf of.
 *
 * This is not cosmetic and not the same gate as the other CLI providers': the
 * backend filters the catalogue by the version the client claims, against a
 * `minimal_client_version` it publishes on each entry. Asking as an older client
 * is not an error — it is a silently shorter list, and `{"models":[]}` at 0.70.0
 * and below, which would look exactly like an account with no models. Every
 * current model wants 0.144.0, so a comfortably higher value is sent; unlike the
 * grok proxy, nothing here rejects a version for being too new.
 */
const CLIENT_VERSION = "0.200.0";

/** The catalogue URL with the version gate satisfied, if it does not name one. */
function withClientVersion(modelsUrl: string): string {
  try {
    const url = new URL(modelsUrl);
    if (!url.searchParams.has("client_version")) {
      url.searchParams.set("client_version", CLIENT_VERSION);
    }
    return url.toString();
  } catch {
    return modelsUrl;
  }
}

interface CodexModel {
  /** The id to send as `model`. Not `id`, which is why the generic scan misses it. */
  slug?: string;
  display_name?: string;
  description?: string;
  /** `list` is offered by the real client's picker; `hide` is internal. */
  visibility?: string;
  /** The client's own ordering. Lower is more prominent. */
  priority?: number;
}

interface CodexCatalogue {
  models?: CodexModel[];
}

/**
 * Turn the catalogue into a model list, hidden entries listed but switched off.
 *
 * Codex classifies its own catalogue, so that classification is used instead of
 * guessing from names: `visibility: "hide"` covers both an internal review model
 * and a reserve model the picker does not show, neither of which should be the
 * one a connection test speaks for or the load balancer reaches for. They are
 * left in the list rather than dropped because they do serve traffic — an account
 * that wants one can switch it on.
 */
function catalogue(payload: CodexCatalogue): ModelInfo[] {
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const entry of payload.models ?? []) {
    const id = entry?.slug;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);

    const model: ModelInfo = { id, name: entry.display_name?.trim() || id };
    if (entry.visibility === "hide") model.enabled = false;
    models.push(model);
  }

  // The catalogue's own priority, disabled entries last, so the top of the list
  // is what the picker and the connection test should reach for first.
  const rank = (model: ModelInfo): number =>
    model.enabled === false
      ? Number.MAX_SAFE_INTEGER
      : payload.models?.find((m) => m.slug === model.id)?.priority ?? Number.MAX_SAFE_INTEGER - 1;

  return models.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

/**
 * Dig the ChatGPT account id out of the credentials.
 *
 * Checked in order of reliability: an id explicitly captured at login, then the
 * id_token's auth claim, then the access token's. The tokens are read as opaque
 * base64 JSON — no signature check, because this is our own token and the only
 * thing being extracted is a routing hint the server re-validates anyway.
 */
function accountIdFrom(credentials: ConnectionCredentials): string | null {
  const stored = credentials.providerSpecificData?.chatgptAccountId;
  if (typeof stored === "string" && stored) return stored;

  for (const token of [credentials.idToken, credentials.accessToken]) {
    const claims = decodeJwtPayload(token);
    const auth = claims?.["https://api.openai.com/auth"];
    const id =
      (auth && typeof auth === "object" ? (auth as any).chatgpt_account_id : null) ??
      claims?.chatgpt_account_id;
    if (typeof id === "string" && id) return id;
  }

  return null;
}

/** Decode a JWT payload without verifying it. Returns null for anything odd. */
export function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
