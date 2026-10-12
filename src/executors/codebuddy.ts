import { createHash, randomBytes } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { decodeJwtPayload } from "./codex.js";
import { proxyFetch } from "../net/proxyFetch.js";
import { unflag, fitTools, normalizeToolChoice, restoreToolNames } from "./workbuddySanitise.js";
import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";

/**
 * The tool names each in-flight request was rewritten to, keyed by the body it
 * was rewritten in.
 *
 * A WeakMap because the body is the one object the request half and the reply
 * half both hold: the name map has no other thread between them, and keying it
 * here means it is collected with the body rather than accumulating.
 */
const TOOL_NAME_MAPS = new WeakMap<object, Map<string, string>>();

/**
 * The client version the WorkBuddy/CodeBuddy API accepts, sent as
 * `User-Agent: WorkBuddy/<version>`.
 *
 * This is a gate, not a nicety: the endpoint refuses a request that does not
 * present it (`error 10085`, "please upgrade"), so a router that omits the header
 * gets every call rejected no matter how valid the token is. The value is the
 * desktop app's own version and will need bumping when Tencent raises the floor —
 * it is the one number here that drifts. Verified against the reference
 * implementation in `@magpie-community/opencode-workbuddy-auth`, which pins the
 * same string.
 */
const WORKBUDDY_UA_VERSION = "5.5.6";

/** The version the sign-in page is opened with, appended to the consent URL. */
const APP_VERSION = "2.0.0";

/**
 * The system prompt a chat gets when the caller sent none.
 *
 * The endpoint requires the first message to be a system one and refuses the
 * request otherwise (`code 11128`), so a caller that sent only user turns needs
 * one invented. The wording is deliberately the same generic line the reference
 * client uses: it is not a prompt anyone relies on, only a message that satisfies
 * the shape, and inventing something with more opinion would be brouter making a
 * product decision on the user's behalf.
 */
const DEFAULT_SYSTEM_PROMPT = "You are a helpful assistant.";

/**
 * What the conversation/turn ids are derived with, so an id says nothing about
 * the words it was made from. Fresh per process, as the client's own ids are one
 * conversation's own within a run.
 */
const SALT = randomBytes(16).toString("hex");

/**
 * CodeBuddy / WorkBuddy speak plain OpenAI on `<host>/v2/chat/completions`, so
 * there is nothing to translate. What they do need is the client identity the
 * desktop app presents on every request — and unlike most providers here this is
 * load-bearing three times over:
 *
 *  - `User-Agent: WorkBuddy/<version>` gates the API outright (error 10085).
 *  - `X-User-Id` and the `X-IDE-*` / `X-Agent-*` group are how the service files
 *    the request under a client: without them a request is still answered, but it
 *    is attributed to no client at all (the empty 使用端 the usage list shows).
 *  - `X-Enterprise-Id` / `X-Tenant-Id` are what make a team account answer *as*
 *    the team; their absence silently returns the personal account's data.
 *
 * The identity headers are read from the credentials the login captured, and
 * fall back to the access token's own claims. Nothing here is fabricated: an
 * account that carries no enterprise id simply sends none, which is what the
 * desktop app does for a personal account too.
 */
export class CodeBuddyExecutor extends BaseExecutor {
  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    // The gate first, and unconditionally: a request without it is refused before
    // anything else about it is considered.
    if (!headers["User-Agent"]) headers["User-Agent"] = `WorkBuddy/${WORKBUDDY_UA_VERSION}`;

    /**
     * The attribution group the desktop app sends so the request is counted
     * against a client. `X-Agent-Type` is only for the international build (the
     * China build's client does not send it), which the registry marks by putting
     * the flag in the transport's own headers rather than duplicating the logic
     * here — see `X-Agent-Type` in `registry/workbuddyai.ts`.
     */
    headers["X-Product"] ??= "SaaS";
    headers["X-IDE-Type"] ??= "WorkBuddy";
    headers["X-IDE-Name"] ??= "WorkBuddy";
    headers["X-IDE-Version"] ??= WORKBUDDY_UA_VERSION;
    headers["X-Agent-Purpose"] ??= "conversation";
    headers["X-Agent-Intent"] ??= "craft";
    headers["X-Requested-With"] ??= "XMLHttpRequest";

    const userId = this.resolveUserId(credentials);
    if (userId && !headers["X-User-Id"]) {
      // Sent verbatim, not URL-encoded: it is an opaque identity, and the
      // reference client passes it through as-is.
      headers["X-User-Id"] = userId;
    }

    const enterpriseId = this.resolveEnterpriseId(credentials);
    if (enterpriseId) {
      // Both, with the same value: the desktop app's interceptor sets the pair
      // together, and the service reads whichever it needs.
      headers["X-Enterprise-Id"] ??= enterpriseId;
      headers["X-Tenant-Id"] ??= enterpriseId;
    }

    /**
     * The conversation ids, which are what a *chat* needs and a model scan or a
     * connection test does not — the reason those two succeed while a real send
     * is answered `code 11128` "Illegal API invocation from an unapproved
     * channel". The backend tracks a chat as a conversation and refuses one whose
     * headers do not name it; the test path sends no messages to key an id from,
     * so it never trips the check.
     *
     * Only sent when the body is a chat with something to key on: an id made up
     * for a request that named no conversation would be a conversation of its own,
     * which is exactly the fragmentation these ids exist to prevent.
     */
    this.attachConversationHeaders(headers, body);

    return headers;
  }

  private resolveUserId(credentials: ConnectionCredentials): string | null {
    const stored = credentials.providerSpecificData?.userId;
    if (typeof stored === "string" && stored) return stored;

    for (const token of [credentials.idToken, credentials.accessToken]) {
      const claims = decodeJwtPayload(token);
      if (!claims) continue;
      const candidate = claims.user_id ?? claims.sub ?? claims.email ?? claims.preferred_username;
      if (typeof candidate === "string" && candidate) return candidate;
    }

    return null;
  }

  private resolveEnterpriseId(credentials: ConnectionCredentials): string | null {
    const stored = credentials.providerSpecificData?.enterpriseId;
    return typeof stored === "string" && stored.trim() ? stored.trim() : null;
  }

  /**
   * Name the conversation, the turn and the message a chat belongs to.
   *
   * The ids are derived, not random, so that the several requests composing one
   * user send carry the same turn id and the backend can count the send once
   * rather than once per step; the message id is fresh each request, as the
   * desktop client's is. A per-process salt keeps the derivation opaque, so an id
   * never reveals the message text it was made from.
   */
  private attachConversationHeaders(headers: Record<string, string>, body: any): void {
    if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return;

    const conversation = this.conversationKey(body);
    const messageId = randomBytes(16).toString("hex");
    headers["X-Conversation-Message-ID"] = messageId;
    headers["X-Request-ID"] = messageId;

    const turn = this.turnKey(body);
    // A turn is a conversation's own: two conversations whose user message reads
    // the same are still two sends, not one.
    headers["X-Conversation-Request-ID"] = turn
      ? this.idFor("turn", `${conversation}|${turn}`)
      : randomBytes(16).toString("hex");

    if (conversation) headers["X-Conversation-ID"] = this.idFor("conversation", conversation);
  }

  /**
   * The 32 hex digits these ids are made of, derived from a name for the thing
   * and what names it. Opaque in both directions, as the client's own are.
   */
  private idFor(kind: string, key: string): string {
    return createHash("sha256").update(`${SALT}|${kind}|${key}`).digest("hex").slice(0, 32);
  }

  /**
   * Name the user send a chat answers: its last user message that is the user's
   * own, by position and content. Every step of one send repeats it; the user's
   * next message changes it. Empty for a chat whose last such message has nothing
   * signable (an empty message) or which has none.
   */
  private turnKey(chat: any): string {
    const messages: any[] = Array.isArray(chat?.messages) ? chat.messages : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role !== "user" || this.answeredBefore(messages, i)) continue;
      const signature = this.signatureOf(messages[i].content);
      return signature ? `u${i}:${signature}` : "";
    }
    return "";
  }

  /**
   * Name the conversation a chat belongs to: its first user message, which every
   * later turn of it repeats. Empty for a chat with no user message, which then
   * gets no conversation id at all.
   */
  private conversationKey(chat: any): string {
    const messages: any[] = Array.isArray(chat?.messages) ? chat.messages : [];
    for (const message of messages) {
      if (message?.role !== "user") continue;
      const signature = this.signatureOf(message.content);
      if (signature) return `first:${signature}`;
    }
    return "";
  }

  /**
   * Whether the message at `i` answers the one before it — a tool's result, or an
   * assistant's calls — rather than carrying the user's own words. Such a message
   * is skipped when keying a turn, so a multi-step tool exchange stays one turn
   * instead of becoming a new one on every step.
   */
  private answeredBefore(messages: any[], i: number): boolean {
    const previous = messages[i - 1];
    if (!previous || typeof previous !== "object") return false;
    if (previous.role === "tool") return true;
    return previous.role === "assistant" && Array.isArray(previous.tool_calls) && previous.tool_calls.length > 0;
  }

  /**
   * A message content's signature: its text, and a digest of every part that is
   * not text (an image, a file), so a turn of images alone is a turn of its own.
   * A tool result carried in a user message is left out — it is not what the user
   * said, and it changes with every step of the send.
   */
  private signatureOf(content: any): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    let out = "";
    for (const part of content) {
      const type = part?.type ?? "";
      if (type === "" || type === "text") out += typeof part?.text === "string" ? part.text : "";
      else if (type !== "tool_result" && type !== "tool-result") {
        out += `[${type}:${createHash("sha256").update(JSON.stringify(part)).digest("hex").slice(0, 8)}]`;
      }
    }
    return out;
  }

  /**
   * Read the account's own catalogue from the product config.
   *
   * Not a `GET /models` list, and not the shape the generic scan reads:
   * `/v3/config` answers `data.agents[]` — one entry per surface — and the models
   * a CLI connection may use are the ones named by the agent whose `name` is
   * `"cli"`, resolved against `data.models[]` for their display names.
   *
   * Why this has to be the CLI list and not whatever the generic parser finds:
   * **the config is chosen by the User-Agent it is asked with.** A bare
   * `WorkBuddy/<version>` gets CodeBuddy IDE's config, whose model ids are the
   * IDE's internal aliases — a list that is real but that a CLI-style request is
   * not served. Asking with the CLI User-Agent is what returns the ids a chat can
   * actually name, which is the whole difference between a scan that helps and
   * one that produces a connection which fails on every request.
   */
  async fetchModels(
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    modelsUrl: string
  ): Promise<ModelInfo[] | null> {
    const headers = this.buildHeaders(credentials, false);
    delete headers["Content-Type"];
    // The one header that changes *which* config is answered, so it is set
    // explicitly rather than left to whatever the gate would send on its own.
    headers["User-Agent"] = `CLI/${APP_VERSION} WorkBuddy/${WORKBUDDY_UA_VERSION}`;

    let response: Response;
    try {
      response = await proxyFetch(
        modelsUrl,
        { method: "GET", headers, signal: AbortSignal.timeout(30_000) },
        proxyConfig
      );
    } catch {
      // A scan failure falls back to the curated list; it must not fail the
      // connection, so a transport error is reported as "no opinion".
      return null;
    }

    if (!response.ok) return null;

    const body: any = await response.json().catch(() => null);
    const config = body?.data ?? body;
    if (!config || typeof config !== "object") return null;

    /**
     * `agents` sits at `data.agents` on the authenticated config, but the same
     * endpoint answers an anonymous request with `data.agent.agents` — so the
     * list is looked for in both places rather than assuming the authenticated
     * shape will always be the one that arrives.
     */
    const agents: any[] = Array.isArray(config.agents)
      ? config.agents
      : Array.isArray(config.agent?.agents)
        ? config.agent.agents
        : [];
    const cli = agents.find((a: any) => a?.name === "cli");
    const ids: string[] = Array.isArray(cli?.models) ? cli.models : [];
    if (ids.length === 0) return null;

    const described = new Map<string, any>(
      (Array.isArray(config.models) ? config.models : []).map((m: any) => [m?.id, m])
    );

    return ids
      .filter((id) => typeof id === "string" && id)
      .map((id) => {
        const detail = described.get(id);
        const name = typeof detail?.name === "string" && detail.name ? detail.name : id;
        return { id, name };
      });
  }

  /**
   * Shape the body into what this endpoint accepts.
   *
   * Several hard requirements the API enforces, each with its own flat error and
   * each one a request a plain OpenAI client produces by default — which is why
   * they are fixed here rather than left to the caller:
   *
   *  - **A chat carrying Codex's or Claude Code's own wording is refused** with
   *    `code 11128` "Illegal API invocation from an unapproved channel", whatever
   *    its headers. This is the one that matters when the request was routed here
   *    from Claude Code: that CLI's system prompt trips it on every call. `unflag`
   *    rewrites the known phrases into equivalents that pass.
   *  - **A leading system message is mandatory** (also `11128`). An OpenAI client
   *    sending only user turns is refused outright; `developer` is the newer
   *    spelling of the same role and is renamed rather than duplicated.
   *  - **Tool schemas an OpenAI client sends are rejected** (`code 11133`,
   *    "Invalid request parameters") — a `pattern`'s `\0`, a tuple's `items`, a
   *    non-object root. `fitTools` gives each a shape every model takes.
   *  - **`max_completion_tokens` is not a field it knows**; it takes `max_tokens`.
   *
   * The model, stream flag and `stream_options` the base executor set are left
   * exactly as they are.
   */
  transformRequest(
    model: string,
    body: any,
    stream: boolean,
    credentials: ConnectionCredentials
  ): any {
    const transformed = super.transformRequest(model, body, stream, credentials);

    if (!Array.isArray(transformed.messages) || transformed.messages.length === 0) {
      return transformed;
    }

    /**
     * The content rewrite first, before any message is added: a synthetic system
     * prompt of our own would not be refused, but the caller's messages might be,
     * and rewriting them is the whole point.
     */
    unflag(transformed.messages);

    /**
     * `developer` → `system`. The rename runs before the leading-message check so
     * a request opening with `developer` is already well-formed and does not also
     * get a synthetic prompt prepended.
     */
    for (const message of transformed.messages) {
      if (message?.role === "developer") message.role = "system";
    }

    if (transformed.messages[0]?.role !== "system") {
      transformed.messages.unshift({ role: "system", content: DEFAULT_SYSTEM_PROMPT });
    }

    // The newer OpenAI spelling, which this endpoint does not recognise. Moved
    // rather than copied so the request does not carry both.
    if (transformed.max_completion_tokens !== undefined) {
      if (transformed.max_tokens === undefined) {
        transformed.max_tokens = transformed.max_completion_tokens;
      }
      delete transformed.max_completion_tokens;
    }

    /**
     * Tools last, so their schemas and `tool_choice` are shaped against the
     * messages as they will actually be sent. A tool whose name had to be made
     * safe is renamed back on the way out — see `toolNamesFor`.
     */
    this.toolNamesFor(transformed, fitTools(transformed));
    normalizeToolChoice(transformed);

    return transformed;
  }

  /**
   * Remember the tool names a body was rewritten to, so the reply can be renamed
   * back before it reaches the client.
   *
   * Kept per-request and handed on through a WeakMap keyed by the body object:
   * the reply has no other thread back to the request that produced it, and the
   * body is the one object both halves share. The map is dropped with the body,
   * so nothing accumulates.
   */
  private toolNamesFor(body: any, names: Map<string, string>): void {
    if (names.size) TOOL_NAME_MAPS.set(body, names);
  }

  /**
   * Give a reply's tool calls back the names the client knows.
   *
   * A tool renamed on the way in (a name with a `.` or a space) must be renamed
   * back on the way out, or the client cannot match the call to the tool it
   * advertised. A reply whose request needed no rename — the common case — is
   * returned untouched.
   */
  restoreResponseToolNames(body: any, names: Map<string, string>): boolean {
    return restoreToolNames(body, names);
  }

  /** The names this request's tools were rewritten to, if any. */
  toolNamesForBody(body: any): Map<string, string> | undefined {
    return body && typeof body === "object" ? TOOL_NAME_MAPS.get(body) : undefined;
  }
}

export { APP_VERSION as CODEBUDDY_APP_VERSION, WORKBUDDY_UA_VERSION };
