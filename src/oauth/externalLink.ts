/**
 * External-link flow: a login where the provider hands back its own consent URL
 * and the router polls a token endpoint until the user finishes in a browser.
 *
 * Neither of the two grants brouter already speaks is a fit:
 *
 *  - It is not PKCE. There is no authorization code to exchange and no verifier
 *    to hold — the whole point is that the approval happens entirely on the
 *    provider's own site, at a URL the provider itself minted. The `state` that
 *    ties the poll to this login comes *from* the provider, not from a session id
 *    we chose.
 *  - It is not RFC 8628 device code. There is no `device_code`/`user_code` pair
 *    and no verification page to type a code into; the user just opens a link.
 *
 * What it *is*: `POST` a "give me a login" endpoint, get `{ state, authUrl }`
 * back, open `authUrl`, then `GET <tokenPollUrl>?state=…` on a loop while the
 * provider answers "not yet" and finally returns the tokens. CodeBuddy (Tencent's
 * coding CLI) is the provider this exists for; see its registry entry for the
 * concrete URLs.
 *
 * The provider's own envelope is not uniform across its regional backends, so the
 * parsers here accept both a `{ code, data }` wrapper and a bare OAuth body. That
 * is deliberate tolerance, not guesswork: the international and China hosts are
 * documented to differ in exactly this, and a poll that parsed only one shape
 * would silently hang the other.
 */

import type { ProxyConfig } from "../types.js";
import { proxyFetch } from "../net/proxyFetch.js";

/**
 * The `{ code, data }` envelope CodeBuddy's plugin endpoints wrap their payloads
 * in. `code` is `0` on success; anything else carries `msg`.
 */
interface Envelope<T> {
  code?: number;
  msg?: string;
  data?: T;
}

/** Pull the payload out of either `{ code, data }` or a bare object. */
function unwrap<T>(body: any): T | undefined {
  if (body && typeof body === "object" && "data" in body && body.data && typeof body.data === "object") {
    return body.data as T;
  }
  return body as T;
}

async function readJson(response: Response, what: string): Promise<any> {
  const text = await response.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(
      `${what} returned a non-JSON response (${response.status}): ${text.slice(0, 200)}`
    );
  }
  return data;
}

/**
 * Ask the provider for a login: the consent URL to open and the `state` that
 * identifies this attempt in the poll.
 *
 * The `platform` value is what the provider uses to tell a CLI login from its web
 * one; the caller passes it because the provider expects a specific string (the
 * CLI sends `CLI`).
 *
 * `consentParams` are appended to the returned `authUrl`. This provider's sign-in
 * page expects a client `version` and a `loginSessionId`, and the desktop client
 * adds both before opening it; a page opened without them is the page but not the
 * session the token poll is watching. Kept generic — the caller decides what to
 * append — because it is the provider's own convention, not the flow's.
 */
export async function requestAuthState(
  stateUrl: string,
  platform: string,
  headers: Record<string, string> = {},
  consentParams: Record<string, string> = {},
  proxyConfig: ProxyConfig | null = null
): Promise<{ state: string; authUrl: string }> {
  let response: Response;
  try {
    response = await proxyFetch(
      `${stateUrl}?platform=${encodeURIComponent(platform)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...headers,
        },
        body: "{}",
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );
  } catch (error: any) {
    const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
    throw new Error(`Auth state request could not reach ${stateUrl}: ${detail}`);
  }

  const body = await readJson(response, "Auth state request");

  if (!response.ok) {
    throw new Error(
      `Auth state request failed: ${response.status} ${
        body?.msg || body?.error_description || body?.error || ""
      }`.trim()
    );
  }

  const payload = unwrap<{ state?: string; authUrl?: string }>(body);

  if (!payload?.state || !payload?.authUrl) {
    throw new Error(
      `Auth state response missing state/authUrl: ${JSON.stringify(body).slice(0, 200)}`
    );
  }

  let authUrl = payload.authUrl;
  if (Object.keys(consentParams).length) {
    try {
      const url = new URL(authUrl);
      for (const [k, v] of Object.entries(consentParams)) url.searchParams.set(k, v);
      authUrl = url.toString();
    } catch {
      // A malformed URL is the provider's problem to answer for at the browser;
      // the login still works without the extra params on hosts that ignore them.
    }
  }

  return { state: payload.state, authUrl };
}

/**
 * Fetch the account identity a finished sign-in belongs to.
 *
 * Asked *after* the token arrives, with the token: the login itself carries no
 * user id, so the account's uid and enterprise have to be read off the account
 * endpoint. This is what lets a request be attributed to a user and, for a team
 * account, answered as the team rather than the personal one.
 *
 * Best-effort by design: a login that produced a working token but could not be
 * enriched must still succeed. The identity headers are an improvement to the
 * request, not a precondition for it.
 */
export async function fetchLoginIdentity(
  accountUrl: string,
  state: string,
  accessToken: string,
  headers: Record<string, string> = {},
  proxyConfig: ProxyConfig | null = null
): Promise<{ userId?: string; enterpriseId?: string; nickname?: string } | null> {
  let response: Response;
  try {
    response = await proxyFetch(
      `${accountUrl}?state=${encodeURIComponent(state)}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          ...headers,
        },
        signal: AbortSignal.timeout(15_000),
      },
      proxyConfig
    );
  } catch {
    return null;
  }

  if (!response.ok) return null;

  const body = await readJson(response, "Login account").catch(() => null);
  if (!body) return null;

  const payload = unwrap<{
    uid?: string;
    enterpriseId?: string;
    nickname?: string;
    phoneNumber?: string;
  }>(body);

  if (!payload || typeof payload !== "object") return null;

  const result: { userId?: string; enterpriseId?: string; nickname?: string } = {};
  if (typeof payload.uid === "string" && payload.uid) result.userId = payload.uid;
  if (typeof payload.enterpriseId === "string" && payload.enterpriseId.trim()) {
    result.enterpriseId = payload.enterpriseId.trim();
  }
  const name = payload.nickname || payload.phoneNumber;
  if (typeof name === "string" && name) result.nickname = name;

  return Object.keys(result).length ? result : null;
}

/**
 * Poll for the token once the user has been sent to the consent URL.
 *
 * Called on a loop by the dashboard's session poll. "Not approved yet" is the
 * normal answer for as long as the user is still on the provider's page, and it
 * has to stay distinguishable from a real failure — a login that reported an
 * error on the first unapproved poll would fail before the user finished typing
 * their password.
 */
export async function pollAuthToken(
  tokenPollUrl: string,
  state: string,
  headers: Record<string, string> = {},
  proxyConfig: ProxyConfig | null = null
): Promise<
  | { status: "pending" }
  | {
      status: "success";
      accessToken: string;
      refreshToken?: string;
      expiresAt?: string;
      idToken?: string;
    }
  | { status: "error"; error: string }
> {
  let response: Response;
  try {
    const url = `${tokenPollUrl}?state=${encodeURIComponent(state)}`;
    response = await proxyFetch(
      url,
      {
        method: "GET",
        headers: { Accept: "application/json", ...headers },
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );
  } catch (error: any) {
    // A transport failure is a hiccup, not a verdict: the caller retries with its
    // own interval, and the login's own expiry ends it if approval never comes.
    const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
    return { status: "pending" };
  }

  const body = await readJson(response, "Auth token poll").catch(() => ({}) as any);
  const payload = unwrap<{
    access_token?: string;
    accessToken?: string;
    refresh_token?: string;
    refreshToken?: string;
    id_token?: string;
    expires_in?: number;
    expiresIn?: number;
    expiresAt?: string;
  }>(body);

  const accessToken = payload?.access_token || payload?.accessToken;

  // A payload that carries a token is a win regardless of the HTTP status: some
  // gateways answer 200-with-`code:0`, others a plain 200 OAuth body, and the
  // token itself is the one thing that cannot be mistaken.
  if (accessToken) {
    const result: {
      status: "success";
      accessToken: string;
      refreshToken?: string;
      expiresAt?: string;
      idToken?: string;
    } = { status: "success", accessToken };

    // Only what was actually carried: the caller merges this onto stored
    // credentials, where an explicit undefined would erase them.
    const refreshToken = payload?.refresh_token || payload?.refreshToken;
    if (refreshToken) result.refreshToken = refreshToken;
    if (payload?.id_token) result.idToken = payload.id_token;
    // Both spellings: this backend answers its own camelCase shape, while a
    // standard OAuth body would use snake_case, and either can arrive.
    const expiresIn = payload?.expires_in ?? payload?.expiresIn;
    if (payload?.expiresAt) {
      result.expiresAt = payload.expiresAt;
    } else if (expiresIn) {
      result.expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    }

    return result;
  }

  /**
   * "Not approved yet" is the normal answer for as long as the user is still on
   * the provider's page, and it is not always framed as success: this backend
   * answers with a non-zero `code` while the sign-in is pending (11217) and again
   * while the account is still being prepared (12151), both of which mean retry,
   * not fail. They are matched by code rather than by the message text, which is
   * localised and would drift.
   *
   * Everything that is not one of these and carries no token is likewise treated
   * as "keep waiting" — the poll's own deadline is what ends a login nobody
   * finishes, and guessing a failure from an unrecognised shape would end good
   * logins early. The codes below are the only two this backend uses to say
   * "wait", so a login that is actually dead still ends at the deadline.
   */
  const PENDING_CODES = new Set([11217, 12151]);
  const code = typeof body?.code === "number" ? body.code : undefined;
  if (code !== undefined && code !== 0 && !PENDING_CODES.has(code)) {
    const msg = String(body?.msg || "").toLowerCase();
    // A message that names an ended attempt is still worth surfacing over the
    // bare code, since the code alone says nothing to the user.
    if (msg.includes("expire") || msg.includes("invalid") || msg.includes("denied")) {
      return { status: "error", error: body.msg || "Sign-in was rejected" };
    }
    // An unenumerated code with no such wording is treated as pending: the
    // retry path is safe, the give-up path is not.
  }

  return { status: "pending" };
}

/**
 * Refresh an external-link token.
 *
 * Not the RFC 6749 `refresh_token` grant: this provider takes the refresh token
 * in a header of its own (`X-Refresh-Token`) rather than a form field, and expects
 * to be told the caller is the plugin surface (`X-Auth-Refresh-Source`). A body is
 * still sent empty rather than omitted, because the endpoint is a POST that reads
 * the token from headers.
 */
export async function refreshExternalLink(
  refreshUrl: string,
  refreshToken: string,
  headers: Record<string, string> = {},
  refreshHeader = "X-Refresh-Token",
  proxyConfig: ProxyConfig | null = null
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  idToken?: string;
}> {
  let response: Response;
  try {
    response = await proxyFetch(
      refreshUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          [refreshHeader]: refreshToken,
          "X-Auth-Refresh-Source": "plugin",
          ...headers,
        },
        body: "{}",
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );
  } catch (error: any) {
    const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
    throw new Error(`Token refresh could not reach ${refreshUrl}: ${detail}`);
  }

  const text = await response.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(
      `Token refresh returned a non-JSON response (${response.status}): ${text.slice(0, 200)}`
    );
  }

  const payload = unwrap<{
    access_token?: string;
    accessToken?: string;
    refresh_token?: string;
    refreshToken?: string;
    id_token?: string;
    expires_in?: number;
    expiresIn?: number;
    expiresAt?: string;
  }>(body);

  const accessToken = payload?.access_token || payload?.accessToken;
  if (!response.ok || !accessToken) {
    throw new Error(
      `Token refresh failed: ${response.status} ${
        body?.msg || body?.error_description || body?.error || ""
      }`.trim()
    );
  }

  const result: {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: string;
    idToken?: string;
  } = { accessToken };

  const newRefresh = payload?.refresh_token || payload?.refreshToken;
  if (newRefresh) result.refreshToken = newRefresh;
  if (payload?.id_token) result.idToken = payload.id_token;
  const expiresIn = payload?.expires_in ?? payload?.expiresIn;
  if (payload?.expiresAt) {
    result.expiresAt = payload.expiresAt;
  } else if (expiresIn) {
    result.expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  }

  return result;
}
