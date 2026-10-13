import { randomUUID } from "node:crypto";
import { proxyFetch } from "../net/proxyFetch.js";
import type { ProxyConfig } from "../types.js";
import { ZCODE_APP_VERSION, platformId } from "./client.js";

/**
 * Turning a ZCode sign-in into something a request can use.
 *
 * The OAuth handshake yields a ZCode session token (a JWT), not an API key. What
 * that token spends depends on the account, and there are three cases, tried in
 * this order:
 *
 *  1. **Its own GLM Coding Plan** — an API key is minted in the account's default
 *     project and requests go to the platform's Anthropic base.
 *  2. **A seat on a team's plan** — that team project's key.
 *  3. **ZCode's free Start Plan** — the session token is used directly against
 *     `zcode.z.ai`, and only there; see `src/zcode/client.ts` for the client
 *     identity that route demands.
 *
 * An account with none of the three cannot be served at all, and the message says
 * so rather than leaving an opaque 403.
 */

/** ZCode's own host: the OAuth flow, the Start Plan, the client config. */
export const ZCODE = "https://zcode.z.ai";

/**
 * Where ZCode's provider config — the model catalogue, keyed by plan — is named.
 *
 * The endpoint answers the URL of the config document rather than the config
 * itself, so a scan makes two calls: this one, then the document. Both are
 * unauthenticated, which is what lets a connection list its models before it is
 * used. See `fetchModels` in `src/executors/zcode.ts`.
 */
export function clientConfigsUrl(): string {
  return `${ZCODE}/api/v1/client/configs?app_version=${ZCODE_APP_VERSION}&platform=${encodeURIComponent(
    platformId()
  )}`;
}

/** The two platforms this signs in to. */
export type ZcodeSite = "zai" | "bigmodel";

interface SiteConfig {
  name: string;
  /** The business API host. */
  api: string;
  /** The Anthropic Messages base a minted key is used against. */
  base: string;
  subscribe: string;
}

const SITES: Record<ZcodeSite, SiteConfig> = {
  zai: { name: "Z.ai", api: "https://api.z.ai", base: "https://api.z.ai/api/anthropic", subscribe: "z.ai/subscribe" },
  bigmodel: { name: "BigModel", api: "https://bigmodel.cn", base: "https://open.bigmodel.cn/api/anthropic", subscribe: "bigmodel.cn/glm-coding" },
};

/** The Start Plan's Anthropic base, served by ZCode itself. */
export const ZCODE_START_BASE = `${ZCODE}/api/v1/zcode-plan/anthropic`;

const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** A refusal from one of ZCode's own endpoints. */
export class ZcodeError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = "ZcodeError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Call one of ZCode's own endpoints.
 *
 * They share an envelope (`{code, msg, data}`) and a device header, so one
 * wrapper covers them all. A non-zero `code` is an error even on a 200.
 */
async function call(
  method: string,
  url: string,
  options: {
    auth?: string;
    body?: unknown;
    device?: string;
    signal?: AbortSignal;
    proxyConfig?: ProxyConfig | null;
  } = {}
): Promise<any> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": `ZCode/${ZCODE_APP_VERSION}`,
  };
  if (options.auth) headers.Authorization = options.auth;
  if (url.startsWith(`${ZCODE}/`)) headers["X-Device-Mid"] = options.device || randomUUID();

  const response = await proxyFetch(
    url,
    {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    },
    options.proxyConfig ?? null
  );

  const text = await response.text();
  let envelope: any;
  try {
    envelope = JSON.parse(text);
  } catch {
    // Not every failure is JSON; the status is the fallback.
  }

  const code = envelope?.code == null ? "" : String(envelope.code);
  if (!response.ok) {
    const message = envelope?.msg
      ? `${envelope.msg} (${response.status}${code && code !== "0" ? `, code ${code}` : ""})`
      : STATUS_TEXT[response.status] ?? `HTTP ${response.status}`;
    throw new ZcodeError(message, code, response.status);
  }
  if (!envelope || typeof envelope !== "object") {
    throw new ZcodeError("not JSON", "", response.status);
  }
  if (code && code !== "0" && code !== "200") {
    throw new ZcodeError(envelope.msg || `error ${code}`, code, response.status);
  }
  return envelope.data ?? null;
}

/** Step 1 of the flow: begin a sign-in and get the URL to open. */
export async function beginLogin(
  site: ZcodeSite,
  proxyConfig: ProxyConfig | null
): Promise<{ pollToken: string; device: string; flowId: string; authUrl: string; intervalMs: number; expiresAt: number }> {
  const { randomBytes } = await import("node:crypto");
  const pollToken = `Bearer ${randomBytes(32).toString("hex")}`;
  const device = randomUUID();

  const flow = await call("POST", `${ZCODE}/api/v1/oauth/cli/init`, {
    auth: pollToken,
    body: { provider: site },
    device,
    proxyConfig,
  });

  let url: URL;
  try {
    url = new URL(flow?.authorize_url);
  } catch {
    throw new ZcodeError("ZCode gave no sign-in page", "", 0);
  }
  if (!flow?.flow_id || url.protocol !== "https:") {
    throw new ZcodeError("ZCode gave no sign-in page", "", 0);
  }

  /**
   * Where the platform sends the browser back, as the client sets it. BigModel's
   * page names the parameter `redirect` rather than `redirect_uri`, which is why
   * the two are set separately rather than one shared name.
   */
  const back =
    `${ZCODE}/app/oauth/login?` +
    new URLSearchParams({ redirect: "zcode://oauth/callback", app_version: ZCODE_APP_VERSION }).toString();
  url.searchParams.set(site === "bigmodel" ? "redirect" : "redirect_uri", back);

  const intervalMs = Math.max(Number(flow.poll_interval_sec) || 0, 1) * 1000;
  const expiresAt = Number(flow.expires_at) > 0 ? Number(flow.expires_at) * 1000 : Date.now() + 5 * 60_000;

  return { pollToken, device, flowId: String(flow.flow_id), authUrl: url.toString(), intervalMs, expiresAt };
}

/** Step 2: ask whether the sign-in finished. */
export async function pollLogin(
  pollToken: string,
  device: string,
  flowId: string,
  proxyConfig: ProxyConfig | null
): Promise<
  | { status: "pending" }
  | { status: "failed" }
  | { status: "ready"; token: string; jwt?: string }
> {
  const got = await call("GET", `${ZCODE}/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`, {
    auth: pollToken,
    device,
    proxyConfig,
  });

  const status = String(got?.status ?? "");
  if (status === "pending" || !status) return { status: "pending" };
  if (status === "failed") return { status: "failed" };

  const token = got?.zai?.access_token ?? got?.bigmodel?.access_token ?? got?.bigmodel?.accessToken;
  if (status !== "ready" || typeof token !== "string" || !token) {
    throw new ZcodeError(`ZCode sign-in: unexpected answer ${status}`, "", 0);
  }
  const jwt = typeof got?.token === "string" ? got.token : undefined;
  return { status: "ready", token, jwt };
}

/** The JWT payload, without verifying it. */
function jwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function jwtExpired(token: string): boolean {
  const claims = jwtClaims(token);
  const exp = typeof claims?.exp === "number" ? claims.exp : 0;
  return exp > 0 && exp * 1000 <= Date.now();
}

/** Z.ai's business token comes from a second exchange; BigModel uses the token. */
async function bizAuth(site: ZcodeSite, token: string, proxyConfig: ProxyConfig | null): Promise<string> {
  if (site === "bigmodel") return token;
  const biz = await call("POST", `${SITES[site].api}/api/auth/z/login`, { body: { token }, proxyConfig });
  if (!biz?.access_token) throw new ZcodeError("Z.ai sign-in: no token", "", 0);
  return `Bearer ${biz.access_token}`;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (o: any, k: string): string => (typeof o?.[k] === "string" ? o[k] : "");

/**
 * The account's own coding-plan key, minted in its default project.
 *
 * Returns `null` when the account has no project to hold a key — which is the
 * ordinary case for an account on no coding plan, and what sends the flow on to
 * the team and Start Plan attempts.
 */
async function mintOwnKey(
  site: ZcodeSite,
  root: string,
  auth: string,
  proxyConfig: ProxyConfig | null
): Promise<{ key: string; plan: string } | null> {
  let info: any;
  try {
    info = await call("GET", `${root}/api/biz/customer/getCustomerInfo`, { auth, proxyConfig });
  } catch (error: any) {
    throw new ZcodeError(`${SITES[site].name} account: ${error.message}`, "", 0);
  }

  // The default organisation and project, else the first of each — as the client
  // picks them. Projects of type "2" are not eligible.
  let org = "";
  let proj = "";
  for (const o of info?.organizations ?? []) {
    const projects = (o.projects ?? []).filter((p: any) => p.projectId && String(p.projectType) !== "2");
    if (!o.organizationId || !projects.length) continue;
    const def = (projects.find((p: any) => String(p.projectName ?? "").includes("默认项目")) ?? projects[0]).projectId;
    const named = String(o.organizationName ?? "").includes("默认机构");
    if (!org || named) {
      org = o.organizationId;
      proj = def;
      if (named) break;
    }
  }
  if (!org) return null;

  const keysUrl = `${root}/api/biz/v1/organization/${encodeURIComponent(org)}/projects/${encodeURIComponent(proj)}/api_keys`;
  const list = (await call("GET", keysUrl, { auth, proxyConfig })) ?? [];
  let id = "";
  for (const k of Array.isArray(list) ? list : []) {
    if (k.name === "zcode-api-key" && typeof k.apiKey === "string" && k.apiKey) id = k.apiKey;
  }
  if (!id) {
    id = (await call("POST", keysUrl, { auth, proxyConfig, body: { name: "zcode-api-key" } }))?.apiKey ?? "";
  }
  if (!id) throw new ZcodeError(`${SITES[site].name} gave no API key`, "", 0);

  const secret = (await call("GET", `${keysUrl}/copy/${encodeURIComponent(id)}`, { auth, proxyConfig }))?.secretKey ?? "";
  if (!secret) throw new ZcodeError(`${SITES[site].name} gave no API key`, "", 0);

  const subs = (await call("GET", `${root}/api/biz/subscription/list`, { auth: `${id}.${secret}`, proxyConfig })) ?? [];
  const plan =
    (Array.isArray(subs) ? subs : []).find((x: any) => String(x.status).toUpperCase() === "VALID")?.productName ?? "";

  return { key: `${id}.${secret}`, plan };
}

/**
 * ZCode's free Start Plan, if the account's session holds one.
 *
 * Asked with the session JWT, which is also what spends it — there is no key. The
 * models the plan covers come back with it, so an account whose plan is smaller
 * than the catalogue is not offered what it cannot use.
 */
async function startPlan(
  jwt: string,
  device: string,
  proxyConfig: ProxyConfig | null
): Promise<{ name: string; models: string[] } | null> {
  if (jwtExpired(jwt)) return null;

  const balance =
    (await call("GET", `${ZCODE}/api/v1/zcode-plan/billing/balance?app_version=${ZCODE_APP_VERSION}`, {
      auth: `Bearer ${jwt}`,
      device,
      proxyConfig,
    })) ?? {};

  const now = num(balance.server_time) > 0 ? num(balance.server_time) : Math.trunc(Date.now() / 1000);
  const plans = Array.isArray(balance.plans) ? balance.plans : [];
  const balances = Array.isArray(balance.balances) ? balance.balances : [];

  const same = (x: any, p: any) =>
    x.user_plan_id && p.user_plan_id
      ? x.user_plan_id === p.user_plan_id
      : String(x.plan_id ?? "") === String(p.plan_id ?? "");

  const models = new Set<string>();
  let name = "";
  for (const p of plans) {
    const status = str(p, "status").trim().toLowerCase();
    const end = num(p.ends_at);
    if (status !== "active" || (end > 0 && end <= now)) continue;
    if (!name) name = str(p, "name").trim();
    for (const x of balances) {
      if (!same(x, p)) continue;
      const exp = num(x.expires_at);
      if (exp > 0 && exp <= now) continue;
      for (const m of bucketModels(x)) models.add(m);
    }
  }

  return name || models.size ? { name: name || "Start Plan", models: [...models] } : null;
}

/** The model ids a balance bucket declares. */
function bucketModels(bucket: any): string[] {
  const out: string[] = [];
  for (const key of ["models", "model_ids", "model_list"]) {
    for (const m of Array.isArray(bucket?.[key]) ? bucket[key] : []) {
      if (typeof m === "string" && m) out.push(m);
    }
  }
  return out;
}

/** What the sign-in resolved to, as the connection stores it. */
export interface ZcodeAccount {
  site: ZcodeSite;
  /** The API key, for plans 1 and 2. Empty on the Start Plan. */
  key: string;
  /** The session token, which the Start Plan is served against. */
  jwt: string;
  device: string;
  /** The Anthropic base this account's requests go to. */
  base: string;
  plan: string;
  /** True when the account is on ZCode's free Start Plan. */
  start: boolean;
}

/**
 * Resolve a finished sign-in to the account it may actually use.
 *
 * Tries the account's own plan, then a team seat, then the Start Plan, and throws
 * with a message naming the subscribe page when none of the three applies — an
 * account on no plan is not an error to hide behind a 403 later.
 */
export async function resolveAccount(
  site: ZcodeSite,
  token: string,
  jwt: string | undefined,
  device: string,
  proxyConfig: ProxyConfig | null
): Promise<ZcodeAccount> {
  const config = SITES[site];
  let own: { key: string; plan: string } | null = null;
  let failure: Error | null = null;

  try {
    const auth = await bizAuth(site, token, proxyConfig);
    try {
      own = await mintOwnKey(site, config.api, auth, proxyConfig);
    } catch (error: any) {
      failure = error;
    }
  } catch (error: any) {
    failure = error;
  }

  if (own?.plan) {
    return { site, key: own.key, jwt: jwt ?? "", device, base: config.base, plan: own.plan, start: false };
  }

  if (jwt) {
    try {
      const plan = await startPlan(jwt, device, proxyConfig);
      if (plan) {
        return { site, key: own?.key ?? "", jwt, device, base: ZCODE_START_BASE, plan: plan.name, start: true };
      }
    } catch {
      // Fall through to the error below; the Start Plan being unreachable is not
      // itself the reason to fail when a plan was already found.
    }
  }

  if (failure) throw failure;
  throw new ZcodeError(
    `this ${config.name} account has no GLM Coding Plan, of its own or a team's, and ZCode's Start Plan has ended or was never started — subscribe at ${config.subscribe}, then sign in again`,
    "",
    0
  );
}
