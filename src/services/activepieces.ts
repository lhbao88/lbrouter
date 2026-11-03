import { proxyFetch } from "../net/proxyFetch.js";
import type { ConnectionCredentials, ProxyConfig } from "../types.js";

export const ACTIVEPIECES_ORIGIN = "https://cloud.activepieces.com";

export async function signInActivepieces(email: string, password: string, proxy: ProxyConfig | null): Promise<ConnectionCredentials> {
  const response = await proxyFetch(`${ACTIVEPIECES_ORIGIN}/api/v1/authentication/sign-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(30_000),
  }, proxy);
  if (!response.ok) throw new Error(`Activepieces sign-in failed (HTTP ${response.status}). Check your email/password or sign-in policy.`);
  const data = await response.json() as any;
  if (typeof data.token !== "string" || !data.token || typeof data.projectId !== "string" || !data.projectId) {
    throw new Error("Activepieces did not return a usable session and project. Complete account setup on its website first.");
  }
  let expiresAt: string | undefined;
  try {
    const payload = JSON.parse(Buffer.from(data.token.split(".")[1], "base64url").toString());
    if (Number.isFinite(payload.exp)) expiresAt = new Date(payload.exp * 1000).toISOString();
  } catch { /* Expiry is informational; the server validates the token. */ }
  return {
    accessToken: data.token,
    ...(expiresAt ? { expiresAt } : {}),
    providerSpecificData: { projectId: data.projectId, accountEmail: email },
  };
}
