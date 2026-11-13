import { createHash } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { adaptFactoryBody } from "./factoryPrompt.js";
import type { ConnectionCredentials } from "../types.js";

/**
 * The droid release the requests claim to be.
 *
 * Factory's API gates a request on the client that sends it, so this is part of
 * the identity rather than decoration. It is the one value here that drifts, and
 * bumping it is the fix for a gate that starts refusing.
 */
const DROID_VERSION = "0.233.0";

/** The API an EU organisation is served from; everywhere else uses the global one. */
const API_EU = "https://api.eu.factory.ai";

/**
 * The organisation resolved for a token, kept for the process's life.
 *
 * A token's organisation does not change while the token lives, and the sign-in
 * already stored it — this cache exists only for a connection whose sign-in
 * predates that, so it is asked once rather than on every request. Keyed by the
 * access token, which is what the org is a property of.
 */
const orgCache = new Map<string, { organizationId: string; region: string }>();

/**
 * The cache key: a digest of the token, never the token.
 *
 * The map only needs one value per token, and a long-lived table holding raw
 * access tokens is a credential store nobody asked for — a heap dump or a debug
 * print would leak every Factory account. The digest is unbounded like the
 * table it keys, so it is capped (a token is remembered only while in use).
 */
const MAX_ORG_CACHE = 256;

function orgKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Factory serves an Anthropic-shaped surface, so nothing about the body is
 * translated — but two things about the request are load-bearing:
 *
 *  - **The organisation must be named.** Factory refuses a request whose token is
 *    in no organisation ("User not affiliated with an organization"), so the id
 *    the sign-in resolved is sent as `X-Factory-Org-Id` on every call.
 *  - **An EU organisation is served from the EU host.** Routing is by host rather
 *    than by header, so an EU account's URL is rewritten, unless the connection
 *    set a Base URL of its own.
 *
 * A connection whose sign-in predates the organisation exchange has none stored.
 * Rather than let it fail every request with Factory's opaque 401, the executor
 * resolves it on first use — so such a connection heals itself instead of asking
 * the user to sign in again and hope.
 */
export class FactoryExecutor extends BaseExecutor {
  /**
   * Route an EU account to the EU host.
   *
   * Done by swapping the host on the configured base rather than by naming a URL,
   * so the path stays whatever the registry says and a Base URL the user set is
   * left alone.
   */
  async execute(
    model: string,
    body: any,
    credentials: ConnectionCredentials,
    proxyConfig: any,
    baseUrlOverride?: string
  ): Promise<Response> {
    const ready = await this.withOrganisation(credentials);
    if (!baseUrlOverride?.trim() && ready.providerSpecificData?.factoryRegion === "eu") {
      const configured = this.config.baseUrl;
      const eu = configured.replace("https://api.factory.ai", API_EU);
      if (eu !== configured) return super.execute(model, body, ready, proxyConfig, eu);
    }
    return super.execute(model, body, ready, proxyConfig, baseUrlOverride);
  }

  /**
   * The credentials with an organisation filled in, when one is missing.
   *
   * Best-effort by design: a resolution that fails returns the credentials
   * untouched, so the request goes as it did and Factory's own error is what the
   * caller sees rather than a failure invented here.
   */
  private async withOrganisation(credentials: ConnectionCredentials): Promise<ConnectionCredentials> {
    const stored = credentials.providerSpecificData?.factoryOrgId;
    if (typeof stored === "string" && stored) return credentials;

    const token = credentials.accessToken ?? "";
    if (!token) return credentials;

    const key = orgKey(token);
    let known = orgCache.get(key);
    if (!known) {
      try {
        const { resolveFactoryAccount } = await import("../oauth/factory.js");
        const account = await resolveFactoryAccount(token, credentials.refreshToken);
        if (!account.organizationId) return credentials;
        known = { organizationId: account.organizationId, region: account.region };
        // Reinsertion keeps it at the end of the map's order, the eviction queue.
        orgCache.delete(key);
        orgCache.set(key, known);
        while (orgCache.size > MAX_ORG_CACHE) {
          const oldest = orgCache.keys().next();
          if (oldest.done) break;
          orgCache.delete(oldest.value);
        }
      } catch {
        return credentials;
      }
    }

    return {
      ...credentials,
      providerSpecificData: {
        ...(credentials.providerSpecificData ?? {}),
        factoryOrgId: known.organizationId,
        factoryRegion: known.region,
      },
    };
  }

  /**
   * Give the request droid's opening, which is what Factory serves a
   * subscription's models to — another agent's system prompt is refused on the
   * same model and endpoint. See `factoryPrompt.ts` for what it looks for and
   * why the caller's own instructions are left alone.
   */
  transformRequest(
    model: string,
    body: any,
    stream: boolean,
    credentials: ConnectionCredentials
  ): any {
    return adaptFactoryBody(super.transformRequest(model, body, stream, credentials));
  }

  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    headers["User-Agent"] ??= `factory-cli/${DROID_VERSION}`;
    headers["X-Factory-Client"] ??= "cli";
    headers["X-Client-Version"] ??= DROID_VERSION;
    headers["anthropic-version"] ??= "2023-06-01";

    const org = credentials.providerSpecificData?.factoryOrgId;
    if (typeof org === "string" && org) headers["X-Factory-Org-Id"] = org;

    return headers;
  }
}
