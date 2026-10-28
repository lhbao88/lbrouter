import { randomBytes, createHash } from "node:crypto";
import type { ProxyConfig } from "../types.js";
import { proxyFetch } from "../net/proxyFetch.js";

/**
 * Generate code verifier and challenge for PKCE
 */
export function generatePKCE(method: "S256" | "plain" = "S256"): {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: string;
} {
  const codeVerifier = randomBytes(32).toString("base64url");

  let codeChallenge: string;
  if (method === "S256") {
    codeChallenge = createHash("sha256")
      .update(codeVerifier)
      .digest("base64url");
  } else {
    codeChallenge = codeVerifier;
  }

  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: method,
  };
}

/**
 * Build authorization URL
 */
export function buildAuthUrl(
  authorizeUrl: string,
  clientId: string,
  redirectUri: string,
  scopes: string[],
  codeChallenge: string,
  state: string,
  extraParams?: Record<string, string>,
  codeChallengeMethod: "S256" | "plain" = "S256"
): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scopes.join(" "),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
    ...(extraParams ?? {}),
  });

  return `${authorizeUrl}?${params.toString()}`;
}

/**
 * Exchange authorization code for tokens
 */
export async function exchangeCode(
  tokenUrl: string,
  clientId: string,
  redirectUri: string,
  code: string,
  codeVerifier: string,
  clientSecret?: string,
  proxyConfig: ProxyConfig | null = null
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  idToken?: string;
}> {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
    code,
    code_verifier: codeVerifier,
  });

  // Only when the provider's client has one. Sending an empty client_secret is
  // not the same as omitting it: some servers then treat the request as a
  // confidential client failing authentication and answer invalid_client.
  if (clientSecret) params.set("client_secret", clientSecret);

  let response: Response;
  try {
    const res = await proxyFetch(
      tokenUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: params.toString(),
        // A token endpoint that never answers would otherwise hold the browser's
        // callback request open forever, with the login stuck on "pending".
        signal: AbortSignal.timeout(30_000),
      },
      proxyConfig
    );
    response = res;
  } catch (error: any) {
    const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
    throw new Error(`Token exchange could not reach ${tokenUrl}: ${detail}`);
  }

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token exchange failed: ${response.status} ${text.slice(0, 300)}`);
  }

  let data: {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
  };
  try {
    data = (await response.json()) as typeof data;
  } catch {
    // A captive portal or a misconfigured proxy answers 200 with HTML; the raw
    // parse error ("Unexpected token <") says nothing useful to the user.
    throw new Error(`Token exchange returned a non-JSON response from ${tokenUrl}`);
  }

  if (!data.access_token) {
    throw new Error("Token exchange succeeded but returned no access_token");
  }

  const result: {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: string;
    idToken?: string;
  } = { accessToken: data.access_token };

  // Absent fields are left out rather than written as undefined: the caller
  // merges this onto stored credentials, and an explicit undefined erases them.
  if (data.refresh_token) result.refreshToken = data.refresh_token;
  if (data.id_token) result.idToken = data.id_token;
  if (data.expires_in) {
    result.expiresAt = new Date(Date.now() + data.expires_in * 1000).toISOString();
  }

  return result;
}
