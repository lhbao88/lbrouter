/**
 * Device Code flow for headless/CLI authentication
 */

/** Raw OAuth token/device payload — providers only differ in which keys they send. */
interface OAuthPayload {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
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
  what: string
): Promise<{ response: Response; data: OAuthPayload }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        // GitHub replies form-encoded unless JSON is requested explicitly.
        Accept: "application/json",
      },
      body: params.toString(),
      signal: AbortSignal.timeout(30_000),
    });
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
  scopes: string[]
): Promise<DeviceCodeResponse> {
  const params = new URLSearchParams({
    client_id: clientId,
    scope: scopes.join(" "),
  });

  const { response, data } = await postForm(deviceCodeUrl, params, "Device code request");

  if (!response.ok) {
    throw new Error(
      `Device code request failed: ${response.status} ${
        data.error_description || data.error || ""
      }`.trim()
    );
  }

  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error(
      `Device code response missing fields: ${JSON.stringify(data).slice(0, 200)}`
    );
  }

  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete: data.verification_uri_complete,
    expiresIn: data.expires_in || 900,
    interval: data.interval || 5,
  };
}

/**
 * Poll for token (call repeatedly until success or timeout)
 */
export async function pollDeviceToken(
  tokenUrl: string,
  clientId: string,
  deviceCode: string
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

  const { response, data } = await postForm(tokenUrl, params, "Device token poll");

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

  // Pending
  if (data.error === "authorization_pending") {
    return { status: "pending" };
  }

  // Slow down: the server may name the new interval, otherwise RFC 8628 §3.5
  // says to add 5 seconds to the current one.
  if (data.error === "slow_down") {
    return { status: "slow_down", retryAfter: data.interval || 10 };
  }

  if (data.error === "access_denied") {
    return { status: "error", error: "Login was denied in the browser" };
  }

  if (data.error === "expired_token") {
    return { status: "error", error: "The device code expired — start the login again" };
  }

  // Error
  return {
    status: "error",
    error: data.error_description || data.error || `HTTP ${response.status}`,
  };
}
