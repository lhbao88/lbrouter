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

  const response = await fetch(deviceCodeUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      // GitHub replies form-encoded unless JSON is requested explicitly.
      Accept: "application/json",
    },
    body: params.toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Device code request failed: ${response.status} ${text}`);
  }

  const data = (await response.json()) as OAuthPayload;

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

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: params.toString(),
  });

  const data = (await response.json()) as OAuthPayload;

  // GitHub answers 200 with an `error` body while the user has not approved yet,
  // so the error keys must be checked before treating a 2xx as success.
  if (response.ok && data.access_token) {
    const result: any = {
      status: "success",
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken: data.id_token,
    };

    if (data.expires_in) {
      const expiresAt = new Date(Date.now() + data.expires_in * 1000);
      result.expiresAt = expiresAt.toISOString();
    }

    return result;
  }

  // Pending
  if (data.error === "authorization_pending") {
    return { status: "pending" };
  }

  // Slow down
  if (data.error === "slow_down") {
    return { status: "slow_down", retryAfter: 10 };
  }

  if (data.error === "access_denied") {
    return { status: "error", error: "Login was denied in the browser" };
  }

  // Error
  return {
    status: "error",
    error: data.error_description || data.error || `HTTP ${response.status}`,
  };
}
