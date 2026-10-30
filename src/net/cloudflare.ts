/**
 * Cloudflare Workers AI puts the account id in the URL and takes only the API
 * token as the bearer credential.
 *
 * The dedicated `cloudflare` provider splits `account_id:api_token` in its own
 * executor, but the same address can also be reached through a plain
 * OpenAI-compatible connection — its chat endpoint is OpenAI-shaped, so nothing
 * stops someone adding it that way, and connections created before the provider
 * existed are exactly that. Those keep the whole pasted key in `apiKey`, which
 * would be sent as `Bearer account_id:api_token` and rejected. Both places that
 * build a request therefore run the key through here first.
 */

/** The account-scoped Workers AI path, `.../accounts/<id>/ai/...`. */
const CLOUDFLARE_AI_PATH = /\/accounts\/([^/]+)\/ai\//;

/** Whether this URL is Cloudflare Workers AI. */
export function isCloudflareAiUrl(url: string): boolean {
  return CLOUDFLARE_AI_PATH.test(url);
}

/** The account id in a Workers AI URL, or null. */
export function cloudflareAccountOf(url: string): string | null {
  return url.match(CLOUDFLARE_AI_PATH)?.[1] ?? null;
}

/**
 * The bare token from `account_id:api_token`.
 *
 * Returns the input unchanged when there is no separator, so a key that was
 * already just a token (the dedicated provider's credential, or a user who
 * pasted only the token into a URL that already carries the account) is not
 * mangled. A colon inside the token itself is left alone — only the first one
 * separates.
 */
export function cloudflareToken(key: string | undefined): string | undefined {
  if (!key) return key;
  const sep = key.indexOf(":");
  if (sep <= 0) return key;
  const token = key.slice(sep + 1).trim();
  return token || key;
}

/**
 * The credentials with the account-id prefix removed from whichever field holds
 * the key. Returns the same object when there was nothing to strip, so callers
 * can compare by identity.
 */
export function withoutCloudflareAccount<T extends { apiKey?: string; accessToken?: string }>(credentials: T): T {
  const fromAccess = cloudflareToken(credentials.accessToken);
  if (fromAccess !== credentials.accessToken) return { ...credentials, accessToken: fromAccess };
  const fromKey = cloudflareToken(credentials.apiKey);
  if (fromKey !== credentials.apiKey) return { ...credentials, apiKey: fromKey };
  return credentials;
}
