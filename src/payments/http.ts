/**
 * Helpers shared by the provider adapters.
 *
 * Credentials are typed into the admin settings form, where a pasted "Bearer "
 * prefix or a PEM that lost its newlines in a single-line input is the fault
 * most likely to happen — and the failure it causes reads as "authentication
 * failed" from the provider, which sends an operator hunting for the wrong
 * problem. `clean` and `normalizePem` undo what is safely redundant;
 * `describeFailure` turns a provider error body into one line that names the
 * fault instead of dumping HTML.
 */
import { resolvedPublicUrl } from "../settings.js";

/** Trim, and drop a pasted "Bearer " prefix. */
export function clean(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/^Bearer\s+/i, "");
}

/**
 * A PEM key that came through a single-line form field (or a `.env` value with
 * literal `\n` escapes) lost its newlines. `crypto` needs the base64 body
 * wrapped; this restores the standard 64-column armour without touching a key
 * that still has its newlines.
 */
export function normalizePem(pem: string): string {
  const trimmed = clean(pem).replace(/\\n/g, "\n");
  const match = trimmed.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
  if (!match) return trimmed;
  const body = match[2].replace(/\s+/g, "");
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${match[1]}-----\n${lines.join("\n")}\n-----END ${match[1]}-----\n`;
}

/**
 * A decimal money string ("10.00", "9.5", "1000") as an integer ×1e6, without
 * a trip through floating point. Null for anything that is not a plain
 * non-negative decimal.
 */
export function parseDecimalMicros(value: unknown): number | null {
  if (value == null) return null;
  const text = String(value).trim().replace(/,/g, "");
  const match = text.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  return Number(match[1]) * 1_000_000 + Number(((match[2] ?? "") + "000000").slice(0, 6));
}

/** Micro-units as a two-decimal display string ("25.00"), the form PayPal and Waffo take. */
export function formatMicros(micros: number): string {
  return (Math.round(micros / 10_000) / 100).toFixed(2);
}

/** The absolute URL a provider must be pointed at for its webhooks. */
export function webhookUrl(providerId: string): string {
  return `${resolvedPublicUrl()}/api/payments/${providerId}/webhook`;
}

/**
 * One line describing a non-2xx provider response, with the provider's own
 * message when it has one. Never includes request headers, so a credential
 * cannot end up in a payment order's `error` column or the admin UI.
 */
export async function describeFailure(res: Response, provider: string): Promise<string> {
  let detail = "";
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text);
      detail =
        json?.message ||
        json?.error_description ||
        json?.error?.message ||
        (typeof json?.error === "string" ? json.error : "") ||
        json?.details?.[0]?.description ||
        text;
    } catch {
      detail = text;
    }
  } catch {
    /* body unreadable; the status is all we have */
  }
  const flat = String(detail).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return `${provider} returned ${res.status}${flat ? `: ${flat}` : ""}`;
}

/** A bounded wait: a hung provider must not hold a portal request or a webhook forever. */
const TIMEOUT_MS = 20_000;

/** POST a JSON body. `body` may be a pre-serialized string when the bytes matter. */
export function postJson(url: string, body: unknown, headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

export function getJson(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/** POST a form-encoded body (Stripe's API, PayPal's token endpoint). */
export function postForm(url: string, body: URLSearchParams | string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: body.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}
