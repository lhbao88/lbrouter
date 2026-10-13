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
    // The body is read, not discarded: a 403's reason is the difference between
    // "this organisation is not accessible" (recoverable, by asking again
    // without it) and any other refusal, and the caller has to tell them apart.
    const text = await response.text().catch(() => "");
    let detail = "";
    try {
      detail = String(JSON.parse(text)?.detail ?? "");
    } catch {
      detail = text.slice(0, 200);
    }
    throw new Error(`Factory request failed (HTTP ${response.status}${detail ? `: ${detail}` : ""})`);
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
 * The order matters and mirrors droid's own `reconcile`: `whoami` with no
 * organisation header is what Factory answers with the organisation the token
 * is *actually* in, and that id — not the first one WorkOS happens to list — is
 * the one requests must name.
 *
 * Why not just take `workosOrgIds[0]`: an account can belong to several WorkOS
 * organisations and Factory accepts only some of them. Naming one it will not
 * serve is answered `403 "Requested active organization is not accessible by
 * this user"` on every request, which reads as a broken account rather than the
 * wrong choice. So when the listed org is refused, the header is dropped and
 * `whoami` is asked again — the same recovery droid makes.
 */
export async function resolveFactoryAccount(
  accessToken: string,
  refreshToken: string | undefined,
  proxyConfig: ProxyConfig | null = null
): Promise<FactoryAccount> {
  let token = accessToken;
  const account: FactoryAccount = { organizationId: "", region: "" };

  const keep = (who: any) => {
    if (typeof who?.region === "string") account.region = who.region;
    if (typeof who?.email === "string") account.email = who.email;
    if (typeof who?.userId === "string") account.userId = who.userId;
  };

  // 1. What Factory itself says the token's organisation is. Asked with no
  //    header, so it answers with the token's own and not a claim we made.
  try {
    const who = await whoami(token, "", undefined, proxyConfig);
    if (who?.orgId) {
      account.organizationId = String(who.orgId);
      keep(who);
      return account;
    }
  } catch {
    // Fall through to the WorkOS listing below.
  }

  // 2. The token named no organisation. Join the first WorkOS lists — WorkOS
  //    bakes an org into the access token, so a refresh is the only way to
  //    acquire a token that is in one.
  const org = await firstOrg(token, proxyConfig);
  if (!org) {
    throw new Error(
      "this Factory account is not in any organisation, which Factory requires to serve requests"
    );
  }

  if (!refreshToken) {
    // Without a refresh token the org cannot be joined; naming it is still
    // better than nothing, and Factory's own answer will say if it is refused.
    account.organizationId = org;
    return account;
  }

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
  if (!response.ok || typeof body?.access_token !== "string") {
    throw new Error(
      `Factory could not be signed in to that organisation (HTTP ${response.status}${body?.error ? `: ${body.error}` : ""})`
    );
  }
  token = body.access_token;
  account.accessToken = token;
  if (typeof body.refresh_token === "string") account.refreshToken = body.refresh_token;

  /**
   * 3. Confirm the joined organisation is one Factory will serve. It answers
   *    `403 "…active organization is not accessible…"` for one it will not, and
   *    that refusal must not be stored — a connection carrying it fails every
   *    request. Dropping the header and asking again gives the org the token is
   *    really in, which is what droid does.
   */
  try {
    const who = await whoami(token, "", org, proxyConfig);
    if (who?.orgId) {
      account.organizationId = String(who.orgId);
    } else {
      account.organizationId = org;
    }
    keep(who);
  } catch (error: any) {
    if (isOrgRefused(error)) {
      try {
        const who = await whoami(token, "", undefined, proxyConfig);
        if (who?.orgId) {
          account.organizationId = String(who.orgId);
          keep(who);
          return account;
        }
      } catch {
        // Fall through to the message below.
      }
      throw new Error(
        "this Factory account is not in an organisation Factory will serve — sign in to droid once to choose one, then sign in here again"
      );
    }
    // Not the org's fault: keep the joined org and let the request say more.
    account.organizationId = org;
  }

  return account;
}

/** Factory's refusal of an organisation the account cannot reach. */
function isOrgRefused(error: any): boolean {
  return /active organization is not accessible/i.test(String(error?.message ?? ""));
}
