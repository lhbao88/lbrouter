/**
 * Cloudflare Turnstile verification for the sign-up form.
 *
 * Turnstile is a CAPTCHA alternative that usually asks the visitor nothing: the
 * widget solves in the background and hands the form a token, which this module
 * posts to Cloudflare's `siteverify` endpoint. A token is single-use and expires
 * after ~5 minutes, so it cannot be replayed.
 *
 * It is *optional*. The feature is on only when the operator has set both the
 * site key (which the browser needs to render the widget) and the secret key
 * (which only this server needs). With either unset, {@link turnstileRequired}
 * is false and callers skip the check entirely, so a deployment that never
 * touches this setting behaves exactly as before.
 *
 * Verification is fail-closed *when enabled*: a network error or a rejected
 * token refuses the sign-up. That is the right call for a gate whose whole
 * purpose is to keep bots out — a CAPTCHA that fails open is not a CAPTCHA.
 */
import { turnstileKeys } from "../settings.js";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Whether Turnstile is configured (both keys present). */
export function turnstileRequired(): boolean {
  const { siteKey, secretKey } = turnstileKeys();
  return Boolean(siteKey && secretKey);
}

/** The public site key shown to the browser, or "" when Turnstile is off. */
export function turnstileSiteKey(): string {
  const { siteKey } = turnstileKeys();
  return turnstileRequired() ? siteKey : "";
}

export type TurnstileResult = { ok: true } | { ok: false; error: string };

/**
 * Verify a token from the client widget against Cloudflare.
 *
 * `remoteIp` is optional but recommended: Cloudflare checks it against the
 * address that solved the challenge, which makes a stolen token harder to
 * replay from elsewhere. When the caller cannot derive an IP, it is simply
 * omitted.
 */
export async function verifyTurnstile(token: string, remoteIp?: string | null): Promise<TurnstileResult> {
  const { secretKey } = turnstileKeys();
  if (!secretKey) return { ok: false, error: "Turnstile is not configured." };
  if (!token) return { ok: false, error: "Please complete the verification challenge." };

  const form = new URLSearchParams();
  form.set("secret", secretKey);
  form.set("response", token);
  if (remoteIp) form.set("remoteip", remoteIp);

  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, error: "Could not verify the challenge. Please try again." };
    const data = (await res.json()) as { success?: boolean; "error-codes"?: string[] };
    if (data.success) return { ok: true };
    // The error codes are for the operator's logs, not the visitor; the visitor
    // gets one plain message rather than an internal code.
    return { ok: false, error: "Verification failed. Please refresh and try again." };
  } catch {
    // Timeout or network failure: fail closed, but with a retry-friendly message.
    return { ok: false, error: "Could not reach the verification service. Please try again." };
  }
}
