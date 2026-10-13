import { proxyFetch } from "../net/proxyFetch.js";
import type { ProxyConfig } from "../types.js";

/**
 * Factory's account sign-in, second half.
 *
 * The device grant is WorkOS's, and what it returns is a token that may name no
 * organisation at all — which Factory answers as "User not affiliated with an
 * organization" on every request. droid resolves that the same way this does:
 *
 *  - `/api/cli/org` lists the WorkOS organisations the account is in; a token in
 *    none is put in the first, by refreshing with `organization_id` set (WorkOS
 *    bakes the org into the token, so a refresh is the only way to join one).
 *  - `/api/cli/whoami` then names the organisation Factory itself knows the token
 *    is in, the region it is served from, and any host of the org's own.
 *
 * Both are asked with droid's headers, since they are the CLI's own endpoints.
 * The result is what the connection stores so its requests carry
 * `X-Factory-Org-Id` — without it Factory refuses the request, which is the
 * failure this module exists to prevent.
 */

const API = "https://api.factory.ai";
const API_EU = "https://api.eu.factory.ai";
const WORKOS_TOKEN = "https://api.workos.com/user_management/authenticate";

/** The droid release the requests claim to be. Drifts; bump to fix a gate. */
const DROID_VERSION = "0.233.0";

/** The Factory API an account is served from, by its region. */
function baseFor(region: string): string {
  return region === "eu" ? API_EU : API;
}

function droidHeaders(accessToken: string, organizationId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    "X-Factory-Client": "cli",
    "X-Client-Version": DROID_VERSION,
    "User-Agent": `factory-cli/${DROID_VERSION}`,
  };
  // Sent only when there is one: an empty header is a claim about an
  // organisation, and Factory reads it as one.
  if (organizationId) headers["X-Factory-Org-Id"] = organizationId;
  return headers;
}

async function factoryGet(url: string, headers: Record<string, string>, proxyConfig: ProxyConfig | null): Promise<any> {
  const response = await proxyFetch(
    url,
    { method: "GET", headers, signal: AbortSignal.timeout(20_000) },
    proxyConfig
  );
  if (!response.ok) {
    throw new Error(`Factory request failed (HTTP ${response.status})`);
  }
  return response.json().catch(() => null);
}

/** The first WorkOS organisation the account is in, `""` for none. */
async function firstOrg(accessToken: string, proxyConfig: ProxyConfig | null): Promise<string> {
  const body = await factoryGet(
    `${API}/api/cli/org`,
    // Asked with the bearer alone — naming an org to learn which org to name
    // would be circular, and droid asks it the same way.
    droidHeaders(accessToken),
    proxyConfig
  );
  const ids = body?.workosOrgIds;
  return Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : "";
}

/**
 * Whose the token is, which organisation it is in, and where it is served.
 *
 * `X-Factory-Whoami-Extended` is what makes Factory answer with the region and
 * host alongside the org — droid sends it, and without it the answer is the
 * smaller shape.
 */
async function whoami(
  accessToken: string,
  region: string,
  organizationId: string | undefined,
  proxyConfig: ProxyConfig | null
): Promise<any> {
  return factoryGet(
    `${baseFor(region)}/api/cli/whoami`,
    { ...droidHeaders(accessToken, organizationId), "X-Factory-Whoami-Extended": "true" },
    proxyConfig
  );
}

export interface FactoryAccount {
  /** The organisation every request must name. */
  organizationId: string;
  /** `"eu"` or empty; decides which API host serves the account. */
  region: string;
  email?: string;
  userId?: string;
  /**
   * Present only when joining an organisation rotated the token — the refresh
   * that joins is the one place a new pair appears, and the caller must store it
   * or the connection keeps a token that is in no organisation.
   */
  accessToken?: string;
  refreshToken?: string;
}

/**
 * Resolve a fresh sign-in's token to the account it may actually use.
 *
 * Returns the organisation (joining the first one when the token named none) and
 * the region. Best-effort on the identity fields only: an account whose *org*
 * cannot be read is a connection that will fail every request, so that failure
 * is raised, but a missing email is not.
 */
export async function resolveFactoryAccount(
  accessToken: string,
  refreshToken: string | undefined,
  proxyConfig: ProxyConfig | null = null
): Promise<FactoryAccount> {
  let token = accessToken;
  let region = "";

  const account: FactoryAccount = { organizationId: "", region: "" };

  // Which org the token is in is read first; a token in none is joined to the
  // first the account belongs to.
  try {
    const who = await whoami(token, region, undefined, proxyConfig);
    if (who?.orgId) {
      account.organizationId = String(who.orgId);
      region = typeof who.region === "string" ? who.region : "";
      account.region = region;
      if (typeof who.email === "string") account.email = who.email;
      if (typeof who.userId === "string") account.userId = who.userId;
      return account;
    }
  } catch {
    // Fall through to the org-listing route below.
  }

  const org = await firstOrg(token, proxyConfig);
  if (!org) {
    throw new Error(
      "this Factory account is not in any organisation, which Factory requires to serve requests"
    );
  }

  /**
   * Joining an organisation is a *refresh* with `organization_id` — WorkOS puts
   * the org into the access token itself, so there is no other way to acquire a
   * token that is in one. The rotated refresh token is what the caller stores.
   */
  if (refreshToken) {
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: "client_01HNM792M5G5G1A2THWPXKFMXB",
      organization_id: org,
    });
    const response = await proxyFetch(
      WORKOS_TOKEN,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
        signal: AbortSignal.timeout(20_000),
      },
      proxyConfig
    );
    const body: any = await response.json().catch(() => null);
    if (response.ok && typeof body?.access_token === "string") {
      token = body.access_token;
      account.accessToken = body.access_token;
      if (typeof body.refresh_token === "string") account.refreshToken = body.refresh_token;
    }
  }

  account.organizationId = org;
  try {
    const who = await whoami(token, region, org, proxyConfig);
    if (typeof who?.region === "string") {
      account.region = who.region;
    }
    if (typeof who?.email === "string") account.email = who.email;
    if (typeof who?.userId === "string") account.userId = who.userId;
  } catch {
    // The org is known; the extras are not required.
  }

  return account;
}
