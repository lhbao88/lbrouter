import { proxyFetch } from "../net/proxyFetch.js";
import type { ProxyConfig } from "../types.js";

/**
 * Cline's account sign-in, second half.
 *
 * The device grant is WorkOS's, so what comes back is a WorkOS token — and
 * Cline's gateway does not take one. The client trades it at Cline's own
 * `/auth/register` for the account's pair, and the trade is what this module
 * makes. A refresh token is rotated by the register call, so it is replaced
 * rather than kept.
 *
 * The refresh that follows is Cline's own too (`/auth/refresh`,
 * `{refreshToken, grantType}`), not a WorkOS grant — see
 * `src/oauth/refresh.ts`, which routes this provider's refresh here.
 */

/** Cline's API base. */
export const CLINE_API = "https://api.cline.bot/api/v1";

/**
 * The identity every request claims, which is the client surface Cline's own CLI
 * runs as. The free-models gate reads these, so an unknown client can be refused
 * for reasons that have nothing to do with the token.
 */
export const CLINE_CLIENT = {
  type: "cline-cli",
  version: "3.0.68",
  platform: "cli",
  core: "0.0.90",
};

/** The headers Cline's own CLI sends with every request. */
export function clineHeaders(): Record<string, string> {
  return {
    "HTTP-Referer": "https://cline.bot",
    "X-Title": "Cline",
    "User-Agent": `Cline/${CLINE_CLIENT.version}`,
    "X-IS-MULTIROOT": "false",
    "X-CLIENT-TYPE": CLINE_CLIENT.type,
    "X-CLIENT-VERSION": CLINE_CLIENT.version,
    "X-PLATFORM": CLINE_CLIENT.platform,
    "X-PLATFORM-VERSION": CLINE_CLIENT.version,
    "X-CORE-VERSION": CLINE_CLIENT.core,
  };
}

/** One call to Cline's API, read through its `{success, data}` envelope. */
async function clineApi(
  url: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string>; proxyConfig?: ProxyConfig | null } = {}
): Promise<any> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...clineHeaders(),
    ...options.headers,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const response = await proxyFetch(
    url,
    {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(20_000),
    },
    options.proxyConfig ?? null
  );

  const text = (await response.text().catch(() => "")).trim();
  if (!response.ok) {
    throw new Error(`Cline request failed (HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""})`);
  }

  let envelope: any;
  try {
    envelope = JSON.parse(text);
  } catch {
    return null;
  }
  if (envelope && typeof envelope === "object" && "success" in envelope) {
    if (!envelope.success) throw new Error(`Cline request failed${envelope.error ? `: ${envelope.error}` : ""}`);
    return envelope.data;
  }
  return envelope;
}

export interface ClineAccount {
  /** The account's own access token, without the `workos:` prefix the bearer carries. */
  accessToken: string;
  refreshToken: string;
  expiresAt?: string;
  userId?: string;
  email?: string;
}

/** The account fields Cline's register/refresh answer carries. */
function parseAccount(data: any, fallbackRefresh = ""): ClineAccount {
  const accessToken = typeof data?.accessToken === "string" ? data.accessToken : "";
  if (!accessToken) throw new Error("Cline sent back no access token");

  const refreshToken = [data?.refreshToken, fallbackRefresh].find(
    (v) => typeof v === "string" && v.trim()
  ) as string | undefined;
  if (!refreshToken) throw new Error("Cline sent back no refresh token");

  const info = data?.userInfo && typeof data.userInfo === "object" ? data.userInfo : {};
  const firstOf = (...vs: unknown[]) =>
    (vs.find((v) => typeof v === "string" && v.trim()) as string | undefined)?.trim();

  const result: ClineAccount = { accessToken, refreshToken };
  // `expiresAt` is what the API names the end; it may be a timestamp or a date
  // string, so it is passed through only when it parses.
  const expires = data?.expiresAt;
  if (typeof expires === "string" && !Number.isNaN(Date.parse(expires))) result.expiresAt = expires;
  else if (typeof expires === "number" && expires > 0) result.expiresAt = new Date(expires).toISOString();
  const userId = firstOf(info.clineUserId, info.subject);
  if (userId) result.userId = userId;
  const email = firstOf(info.email);
  if (email) result.email = email;
  return result;
}

/**
 * Trade a WorkOS token for the Cline account's own pair.
 *
 * This is the step the device grant does not do; without it the connection holds
 * a token Cline's gateway refuses.
 */
export async function registerClineAccount(
  workosAccessToken: string,
  workosRefreshToken?: string,
  proxyConfig: ProxyConfig | null = null
): Promise<ClineAccount> {
  const data = await clineApi(`${CLINE_API}/auth/register`, {
    method: "POST",
    body: { accessToken: workosAccessToken, refreshToken: workosRefreshToken ?? "" },
    proxyConfig,
  });
  return parseAccount(data, workosRefreshToken ?? "");
}

/**
 * Refresh the account's pair.
 *
 * Cline's own refresh, not WorkOS's: it takes the refresh token in the body and
 * rotates it, so the caller must store what comes back.
 */
export async function refreshClineAccount(
  refreshToken: string,
  proxyConfig: ProxyConfig | null = null
): Promise<ClineAccount> {
  const data = await clineApi(`${CLINE_API}/auth/refresh`, {
    method: "POST",
    body: { refreshToken, grantType: "refresh_token" },
    proxyConfig,
  });
  return parseAccount(data, refreshToken);
}
