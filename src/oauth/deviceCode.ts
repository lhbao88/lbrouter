/**
 * Device Code flow for headless/CLI authentication
 */
import type { ProxyConfig } from "../types.js";
import { proxyFetch } from "../net/proxyFetch.js";

/** Raw OAuth token/device payload — providers only differ in which keys they send. */
interface OAuthPayload {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  verification_url?: string;
  expires_in?: number;
  /**
   * An absolute end, in epoch milliseconds, where `expires_in` is a duration.
   * MiniMax answers this instead, and the two are told apart by magnitude: a
   * value that large can only be a timestamp.
   */
  expired_in?: number;
  interval?: number;
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  /**
   * How some providers (MiniMax) word the poll's state, in place of the RFC's
   * `error` codes: "pending", "denied", "expired".
   */
  status?: string;
  error?: string;
  error_description?: string;
}

export interface DeviceCodeResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
}

/**
 * POST a form to an OAuth endpoint and read the JSON back.
 *
 * Wrapped because every call site needs the same three guards: a ceiling on how
 * long a dead endpoint can hang the login, a readable message when the network
 * is the problem, and a readable message when a proxy or captive portal answers
 * with HTML instead of JSON.
 */
async function postForm(
  url: string,
  params: URLSearchParams,
  what: string,
  proxyConfig: ProxyConfig | null = null
): Promise<{ response: Response; data: OAuthPayload }> {
  let response: Response;
  try {
    response = await proxyFetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          // GitHub replies form-encoded unless JSON is requested explicitly.
          Accept: "application/json",
        },
        body: params.toString(),
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );
  } catch (error: any) {
    const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
    throw new Error(`${what} could not reach ${url}: ${detail}`);
  }

  const text = await response.text();
  let data: OAuthPayload;
  try {
    data = JSON.parse(text) as OAuthPayload;
  } catch {
    throw new Error(
      `${what} returned a non-JSON response (${response.status}): ${text.slice(0, 200)}`
    );
  }

  return { response, data };
}

/**
 * Request device code
 */
export async function requestDeviceCode(
  deviceCodeUrl: string,
  clientId: string,
  scopes: string[],
  /**
   * Extra form fields. `audience` is one a provider may demand; the rest pass
   * through untouched.
   */
  extraParams: Record<string, string> = {},
  /**
   * PKCE for a device grant, which RFC 8628 does not have but some providers
   * bolt on: the device-code request carries the challenge and the token poll
   * the verifier, tying the two halves together. Absent means an ordinary
   * device grant, which is what most providers want.
   */
  pkce?: { codeChallenge: string; codeChallengeMethod: string },
  proxyConfig: ProxyConfig | null = null
): Promise<DeviceCodeResponse> {
  const params = new URLSearchParams({
    client_id: clientId,
    scope: scopes.join(" "),
    ...extraParams,
  });

  if (pkce) {
    params.set("code_challenge", pkce.codeChallenge);
    params.set("code_challenge_method", pkce.codeChallengeMethod);
  }

  const { response, data } = await postForm(deviceCodeUrl, params, "Device code request", proxyConfig);

  if (!response.ok) {
    throw new Error(
      `Device code request failed: ${response.status} ${
        data.error_description || data.error || ""
      }`.trim()
    );
  }

  const verificationUri = data.verification_uri || data.verification_url;
  if (!data.device_code || !data.user_code || !verificationUri) {
    throw new Error(
      `Device code response missing fields: ${JSON.stringify(data).slice(0, 200)}`
    );
  }

  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri,
    verificationUriComplete: data.verification_uri_complete,
    expiresIn: data.expires_in || remainingFromExpiredIn(data.expired_in) || 900,
    interval: data.interval || 5,
  };
}

/**
 * `expired_in` as a remaining duration in seconds.
 *
 * A provider that answers an absolute end (epoch ms) rather than a duration
 * makes this necessary — the value is one moment, not a count of seconds, and
 * reading it as a count would set an expiry millions of years out. The two are
 * separated by magnitude: a duration never reaches `1e12` seconds (over thirty
 * thousand years), so anything at or above it is a timestamp.
 */
function remainingFromExpiredIn(value: number | undefined): number | undefined {
  if (typeof value !== "number" || value <= 0) return undefined;
  if (value < 1e12) return value;
  return Math.max(0, Math.ceil((value - Date.now()) / 1000));
}

/**
 * Poll for token (call repeatedly until success or timeout)
 */
export async function pollDeviceToken(
  tokenUrl: string,
  clientId: string,
  deviceCode: string,
  /**
   * The verifier matching the challenge `requestDeviceCode` sent, for the
   * providers that pair PKCE with the device grant. Absent for a plain grant.
   */
  codeVerifier?: string,
  proxyConfig: ProxyConfig | null = null
): Promise<
  | {
      status: "success";
      accessToken: string;
      refreshToken?: string;
      expiresAt?: string;
      idToken?: string;
    }
  | { status: "pending" }
  | { status: "slow_down"; retryAfter: number }
  | { status: "error"; error: string }
> {
  const params = new URLSearchParams({
    client_id: clientId,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: deviceCode,
  });

  if (codeVerifier) params.set("code_verifier", codeVerifier);

  const { response, data } = await postForm(tokenUrl, params, "Device token poll", proxyConfig);

  // GitHub answers 200 with an `error` body while the user has not approved yet,
  // so the error keys must be checked before treating a 2xx as success.
  if (response.ok && data.access_token) {
    const result: {
      status: "success";
      accessToken: string;
      refreshToken?: string;
      expiresAt?: string;
      idToken?: string;
    } = { status: "success", accessToken: data.access_token };

    // Only what the response carried: the caller merges this onto stored
    // credentials, where an explicit undefined would erase them.
    if (data.refresh_token) result.refreshToken = data.refresh_token;
    if (data.id_token) result.idToken = data.id_token;
    if (data.expires_in) {
      result.expiresAt = new Date(Date.now() + data.expires_in * 1000).toISOString();
    }

    return result;
  }

  /**
   * The state, under either of the two spellings providers use: RFC 8628's
   * `error` codes, and the plain `status` word MiniMax answers with. Both are
   * read from the same field positions so a provider that sends one is not
   * mistaken for one that sends the other.
   */
  const state = (data.error || data.status || "").toLowerCase();

  if (state === "authorization_pending" || state === "pending") {
    return { status: "pending" };
  }

  // Slow down: the server may name the new interval, otherwise RFC 8628 §3.5
  // says to add 5 seconds to the current one.
  if (state === "slow_down") {
    return { status: "slow_down", retryAfter: data.interval || 10 };
  }

  if (state === "access_denied" || state === "denied") {
    return { status: "error", error: "Login was denied in the browser" };
  }

  if (state === "expired_token" || state === "expired") {
    return { status: "error", error: "The device code expired — start the login again" };
  }

  // Error
  return {
    status: "error",
    error: data.error_description || data.error || data.status || `HTTP ${response.status}`,
  };
}
