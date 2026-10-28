/**
 * OpenAI's account device flow — the port-free way to "Sign in with ChatGPT".
 *
 * The ordinary Codex sign-in is a browser PKCE grant whose redirect allow-list is
 * pinned to http://localhost:1455/auth/callback (Codex's own loopback server).
 * A router that a browser reaches on some other origin can never satisfy that, so
 * the authorize request comes straight back as `invalid_authorize_request`.
 *
 * This is the flow the `codex` CLI uses for headless machines instead. It is not
 * RFC 8628: the device endpoints speak JSON, and rather than issuing tokens they
 * hand back an authorization code plus the PKCE pair that OpenAI already bound to
 * it, which is then exchanged at the normal token endpoint against the fixed
 * redirect https://auth.openai.com/deviceauth/callback. No local port anywhere.
 *
 * Endpoints are derived from the one usercode URL so the registry entry carries a
 * single URL, matching how the standard device flow is configured.
 */

import type { ProxyConfig } from "../types.js";
import { proxyFetch } from "../net/proxyFetch.js";

interface DeviceStart {
  deviceAuthId: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}

type DevicePoll =
  | {
      status: "success";
      accessToken: string;
      refreshToken?: string;
      expiresAt?: string;
      idToken?: string;
    }
  | { status: "pending" }
  | { status: "error"; error: string };

/** ".../deviceauth/usercode" → ".../deviceauth/token". */
function pollUrlFrom(usercodeUrl: string): string {
  return usercodeUrl.replace(/\/usercode\/?$/, "/token");
}

/** The browser page a user opens, and the redirect the code was issued against. */
function issuerUrls(usercodeUrl: string): { verificationUri: string; redirectUri: string } {
  const origin = new URL(usercodeUrl).origin;
  return {
    verificationUri: `${origin}/codex/device`,
    redirectUri: `${origin}/deviceauth/callback`,
  };
}

async function postJson(
  url: string,
  body: unknown,
  what: string,
  proxyConfig: ProxyConfig | null = null
): Promise<Response> {
  try {
    return await proxyFetch(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );
  } catch (error: any) {
    const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
    throw new Error(`${what} could not reach ${url}: ${detail}`);
  }
}

/** Ask OpenAI for a user code to show, plus the id used to poll for it. */
export async function requestOpenAIDeviceCode(
  usercodeUrl: string,
  clientId: string,
  proxyConfig: ProxyConfig | null = null
): Promise<DeviceStart> {
  const response = await postJson(usercodeUrl, { client_id: clientId }, "Device code request", proxyConfig);

  const text = await response.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Device code request returned a non-JSON response (${response.status}): ${text.slice(0, 200)}`);
  }

  if (!response.ok || !data.device_auth_id || !data.user_code) {
    throw new Error(
      `Device code request failed: ${response.status} ${text.slice(0, 200)}`.trim()
    );
  }

  const { verificationUri } = issuerUrls(usercodeUrl);
  return {
    deviceAuthId: data.device_auth_id,
    userCode: data.user_code,
    verificationUri,
    interval: Number(data.interval) || 5,
    expiresIn: Number(data.expires_in) || 900,
  };
}

/**
 * Poll once for approval, then exchange the code it yields for tokens.
 *
 * The device endpoint answers non-200 (403/404) while the user has not approved,
 * which is a keep-waiting signal here, not a failure — the session's own expiry
 * ends it if approval never comes.
 */
export async function pollOpenAIDeviceToken(
  usercodeUrl: string,
  tokenUrl: string,
  clientId: string,
  deviceAuthId: string,
  userCode: string,
  proxyConfig: ProxyConfig | null = null
): Promise<DevicePoll> {
  const response = await postJson(
    pollUrlFrom(usercodeUrl),
    { device_auth_id: deviceAuthId, user_code: userCode },
    "Device token poll",
    proxyConfig
  );

  if (!response.ok) return { status: "pending" };

  const text = await response.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return { status: "pending" };
  }

  // Approval issues an authorization code bound to a PKCE pair OpenAI generated;
  // the actual tokens still come from the code exchange below.
  const code = data.authorization_code;
  const verifier = data.code_verifier;
  if (!code || !verifier) return { status: "pending" };

  return exchangeDeviceCode(usercodeUrl, tokenUrl, clientId, code, verifier, proxyConfig);
}

async function exchangeDeviceCode(
  usercodeUrl: string,
  tokenUrl: string,
  clientId: string,
  code: string,
  codeVerifier: string,
  proxyConfig: ProxyConfig | null = null
): Promise<DevicePoll> {
  const { redirectUri } = issuerUrls(usercodeUrl);
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: codeVerifier,
  });

  let response: Response;
  try {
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
    return { status: "error", error: `Token exchange could not reach ${tokenUrl}: ${detail}` };
  }

  const text = await response.text();
  if (!response.ok) {
    return { status: "error", error: `Token exchange failed: ${response.status} ${text.slice(0, 200)}` };
  }

  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return { status: "error", error: `Token exchange returned a non-JSON response from ${tokenUrl}` };
  }

  if (!data.access_token) {
    return { status: "error", error: "Token exchange succeeded but returned no access_token" };
  }

  const result: Extract<DevicePoll, { status: "success" }> = {
    status: "success",
    accessToken: data.access_token,
  };
  if (data.refresh_token) result.refreshToken = data.refresh_token;
  if (data.id_token) result.idToken = data.id_token;
  if (data.expires_in) {
    result.expiresAt = new Date(Date.now() + data.expires_in * 1000).toISOString();
  }
  return result;
}
