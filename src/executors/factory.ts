import { BaseExecutor } from "./base.js";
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
 * Factory serves an Anthropic-shaped surface, so nothing about the body is
 * translated — but two things about the request are load-bearing:
 *
 *  - **The organisation must be named.** Factory refuses a request whose token is
 *    in no organisation ("User not affiliated with an organization"), so the id
 *    the sign-in resolved is sent as `X-Factory-Org-Id` on every call.
 *  - **An EU organisation is served from the EU host.** The sign-in records the
 *    region, and routing is by host rather than by header — so an EU account's
 *    URL is rewritten here, unless the connection set a Base URL of its own
 *    (someone pointing the entry at a proxy means it).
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
    if (!baseUrlOverride?.trim() && credentials.providerSpecificData?.factoryRegion === "eu") {
      const configured = this.config.baseUrl;
      const eu = configured.replace("https://api.factory.ai", API_EU);
      if (eu !== configured) return super.execute(model, body, credentials, proxyConfig, eu);
    }
    return super.execute(model, body, credentials, proxyConfig, baseUrlOverride);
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

    /**
     * The organisation the sign-in resolved. A stored connection that has none is
     * sent without one — that is the honest state of a sign-in taken before this
     * existed, and Factory's own refusal is the message the user then sees rather
     * than a header brouter invented.
     */
    const org = credentials.providerSpecificData?.factoryOrgId;
    if (typeof org === "string" && org) headers["X-Factory-Org-Id"] = org;

    return headers;
  }
}
