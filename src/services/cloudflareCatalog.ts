import type { ModelInfo } from "../types.js";
import { proxyFetch } from "../net/proxyFetch.js";

/**
 * Cloudflare Workers AI's model catalogue.
 *
 * Two things about it are unlike any other provider's, and both are the reason
 * this is a function of its own rather than a shape `normaliseModelList` could
 * grow a branch for:
 *
 *  - the address is in `name` (`@cf/meta/llama-3.1-8b-instruct`) while `id` is
 *    a UUID, so reading `id` yields 73 "models" no request can be routed to;
 *  - the response mixes every task — embeddings, image generation, speech —
 *    into one list, and only text generation can answer a chat completion.
 *
 * It is also paginated, and the catalogue is far larger than one page, so a
 * scan that reads only the first would silently hide most of the account's
 * models.
 */

/** Pages are capped so a misreported total cannot spin here forever. */
const MAX_PAGES = 20;
const PER_PAGE = 100;

export interface CloudflareCatalogAuth {
  /** The API token, without the `account_id:` prefix. */
  token: string;
  /** The account id, already in the URL. */
  url: string;
}

/**
 * Fetch and normalise the catalogue at `url` (an `/ai/models/search` address).
 *
 * Throws on an unusable response so the caller can report Cloudflare's own
 * message — a bad account id and a bad token are both worth reading verbatim.
 */
export async function fetchCloudflareCatalog(
  auth: CloudflareCatalogAuth,
  proxyConfig: Parameters<typeof proxyFetch>[2]
): Promise<ModelInfo[]> {
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = withPage(auth.url, page);
    const response = await proxyFetch(
      url,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${auth.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      throw new Error(`Cloudflare model catalogue failed (HTTP ${response.status}): ${detail}`);
    }

    const payload = (await response.json()) as any;
    const rows: any[] = Array.isArray(payload) ? payload : payload?.result ?? payload?.data ?? [];
    if (rows.length === 0) break;

    for (const row of rows) {
      const id = typeof row === "string" ? row : row?.name || row?.id;
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      if (!isChatCapable(row)) continue;
      seen.add(id);
      models.push({ id, name: prettyName(id) });
    }

    // A short page is the last one. A page of only embeddings is not a stop
    // condition — the next page may hold chat models — so this counts raw rows.
    if (rows.length < PER_PAGE) break;
  }

  return models.sort((a, b) => a.id.localeCompare(b.id));
}

function withPage(base: string, page: number): string {
  const url = new URL(base);
  url.searchParams.set("page", String(page));
  url.searchParams.set("per_page", String(PER_PAGE));
  return url.toString();
}

/**
 * Whether a catalogue row is a text-generation model.
 *
 * Cloudflare tags each entry with `task.name` (`Text Generation`, `Text
 * Embeddings`, `Text-to-Image`, ...). When the field is absent the id is used as
 * a fallback so an older response shape still yields the obvious chat ids.
 */
export function isChatCapable(row: any): boolean {
  if (!row || typeof row !== "object") return true;
  const task = row?.task?.name ?? row?.task ?? row?.type;
  if (typeof task === "string") return /text\s*generation|chat/i.test(task);
  const id = String(row?.name ?? row?.id ?? "");
  return !/embed|rerank|stable-diffusion|whisper|tts|bge|flux|aura|img|img2img|text-to/i.test(id);
}

/** `@cf/meta/llama-3.1-8b-instruct` → `Llama 3.1 8b instruct`. */
export function prettyName(id: string): string {
  // Drop the `@cf/` and the vendor segment: `@cf/meta/llama-3.1-8b-instruct` is
  // addressed by all three, but "Llama 3.1 8B Instruct" is what a person reads.
  const tail = id.replace(/^@[^/]+\/[^/]+\//, "").replace(/[-_]/g, " ");
  return tail.charAt(0).toUpperCase() + tail.slice(1);
}
