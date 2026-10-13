import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";
import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";
import { dress, startHeaders, ZCODE_UA, ZCODE_APP_VERSION } from "../zcode/client.js";
import { ZCODE_START_BASE, ZCODE, clientConfigsUrl } from "../zcode/account.js";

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
        ? `${ZCODE_START_BASE}/v1/messages`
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

  /**
   * The account's catalogue, from ZCode's own provider config.
   *
   * Two calls, both unauthenticated: the client-configs endpoint names the config
   * document for this app version, and the document lists which models each plan
   * is served. A scan is what a connection has *not* got yet — it runs before any
   * request — so this cannot depend on the token.
   *
   * The plan a connection is on decides the list (the Start Plan is served fewer
   * models than a paying plan), which is why the stored `zcodeStart` is read here
   * as well as at request time.
   */
  async fetchModels(
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    _modelsUrl: string
  ): Promise<ModelInfo[] | null> {
    const headers = { "User-Agent": ZCODE_UA, Accept: "application/json" };

    let configs: any;
    try {
      const response = await proxyFetch(
        clientConfigsUrl(),
        { method: "GET", headers, signal: AbortSignal.timeout(20_000) },
        proxyConfig
      );
      if (!response.ok) return null;
      const body: any = await response.json();
      configs = body?.data ?? null;
    } catch {
      return null;
    }

    const configUrl = configs?.configs?.builtin_provider_config_json;
    // An absolute http(s) URL, which is all the provider ever names. Not pinned
    // to https: a deployment that serves its config over plain http is the
    // provider's business, and refusing it would fail a scan for no gain.
    if (typeof configUrl !== "string" || !/^https?:\/\//i.test(configUrl)) return null;

    let document: any;
    try {
      const response = await proxyFetch(
        configUrl,
        { method: "GET", headers, signal: AbortSignal.timeout(20_000) },
        proxyConfig
      );
      if (!response.ok) return null;
      document = await response.json();
    } catch {
      return null;
    }

    const site = String(credentials.providerSpecificData?.zcodeSite ?? "zai");
    const start = this.isStartPlan(credentials);
    const plan = this.planId(site, start);

    const ids = this.modelsForPlan(document?.config, plan);
    if (ids.length === 0) return null;

    // Display names come from the document's own model rules where it has them;
    // the id is the fallback and is always correct to send.
    return ids.map((id) => ({ id, name: id }));
  }

  /**
   * ZCode's own provider id for the plan a connection is on.
   *
   * The catalogue is keyed by these; a paying plan and the free Start Plan are
   * different keys serving different models, and the platform is part of the key
   * too.
   */
  private planId(site: string, start: boolean): string {
    const platform = site === "bigmodel" ? "bigmodel" : "zai";
    return start ? `account:${platform}-start-plan` : `account:${platform}-individual-coding-plan`;
  }

  /**
   * The model ids a plan is served, by the config's own rules: the provider
   * rule's builtin list, adjusted by the per-model rules that turn some on and
   * others off. Reproduced from the client's own resolution so a routed model is
   * one the plan is actually entitled to.
   */
  private modelsForPlan(config: any, plan: string): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (id: unknown) => {
      if (typeof id !== "string" || !id) return;
      const key = id.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      ids.push(id);
    };

    for (const rule of config?.providerConfigRules?.providerRules ?? []) {
      if (rule?.providerId !== plan) continue;
      for (const id of rule?.builtinModelIds ?? []) add(id);
    }

    const off = new Set<string>();
    for (const rule of config?.modelConfigRules?.builtinProviderModelRules ?? []) {
      if (rule?.providerId !== plan) continue;
      if (rule?.config?.enabled === false) off.add(String(rule.modelId).toLowerCase());
      else add(rule.modelId);
    }

    return ids.filter((id) => !off.has(id.toLowerCase()));
  }
}
