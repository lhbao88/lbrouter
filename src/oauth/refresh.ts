import type { Connection, ConnectionCredentials } from "../types.js";
import { updateConnection, getConnectionById } from "../store/repos.js";

// Refresh lock per connection (prevent concurrent refresh)
const refreshLocks = new Map<string, Promise<ConnectionCredentials>>();

/**
 * Refresh access token using refresh token
 */
export async function refreshToken(
  tokenUrl: string,
  clientId: string,
  refreshToken: string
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

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: params.toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token refresh failed: ${response.status} ${text}`);
  }

  const data = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
  };

  if (!data.access_token) {
    throw new Error("Token refresh succeeded but returned no access_token");
  }

  const result: any = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken, // Use new or keep old
    idToken: data.id_token,
  };

  if (data.expires_in) {
    const expiresAt = new Date(Date.now() + data.expires_in * 1000);
    result.expiresAt = expiresAt.toISOString();
  }

  return result;
}

/**
 * Refresh connection credentials with lock (prevent concurrent refresh)
 */
export async function refreshConnectionToken(
  connection: Connection,
  tokenUrl: string,
  clientId: string
): Promise<ConnectionCredentials> {
  // Check if refresh already in progress
  const existingLock = refreshLocks.get(connection.id);
  if (existingLock) {
    console.log(`[refreshConnectionToken] Waiting for existing refresh: ${connection.id}`);
    return existingLock;
  }

  // Create lock
  const lockPromise = (async () => {
    try {
      const { refreshToken: oldRefreshToken } = connection.credentials;
      if (!oldRefreshToken) {
        throw new Error("No refresh token available");
      }

      console.log(`[refreshConnectionToken] Refreshing token for: ${connection.label}`);

      const newTokens = await refreshToken(tokenUrl, clientId, oldRefreshToken);

      // Update connection with new credentials
      const updatedCredentials: ConnectionCredentials = {
        ...connection.credentials,
        accessToken: newTokens.accessToken,
        refreshToken: newTokens.refreshToken || oldRefreshToken,
        expiresAt: newTokens.expiresAt,
        idToken: newTokens.idToken,
      };

      // Re-fetch connection to avoid race condition
      const current = getConnectionById(connection.id);
      if (current) {
        await updateConnection(connection.id, {
          credentials: updatedCredentials,
        });
      }

      console.log(`[refreshConnectionToken] Token refreshed for: ${connection.label}`);

      return updatedCredentials;
    } finally {
      // Release lock
      refreshLocks.delete(connection.id);
    }
  })();

  refreshLocks.set(connection.id, lockPromise);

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
    oauth.refreshLeadMs
  );
}

/**
 * Check if connection needs token refresh (called by executor)
 */
export async function maybeRefreshConnection(
  connection: Connection,
  tokenUrl: string,
  clientId: string,
  refreshLeadMs?: number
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
      const newCredentials = await refreshConnectionToken(connection, tokenUrl, clientId);
      return {
        ...connection,
        credentials: newCredentials,
      };
    } catch (error: any) {
      console.error(`[maybeRefreshConnection] Refresh failed: ${error.message}`);
      // Return original connection on error (will fail at request time)
      return connection;
    }
  }

  return connection;
}
