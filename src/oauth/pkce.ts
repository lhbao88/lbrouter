import { randomBytes, createHash } from "node:crypto";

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
  codeVerifier: string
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
    throw new Error(`Token exchange failed: ${response.status} ${text}`);
  }

  const data = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
  };

  if (!data.access_token) {
    throw new Error("Token exchange succeeded but returned no access_token");
  }

  const result: any = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    idToken: data.id_token,
  };

  // Calculate expiry
  if (data.expires_in) {
    const expiresAt = new Date(Date.now() + data.expires_in * 1000);
    result.expiresAt = expiresAt.toISOString();
  }

  return result;
}
