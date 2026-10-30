import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";
import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";

/**
 * Cloudflare Workers AI.
 *
 * Two things differ from every other OpenAI-compatible provider, and both are
 * about the account id: it is part of the URL path, and Cloudflare has no
 * per-key account lookup, so nothing else can supply it. The user pastes their
 * key as `account_id:api_token` (the form Cloudflare's own docs use) and it is
 * split here — the token is all that goes over the wire as the credential.
 *
 * The catalogue is also not `/models`: a plain OpenAI-style GET is answered
 * `405 GET not supported for requested URI`. Cloudflare lists models at
 * `/ai/models/search`, in a `result` array, so a scan needs its own call.
 */
export class CloudflareExecutor extends BaseExecutor {
  /** `accountId:token` → the two halves. A missing separator is the usual paste error. */
  private parseKey(credentials: ConnectionCredentials): { accountId: string; token: string } | null {
    const raw = credentials.apiKey || credentials.accessToken || "";
    const sep = raw.indexOf(":");
    if (sep <= 0) return null;
    const accountId = raw.slice(0, sep).trim();
    const token = raw.slice(sep + 1).trim();
    if (!accountId || !token) return null;
    return { accountId, token };
  }

  /**
   * Fill the account id into the path, then let the base executor build the
   * request.
   *
   * The registry base URL carries `{account}` rather than a real id, because the
   * id is per-user data that arrives with the key and is not known when the
   * entry is written. `execute` is overridden rather than `buildUrl` because the
   * key has to be split once and its two halves handed to two different places —
   * the id into the URL, the token into the auth header — and no other hook
   * receives both.
   */
  async execute(
    model: string,
    body: any,
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    baseUrlOverride?: string,
    extraHeaders?: Record<string, string>
  ): Promise<Response> {
    const parsed = this.parseKey(credentials);
    if (!parsed && !baseUrlOverride?.trim()) {
      return new Response(
        JSON.stringify({
          error: {
            message:
              "Cloudflare needs the account id with the key. Paste the key as `account_id:api_token`.",
            type: "invalid_request_error",
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    const base = baseUrlOverride?.trim() || this.config.baseUrl;
    const url = parsed ? base.replace("{account}", encodeURIComponent(parsed.accountId)) : base;

    // Hand the base executor a URL it can use unchanged, plus credentials whose
    // `apiKey` is only the token — so its own header building is already right.
    const tokenOnly: ConnectionCredentials = {
      ...credentials,
      apiKey: parsed ? parsed.token : credentials.apiKey,
      accessToken: parsed ? parsed.token : credentials.accessToken,
    };

    return super.execute(model, body, tokenOnly, proxyConfig, url, extraHeaders);
  }

  /**
   * The catalogue, from Cloudflare's own search endpoint.
   *
   * `discoverModels` would append `/models` and get a 405, so the scan is made
   * here. The account id comes from the key; `modelsUrl` already names the right
   * path (`/ai/models/search`), and only the placeholder has to be filled.
   */
  async fetchModels(
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    modelsUrl: string
  ): Promise<ModelInfo[] | null> {
    const parsed = this.parseKey(credentials);
    if (!parsed) {
      throw new Error(
        "Cloudflare needs the account id with the key. Paste the key as `account_id:api_token`."
      );
    }

    const url = modelsUrl.replace("{account}", encodeURIComponent(parsed.accountId));
    const response = await proxyFetch(
      url,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${parsed.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      throw new Error(`Cloudflare model catalogue failed (HTTP ${response.status}): ${detail}`);
    }

    const payload = (await response.json()) as any;
    // `result` for the account catalogue; `data` on the marketplace variant.
    const rows: any[] = Array.isArray(payload) ? payload : payload?.result ?? payload?.data ?? [];

    const models: ModelInfo[] = [];
    const seen = new Set<string>();
    for (const item of rows) {
      const id = typeof item === "string" ? item : item?.name || item?.id;
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      // Only chat-capable text models belong in a completions router; Workers AI
      // lists embeddings, image and speech models beside them and picking one
      // would fail every request.
      if (!looksChatCapable(item)) continue;
      seen.add(id);
      models.push({ id, name: prettyName(id) });
    }

    return models.sort((a, b) => a.id.localeCompare(b.id));
  }
}

/**
 * Whether a catalogue row is a text-generation model.
 *
 * Cloudflare tags each entry with `task.name` (`Text Generation`, `Text
 * Embeddings`, `Text-to-Image`, ...). When the field is absent the id is used as
 * a fallback so an older response shape still yields the obvious chat ids.
 */
function looksChatCapable(item: any): boolean {
  if (!item || typeof item !== "object") return true;
  const task = item?.task?.name ?? item?.task ?? item?.type;
  if (typeof task === "string") {
    return /text\s*generation|chat/i.test(task);
  }
  const id = String(item?.name ?? item?.id ?? "");
  return !/embed|rerank|stable-diffusion|whisper|tts|bge|flux|aura|img|img2img|text-to/i.test(id);
}

/** `@cf/meta/llama-3.1-8b-instruct` → `llama 3.1 8b instruct`. */
function prettyName(id: string): string {
  const tail = id.replace(/^@[^/]+\//, "").replace(/[-_]/g, " ");
  return tail.charAt(0).toUpperCase() + tail.slice(1);
}
