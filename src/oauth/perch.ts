/**
 * Perch AI (chat.perchai.app) — sign in through the app's own Supabase project.
 *
 * Perch has no API keys and no OAuth grant of its own. Its web app and CLI both
 * authenticate against a **Supabase** project (OpenID style: Google or GitHub),
 * and every chat request carries that Supabase *access token* as a bearer. The
 * token is a normal JWT with a refresh token, so it can be kept alive without
 * asking the user to sign in again.
 *
 * The sign-in is a browser PKCE grant with a **loopback** redirect, which is
 * exactly what the official CLI does (`~/.perch/cli-auth-session.json` holds the
 * same pair). brouter runs the grant itself rather than borrowing the CLI's file:
 *
 *   GET  {supabase}/auth/v1/authorize?provider=google|github&redirect_to=<loopback>
 *        &code_challenge=<S256 of our verifier>
 *   -> browser approves at Google/GitHub -> redirected to the loopback with ?code
 *   POST {supabase}/auth/v1/token?grant_type=pkce   (JSON {auth_code, code_verifier})
 *   -> { access_token, refresh_token, expires_in, user }
 *
 * Two details make this module its own thing rather than a `pkce` registry entry:
 *
 *  1. **The token exchange is JSON, not form-encoded.** Supabase's token endpoint
 *     answers a form body with `400 bad_json`. `exchangeCode`/`refreshToken` in
 *     `pkce.ts`/`refresh.ts` send form bodies, so both are reimplemented here.
 *  2. **The authorize host is not a client's consent page but Supabase's own
 *     `/authorize`**, which takes a `provider` query param instead of a `client_id`.
 *
 * It needs the browser on the same machine as brouter (the redirect lands on
 * *its* loopback, which is what `captureLoopbackCode` provides). A public
 * deployment cannot use it; see the registry entry's `publicDeployment`.
 */
import type { ProxyConfig } from "../types.js";
import { proxyFetch } from "../net/proxyFetch.js";
import { generatePKCE } from "./pkce.js";
import { captureLoopbackCode, type LoopbackCapture } from "./loopback.js";

export const PERCH_SUPABASE_URL = "https://zlfuvsfjtgsdtqcaykia.supabase.co";
/** The publishable (public) key Supabase requires on every auth call. */
export const PERCH_SUPABASE_ANON_KEY = "sb_publishable_w4R_pNkUpygBFIljZCoOlA_67ACg0FO";
export const PERCH_APP_URL = "https://app.perchai.app";

export interface PerchTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  /** The account's email, when Supabase reported it. */
  email?: string;
  /** The stable user id (JWT `sub`), for display and de-duplication. */
  userId?: string;
}

export interface PerchLogin {
  /** The Supabase consent URL to open in a browser. */
  authUrl: string;
  /** The redirect URI quoted to Supabase (a loopback, listened on only locally). */
  redirectUri: string;
  /** The PKCE verifier that finishes the exchange — kept on the session. */
  codeVerifier: string;
  /**
   * Resolves once the browser is redirected back. Null on a public deployment,
   * where nothing listens and the user pastes the URL back instead.
   */
  result: Promise<{ code: string; state: string }> | null;
  /** Release the loopback port (a no-op when none was opened). */
  close: () => void;
  /** Exchange a captured code for the account's token pair. */
  exchange: (code: string, proxy: ProxyConfig | null) => Promise<PerchTokens>;
}

/** Read the `sub`/`email`/`exp` out of a decoded Supabase access token. */
function decodeAccessToken(token: string): { sub?: string; email?: string; exp?: number } {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    return {
      sub: typeof payload.sub === "string" ? payload.sub : undefined,
      email: typeof payload.email === "string" ? payload.email : undefined,
      exp: Number.isFinite(payload.exp) ? payload.exp : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Supabase's token endpoint is JSON-only and names the code `auth_code`; this is
 * the one exchange every Perch login (and every refresh) goes through.
 */
async function supabaseToken(
  grant: "pkce" | "refresh_token",
  body: Record<string, string>,
  proxy: ProxyConfig | null
): Promise<PerchTokens> {
  const response = await proxyFetch(
    `${PERCH_SUPABASE_URL}/auth/v1/token?grant_type=${grant}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        apikey: PERCH_SUPABASE_ANON_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    },
    proxy
  );

  const data = (await response.json().catch(() => null)) as any;
  if (!response.ok) {
    const said = typeof data?.msg === "string" ? data.msg : `HTTP ${response.status}`;
    throw new Error(`Perch sign-in failed: ${said}`);
  }
  if (typeof data?.access_token !== "string" || !data.access_token) {
    throw new Error("Perch sign-in returned no session token");
  }

  const decoded = decodeAccessToken(data.access_token);
  const expiresAt =
    Number.isFinite(data.expires_in)
      ? new Date(Date.now() + data.expires_in * 1000).toISOString()
      : decoded.exp
        ? new Date(decoded.exp * 1000).toISOString()
        : undefined;

  return {
    accessToken: data.access_token,
    ...(typeof data.refresh_token === "string" && data.refresh_token
      ? { refreshToken: data.refresh_token }
      : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(decoded.email || data.user?.email
      ? { email: decoded.email ?? data.user.email }
      : {}),
    ...(decoded.sub || data.user?.id ? { userId: decoded.sub ?? data.user.id } : {}),
  };
}

/**
 * Start a Perch sign-in. The loopback redirect is what the Supabase project
 * accepts (the CLI registers it), and the PKCE verifier proves this session owns
 * the code that comes back.
 *
 * `manualRedirectUri` switches it to the paste-back mode used on a deployment:
 * nothing listens on that URI (it resolves on the *user's* machine), the consent
 * page redirects there, the browser shows an error page, and the user pastes the
 * URL back — `finishPerchLogin` then exchanges the code. Returns `result: null`
 * in that mode, since no listener will ever fire.
 */
export async function beginPerchLogin(
  proxy: ProxyConfig | null,
  provider: "google" | "github" = "google",
  manualRedirectUri?: string
): Promise<PerchLogin> {
  const pkce = generatePKCE("S256");

  // Supabase accepts the redirect on any loopback port (the project treats the
  // client as an installed app, RFC 8252 §7.3). On a local run a listener
  // captures the code; on a deployment the redirect is quoted to Supabase but
  // never listened on — the user pastes the URL back instead.
  const capture = manualRedirectUri ? null : await openLoopback();
  const redirectUri = manualRedirectUri ?? capture!.redirectUri;

  const params = new URLSearchParams({
    provider,
    redirect_to: redirectUri,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: "s256",
  });
  const authUrl = `${PERCH_SUPABASE_URL}/auth/v1/authorize?${params.toString()}`;

  return {
    authUrl,
    redirectUri,
    codeVerifier: pkce.codeVerifier,
    result: capture?.result ?? null,
    close: capture?.close ?? (() => {}),
    exchange: (code, p) =>
      supabaseToken(
        "pkce",
        { auth_code: code, code_verifier: pkce.codeVerifier },
        p ?? proxy
      ),
  };
}

/**
 * Exchange a code the user pasted back (public deployment). Same JSON grant the
 * listener path uses; only how the code was obtained differs.
 */
export async function finishPerchLogin(
  code: string,
  codeVerifier: string,
  proxy: ProxyConfig | null
): Promise<PerchTokens> {
  return supabaseToken("pkce", { auth_code: code, code_verifier: codeVerifier }, proxy);
}

/** Bind a loopback listener, retrying on a taken port. */
async function openLoopback(): Promise<LoopbackCapture> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = 40000 + Math.floor(Math.random() * 20000);
    try {
      return await captureLoopbackCode({
        port,
        path: "/callback",
        host: "127.0.0.1",
        timeoutMs: 10 * 60 * 1000,
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Could not open a loopback listener for the Perch sign-in");
}

/** Refresh a stored Perch session. Supabase rotates the refresh token. */
export async function refreshPerchToken(
  refreshToken: string,
  proxy: ProxyConfig | null
): Promise<PerchTokens> {
  return supabaseToken("refresh_token", { refresh_token: refreshToken }, proxy);
}

/**
 * Ask who the token belongs to. Used after a re-auth, and by the executor's
 * pre-flight so a stale token is caught with a clear message. A 401 here means
 * the session is gone; anything else is left to the request itself.
 */
export async function perchAccount(
  accessToken: string,
  proxy: ProxyConfig | null
): Promise<{ email?: string; userId?: string } | null> {
  const decoded = decodeAccessToken(accessToken);
  return decoded.email || decoded.sub
    ? { email: decoded.email, userId: decoded.sub }
    : null;
}