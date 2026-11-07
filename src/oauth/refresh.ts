import type { Connection, ConnectionCredentials, ProviderOAuthConfig, ProxyConfig } from "../types.js";
import { updateConnection, getConnectionById } from "../store/repos.js";
import { resolveProxyConfig } from "../net/resolveProxy.js";
import { proxyFetch } from "../net/proxyFetch.js";
import { refreshExternalLink } from "./externalLink.js";

// Refresh lock per connection (prevent concurrent refresh)
const refreshLocks = new Map<string, Promise<ConnectionCredentials>>();

/**
 * A refresh that failed.
 *
 * `permanent` separates "the grant is gone, the user must sign in again" from
 * "the network hiccuped". They need opposite handling: retrying a revoked
 * refresh token forever is pointless, and giving up on a timeout would sign the
 * user out over a blip.
 */
export class OAuthRefreshError extends Error {
  readonly permanent: boolean;
  constructor(message: string, permanent: boolean) {
    super(message);
    this.name = "OAuthRefreshError";
    this.permanent = permanent;
  }
}

/**
 * OAuth 2 error codes that mean the grant itself is no longer usable (RFC 6749
 * §5.2). Anything else — a 500, a 429, a dropped connection — is worth retrying.
 */
const PERMANENT_CODES = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
]);

/**
 * Refresh access token using refresh token
 */
export async function refreshToken(
  tokenUrl: string,
  clientId: string,
  refreshToken: string,
  proxyConfig: ProxyConfig | null = null,
  clientSecret?: string
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  idToken?: string;
}> {
  const params = new URLSearchParams({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });

  // See ProviderOAuthConfig.clientSecret: the providers that need one on the
  // exchange need it on every refresh too, and omitting it here turns a working
  // connection into a permanent invalid_client the first time its token expires.
  if (clientSecret) params.set("client_secret", clientSecret);

  let response: Response;
  try {
    // Same egress as the requests this token will authenticate: when a
    // connection is pinned to a proxy, refreshing straight out of the host
    // either leaks the real IP or fails outright on a locked-down network.
    response = await proxyFetch(
      tokenUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: params.toString(),
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );
  } catch (error: any) {
    const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
    throw new OAuthRefreshError(`Token refresh could not reach ${tokenUrl}: ${detail}`, false);
  }

  if (!response.ok) {
    const text = await response.text();
    let code = "";
    try {
      code = String(JSON.parse(text)?.error ?? "");
    } catch {
      // Not every server answers JSON; fall back to matching the raw body.
      code = PERMANENT_CODES.has(text.trim()) ? text.trim() : "";
    }
    // 400 with invalid_grant is how every provider says "sign in again".
    const permanent = PERMANENT_CODES.has(code) || response.status === 401;
    throw new OAuthRefreshError(
      `Token refresh failed: ${response.status} ${text.slice(0, 300)}`,
      permanent
    );
  }

  const data = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
  };

  if (!data.access_token) {
    throw new OAuthRefreshError(
      "Token refresh succeeded but returned no access_token",
      false
    );
  }

  const result: {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: string;
    idToken?: string;
  } = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken, // Use new or keep old
  };

  // Only report what the response actually carried. Passing `undefined` through
  // would erase a previously stored id token, and — worse — erase expiresAt,
  // after which the connection is never considered for refresh again and simply
  // dies at the next expiry.
  if (data.id_token) result.idToken = data.id_token;
  if (data.expires_in) {
    result.expiresAt = new Date(Date.now() + data.expires_in * 1000).toISOString();
  }

  return result;
}

/**
 * Refresh connection credentials with lock (prevent concurrent refresh)
 */
export async function refreshConnectionToken(
  connection: Connection,
  tokenUrl: string,
  clientId: string,
  clientSecret?: string,
  /**
   * A provider whose refresh is not the RFC 6749 grant. When set, `tokenUrl` and
   * `clientId` are ignored and the provider's own refresh endpoint is used
   * instead — CodeBuddy's header-carried refresh token is the case this exists
   * for. See `refreshExternalLink`.
   */
  externalLink?: Pick<ProviderOAuthConfig, "refreshUrl" | "refreshHeader" | "staticHeaders" | "postExchange" | "refreshProtocol">
): Promise<ConnectionCredentials> {
  // Check if refresh already in progress
  const existingLock = refreshLocks.get(connection.id);
  if (existingLock) {
    console.log(`[refreshConnectionToken] Waiting for existing refresh: ${connection.id}`);
    return existingLock;
  }

  const lockPromise = (async () => {
    const { refreshToken: oldRefreshToken } = connection.credentials;
    if (!oldRefreshToken) {
      throw new OAuthRefreshError(
        `No refresh token stored for ${connection.label}; sign in again`,
        true
      );
    }

    console.log(`[refreshConnectionToken] Refreshing token for: ${connection.label}`);

    let newTokens: {
      accessToken: string;
      refreshToken?: string;
      expiresAt?: string;
      idToken?: string;
    };
    if (externalLink?.postExchange === "cline") {
      /**
       * Cline's own refresh, not the issuer's: the stored token is already the
       * account's pair (the login traded the WorkOS token away), and refreshing it
       * means Cline's endpoint with Cline's body. It rotates the refresh token, so
       * what comes back replaces what was stored.
       */
      const { refreshClineAccount } = await import("./cline.js");
      try {
        const account = await refreshClineAccount(oldRefreshToken, resolveProxyConfig(connection));
        newTokens = {
          accessToken: `workos:${account.accessToken}`,
          refreshToken: account.refreshToken,
          expiresAt: account.expiresAt,
        };
      } catch (error: any) {
        const text = String(error?.message || "");
        // 401/403, and a 400 naming the token invalid, are the sign-in gone.
        const permanent = /\b(400|401|403)\b/.test(text) && /invalid|expired|revoked|unauthorized|lapsed/i.test(text);
        throw new OAuthRefreshError(text, permanent);
      }
    } else if (externalLink?.refreshProtocol === "perch") {
      /**
       * Perch's Supabase project refreshes with a JSON body (a form body is
       * rejected `bad_json`), so it cannot go through `refreshToken()`. It
       * rotates the refresh token, so what comes back replaces what was stored.
       */
      const { refreshPerchToken } = await import("./perch.js");
      try {
        const tokens = await refreshPerchToken(oldRefreshToken, resolveProxyConfig(connection));
        newTokens = {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
        };
      } catch (error: any) {
        const text = String(error?.message || "");
        // Supabase answers 400 for a dead refresh token; a transport hiccup is
        // worth retrying, so only a clearly rejected grant is permanent.
        const permanent = /invalid|expired|revoked|refresh token/i.test(text) && /\b400\b/.test(text);
        throw new OAuthRefreshError(text, permanent);
      }
    } else if (externalLink?.refreshUrl) {
      try {
        newTokens = await refreshExternalLink(
          externalLink.refreshUrl,
          oldRefreshToken,
          externalLink.staticHeaders,
          externalLink.refreshHeader,
          resolveProxyConfig(connection)
        );
      } catch (error: any) {
        /**
         * The token endpoint answering 4xx is how this provider says the grant is
         * gone; a transport failure is worth another try. The message is the only
         * signal available — the endpoint does not speak OAuth error codes — so a
         * 4xx is read as permanent and everything else as transient.
         */
        const text = String(error?.message || "");
        const permanent = /\b(400|401|403)\b/.test(text);
        throw new OAuthRefreshError(text, permanent);
      }
    } else {
      newTokens = await refreshToken(
        tokenUrl,
        clientId,
        oldRefreshToken,
        resolveProxyConfig(connection),
        clientSecret
      );
    }

    /**
     * Merge onto whatever is in the store *now*, not onto the copy this call
     * started with. That copy can be minutes old — a parallel request may have
     * rotated the refresh token already — and rewriting it would put a dead
     * token back.
     */
    const current = getConnectionById(connection.id);
    if (!current) {
      throw new OAuthRefreshError(
        `Connection ${connection.id} was removed during refresh`,
        true
      );
    }

    const updatedCredentials: ConnectionCredentials = {
      ...current.credentials,
      ...newTokens,
      lastRefreshAt: new Date().toISOString(),
    };

    updateConnection(connection.id, {
      credentials: updatedCredentials,
      lastError: null,
    });

    console.log(`[refreshConnectionToken] Token refreshed for: ${connection.label}`);

    return updatedCredentials;
  })();

  /**
   * The lock is registered outside the async function and cleared by identity.
   *
   * Releasing it in a `finally` *inside* the function ran before this `set` on
   * any path that threw before its first await — leaving the map holding a
   * permanently rejected promise, so every later refresh of that connection
   * replayed the same old failure and could never recover.
   */
  refreshLocks.set(connection.id, lockPromise);
  const release = () => {
    if (refreshLocks.get(connection.id) === lockPromise) {
      refreshLocks.delete(connection.id);
    }
  };
  lockPromise.then(release, release);

  return lockPromise;
}

/**
 * Refresh a connection using the OAuth config from its provider registry entry.
 * This is the entry point used on the request path — callers do not need to know
 * the provider's token URL or client id.
 */
export async function ensureFreshConnection(connection: Connection): Promise<Connection> {
  if (connection.authType !== "oauth") return connection;

  const { getRegistryEntry } = await import("../providers/index.js");
  const entry = getRegistryEntry(connection.provider);
  const oauth = entry?.oauth;
  if (!oauth) return connection;

  return maybeRefreshConnection(
    connection,
    oauth.tokenUrl,
    oauth.clientId,
    oauth.refreshLeadMs,
    oauth.clientSecret,
    // Present only for the providers whose refresh is not the RFC 6749 grant.
    oauth.refreshUrl || oauth.postExchange || oauth.refreshProtocol
      ? {
          refreshUrl: oauth.refreshUrl,
          refreshHeader: oauth.refreshHeader,
          staticHeaders: oauth.staticHeaders,
          postExchange: oauth.postExchange,
          refreshProtocol: oauth.refreshProtocol,
        }
      : undefined
  );
}

/** Park a connection so the balancer stops choosing it for a while. */
function cooldown(connectionId: string, ms: number, error: string): void {
  updateConnection(connectionId, {
    cooldownUntil: new Date(Date.now() + ms).toISOString(),
    lastError: error,
  });
}

/**
 * Check if connection needs token refresh (called by executor)
 */
export async function maybeRefreshConnection(
  connection: Connection,
  tokenUrl: string,
  clientId: string,
  refreshLeadMs?: number,
  clientSecret?: string,
  externalLink?: Pick<ProviderOAuthConfig, "refreshUrl" | "refreshHeader" | "staticHeaders" | "postExchange" | "refreshProtocol">
): Promise<Connection> {
  const { expiresAt, refreshToken } = connection.credentials;

  if (!expiresAt || !refreshToken) {
    return connection; // No refresh needed/possible
  }

  const expiresAtMs = new Date(expiresAt).getTime();
  const now = Date.now();
  // 5 minutes of slack by default: long enough to cover a slow request, short
  // enough that short-lived tokens are not refreshed on every single call.
  const leadTimeMs = refreshLeadMs ?? 5 * 60 * 1000;

  // Refresh if expiring soon
  if (expiresAtMs - now < leadTimeMs) {
    try {
      const newCredentials = await refreshConnectionToken(
        connection,
        tokenUrl,
        clientId,
        clientSecret,
        externalLink
      );
      return {
        ...connection,
        credentials: newCredentials,
      };
    } catch (error: any) {
      const permanent = error instanceof OAuthRefreshError && error.permanent;
      console.error(
        `[maybeRefreshConnection] Refresh failed for ${connection.label}: ${error.message}`
      );

      if (permanent) {
        /**
         * The grant is gone. Sending the request anyway just buys an opaque 401
         * from the provider, so fail here with a message that says what to do —
         * and park the connection so fallback moves on to another one instead
         * of retrying a dead grant on every request.
         */
        const message = `Sign in again for ${connection.label}: ${error.message}`;
        cooldown(connection.id, 15 * 60 * 1000, message);
        throw new OAuthRefreshError(message, true);
      }

      // Transient: the stored token may still have minutes of life left, so the
      // request is worth attempting. Record why, without hiding the reason.
      updateConnection(connection.id, { lastError: error.message });
      return connection;
    }
  }

  return connection;
}
