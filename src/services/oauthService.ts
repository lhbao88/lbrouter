import { randomBytes } from "node:crypto";
import type { OAuthSession } from "../types.js";
import { getRegistryEntry } from "../providers/index.js";
import { generatePKCE, buildAuthUrl, exchangeCode } from "../oauth/pkce.js";
import { requestDeviceCode, pollDeviceToken } from "../oauth/deviceCode.js";
import { createConnection, getConnectionById, updateConnection } from "../store/repos.js";
import { config } from "../config.js";

/** In-flight logins. Deliberately in memory: they expire in minutes. */
const sessions = new Map<string, OAuthSession>();
const SESSION_TTL_MS = 15 * 60 * 1000;

function pruneSessions(): void {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.createdAt > SESSION_TTL_MS) sessions.delete(id);
  }
}

export function getSession(id: string): OAuthSession | null {
  pruneSessions();
  return sessions.get(id) ?? null;
}

export function redirectUriFor(): string {
  // HOST is a *bind* address and may be a wildcard. "http://0.0.0.0:20180/…" is
  // not something a browser can open or a provider will accept as a registered
  // redirect, so fall back to loopback for the URL we hand out. PUBLIC_URL covers
  // the reverse-proxy case, where the browser reaches us on another origin.
  const base = config.PUBLIC_URL.trim().replace(/\/+$/, "");
  if (base) return `${base}/api/oauth/callback`;

  const host =
    config.HOST === "0.0.0.0" || config.HOST === "::" || config.HOST === ""
      ? "127.0.0.1"
      : config.HOST;
  // A bare IPv6 literal needs brackets inside a URL.
  const hostPart = host.includes(":") ? `[${host}]` : host;
  return `http://${hostPart}:${config.PORT}/api/oauth/callback`;
}

/**
 * Begin a login. Returns the session the dashboard should poll, plus whatever
 * the user has to act on (a URL to open, or a code to type).
 */
export async function startLogin(
  provider: string,
  label?: string
): Promise<OAuthSession> {
  pruneSessions();

  const entry = getRegistryEntry(provider);
  if (!entry) throw new Error(`Unknown provider: ${provider}`);
  if (!entry.oauth) {
    throw new Error(`${entry.display.name} does not support OAuth login — use an API key`);
  }

  const oauth = entry.oauth;
  const id = randomBytes(16).toString("hex");
  const session: OAuthSession = {
    id,
    provider: entry.id,
    flow: oauth.flow,
    label: label || `${entry.display.name} (OAuth)`,
    createdAt: Date.now(),
    status: "pending",
  };

  if (oauth.flow === "device") {
    if (!oauth.deviceCodeUrl) throw new Error("Provider is missing deviceCodeUrl");

    const device = await requestDeviceCode(oauth.deviceCodeUrl, oauth.clientId, oauth.scopes);
    session.deviceCode = device.deviceCode;
    session.userCode = device.userCode;
    session.verificationUri = device.verificationUriComplete || device.verificationUri;
    session.interval = device.interval;
    session.expiresAt = Date.now() + device.expiresIn * 1000;
  } else {
    if (!oauth.authorizeUrl) throw new Error("Provider is missing authorizeUrl");

    const pkce = generatePKCE(oauth.codeChallengeMethod ?? "S256");
    const redirectUri = redirectUriFor();
    // The state carries the session id so the callback can find its session.
    session.codeVerifier = pkce.codeVerifier;
    session.state = id;
    session.redirectUri = redirectUri;
    session.authUrl = buildAuthUrl(
      oauth.authorizeUrl,
      oauth.clientId,
      redirectUri,
      oauth.scopes,
      pkce.codeChallenge,
      id,
      oauth.extraAuthParams,
      // Must match how the challenge was derived, or the provider rejects the
      // exchange. Defaulting both ends separately only works while they agree.
      oauth.codeChallengeMethod ?? "S256"
    );
  }

  sessions.set(id, session);
  return session;
}

/**
 * Poll a device-code login. Safe to call repeatedly; once it succeeds the
 * session keeps returning the same connection id.
 */
export async function pollLogin(id: string): Promise<OAuthSession> {
  const session = getSession(id);
  if (!session) throw new Error("Login session expired — start again");
  if (session.status !== "pending") return session;
  if (session.flow !== "device") return session;

  if (session.expiresAt && Date.now() > session.expiresAt) {
    session.status = "error";
    session.error = "The device code expired — start the login again";
    return session;
  }

  const entry = getRegistryEntry(session.provider);
  const oauth = entry?.oauth;
  if (!oauth) {
    session.status = "error";
    session.error = "Provider no longer supports OAuth";
    return session;
  }

  let result: Awaited<ReturnType<typeof pollDeviceToken>>;
  try {
    result = await pollDeviceToken(oauth.tokenUrl, oauth.clientId, session.deviceCode!);
  } catch (error: any) {
    /**
     * A dropped poll is not a failed login. The dashboard polls every few
     * seconds while the user is off approving in a browser, so one unreachable
     * request must leave the session pending and simply be tried again; the
     * device code has its own expiry to end it if approval never comes.
     */
    console.warn(`[pollLogin] Poll failed, will retry: ${error.message}`);
    session.error = error.message;
    return session;
  }

  if (result.status === "pending" || result.status === "slow_down") {
    if (result.status === "slow_down") session.interval = result.retryAfter;
    // Clear any note left by an earlier failed poll now that one got through.
    session.error = undefined;
    return session;
  }

  if (result.status === "error") {
    session.status = "error";
    session.error = result.error;
    return session;
  }

  session.connectionId = persistConnection(session, {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    expiresAt: result.expiresAt,
  });
  session.status = "success";
  return session;
}

/**
 * Finish a PKCE login from the browser redirect.
 */
export async function completeCallback(
  state: string,
  code: string
): Promise<OAuthSession> {
  const session = getSession(state);
  if (!session) throw new Error("Login session expired — start again");
  if (session.status === "success") return session;

  const entry = getRegistryEntry(session.provider);
  const oauth = entry?.oauth;
  if (!oauth) throw new Error("Provider no longer supports OAuth");

  try {
    const tokens = await exchangeCode(
      oauth.tokenUrl,
      oauth.clientId,
      session.redirectUri!,
      code,
      session.codeVerifier!
    );

    session.connectionId = persistConnection(session, tokens);
    session.status = "success";
  } catch (error: any) {
    session.status = "error";
    session.error = error.message;
  }

  return session;
}

/**
 * Store the tokens as a connection. When the session was started to re-authorise
 * an existing connection, update that one instead of creating a duplicate.
 */
function persistConnection(
  session: OAuthSession,
  tokens: { accessToken: string; refreshToken?: string; expiresAt?: string; idToken?: string }
): string {
  const entry = getRegistryEntry(session.provider);
  const existing = session.connectionId ? getConnectionById(session.connectionId) : null;

  /**
   * Merged, not replaced. Several providers only hand out a refresh token on
   * the first consent and omit it on every later authorisation; replacing the
   * whole credential object would drop the one already stored and leave a
   * connection that works now and cannot be refreshed later.
   */
  const credentials = {
    ...(existing?.credentials ?? {}),
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
    ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
    lastRefreshAt: new Date().toISOString(),
  };

  if (existing) {
    updateConnection(existing.id, {
      credentials,
      lastError: null,
      cooldownUntil: null,
      enabled: true,
    });
    return existing.id;
  }

  const connection = createConnection({
    provider: session.provider,
    label: session.label,
    authType: "oauth",
    credentials,
    proxyIds: [],
    proxyStrategy: "none",
    enabled: true,
    cooldownUntil: null,
    lastError: null,
    weight: 1,
    priority: 0,
    models: entry?.models ?? [],
  });

  return connection.id;
}

/**
 * Re-authorise an existing OAuth connection, keeping its id (and therefore its
 * combos, proxies and weights) intact.
 */
export async function startReauth(connectionId: string): Promise<OAuthSession> {
  const connection = getConnectionById(connectionId);
  if (!connection) throw new Error("Connection not found");
  if (connection.authType !== "oauth") throw new Error("This connection does not use OAuth");

  const session = await startLogin(connection.provider, connection.label);
  session.connectionId = connectionId;
  return session;
}

/** Public view of a session — never leaks the verifier or device code. */
export function publicSession(session: OAuthSession) {
  return {
    id: session.id,
    provider: session.provider,
    flow: session.flow,
    status: session.status,
    error: session.error,
    connectionId: session.connectionId,
    authUrl: session.authUrl,
    userCode: session.userCode,
    verificationUri: session.verificationUri,
    interval: session.interval,
    expiresAt: session.expiresAt,
  };
}
