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
 */
export async function requestAuthState(
  stateUrl: string,
  platform: string,
  headers: Record<string, string> = {}
): Promise<{ state: string; authUrl: string }> {
  let response: Response;
  try {
    response = await fetch(`${stateUrl}?platform=${encodeURIComponent(platform)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...headers,
      },
      body: "{}",
      signal: AbortSignal.timeout(30_000),
    });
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

  return { state: payload.state, authUrl: payload.authUrl };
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
  headers: Record<string, string> = {}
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
    response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(30_000),
    });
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
   * Anything else is "keep waiting" unless the provider says the attempt is dead.
   * A `code` other than 0 with a message is how this backend reports a login that
   * was abandoned or expired; a bare 401/404 mid-poll is the ordinary
   * not-yet-approved answer and must not end the session.
   */
  const code = body?.code;
  if (code !== undefined && code !== 0) {
    const msg = String(body?.msg || "").toLowerCase();
    if (msg.includes("expire") || msg.includes("invalid") || msg.includes("denied")) {
      return { status: "error", error: body.msg || "Sign-in was rejected" };
    }
  }

  if (response.ok) return { status: "pending" };

  if (response.status === 400 || response.status === 401 || response.status === 404) {
    return { status: "pending" };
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
  refreshHeader = "X-Refresh-Token"
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  idToken?: string;
}> {
  let response: Response;
  try {
    response = await fetch(refreshUrl, {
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
    });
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
