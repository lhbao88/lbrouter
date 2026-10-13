import { BaseExecutor } from "./base.js";
import type { ConnectionCredentials } from "../types.js";
import { dress, startHeaders } from "../zcode/client.js";
import { ZCODE_START_BASE } from "../zcode/account.js";

/**
 * ZCode — Z.AI's coding CLI, whose sign-in serves a GLM Coding Plan.
 *
 * Two quite different transports sit behind one provider, and which one a request
 * uses is decided at sign-in, not per request:
 *
 *  - **A coding plan's own key** (the account's or a team seat's) is used as an
 *    ordinary bearer token against the platform's Anthropic base, and the request
 *    goes as the agent shaped it. This executor adds nothing.
 *  - **The free Start Plan** has no key at all: the sign-in's session token is
 *    spent directly against `zcode.z.ai`, and that route only answers a request
 *    that looks like the ZCode client's. So the headers are the client's
 *    (`startHeaders`) and the body is dressed as the client dresses it
 *    (`dress` — its prompt, a dated context turn, the device in `metadata`).
 *
 * Which one applies is read from the credentials the login stored, so a connection
 * knows its own case without asking the provider again.
 */
export class ZcodeExecutor extends BaseExecutor {
  /**
   * The Start Plan lives on ZCode's own host, not the platform's, so a connection
   * on it has to be routed there. The registry's base is the platform's — the
   * case for every account with a plan of its own.
   *
   * Routed by passing that base down as the URL override, which is the mechanism
   * the base executor already has for "this one request goes somewhere else".
   * A Base URL set on the connection itself still wins, as it does everywhere:
   * someone pointing the entry at a proxy means it.
   */
  async execute(
    model: string,
    body: any,
    credentials: ConnectionCredentials,
    proxyConfig: any,
    baseUrlOverride?: string
  ): Promise<Response> {
    const override =
      this.isStartPlan(credentials) && !baseUrlOverride?.trim()
        ? `${ZCODE_START_BASE}/messages`
        : baseUrlOverride;
    return super.execute(model, body, credentials, proxyConfig, override);
  }

  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    if (this.isStartPlan(credentials)) {
      /**
       * The Start Plan authenticates with the session token and the client's own
       * header set. Those replace the base ones rather than merging: a stray
       * header is a difference the gate can see, and this route only answers an
       * exact copy of the client.
       */
      const token = credentials.accessToken || credentials.idToken || "";
      return { ...startHeaders(token), Accept: stream ? "text/event-stream" : "application/json" };
    }

    /**
     * A key of the account's own goes to the platform's Anthropic base as an
     * ordinary bearer, which is the base header set with the Anthropic version
     * added — the one header the Messages API demands of every caller.
     */
    headers["anthropic-version"] ??= "2023-06-01";
    return headers;
  }

  transformRequest(
    model: string,
    body: any,
    stream: boolean,
    credentials: ConnectionCredentials
  ): any {
    const transformed = super.transformRequest(model, body, stream, credentials);

    if (!this.isStartPlan(credentials)) return transformed;

    // The provider names itself in the prompt's powered-by line; derived from the
    // site the sign-in used so a BigModel account is not told it is on Z.ai.
    const site = String(credentials.providerSpecificData?.zcodeSite ?? "zai");
    const provider = site === "bigmodel" ? "bigmodel-api" : "zai-api";
    const device = String(credentials.providerSpecificData?.zcodeDevice ?? "");
    return dress(transformed, provider, device);
  }

  private isStartPlan(credentials: ConnectionCredentials): boolean {
    return credentials.providerSpecificData?.zcodeStart === true;
  }
}
