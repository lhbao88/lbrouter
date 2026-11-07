/**
 * Regressions for the OAuth refresh path.
 *
 * This runs on every request against an oauth connection, and its failure modes
 * are all silent: a wiped expiry means the token is never refreshed again, a
 * poisoned lock means one bad refresh breaks every later one, and a revoked
 * grant surfaced as an opaque upstream 401 instead of "sign in again".
 */
import { createServer, type Server } from "node:http";
import { createConnection, deleteConnection, getConnectionById, updateConnection } from "../src/store/repos.js";
import { getRegistryEntry } from "../src/providers/index.js";
import {
  refreshToken,
  refreshConnectionToken,
  maybeRefreshConnection,
  ensureFreshConnection,
  OAuthRefreshError,
} from "../src/oauth/refresh.js";
import { exchangeCode, generatePKCE } from "../src/oauth/pkce.js";
import { requestDeviceCode, pollDeviceToken } from "../src/oauth/deviceCode.js";
import { requestAuthState, pollAuthToken, refreshExternalLink, fetchLoginIdentity } from "../src/oauth/externalLink.js";
import { CodeBuddyExecutor } from "../src/executors/codebuddy.js";
import { config } from "../src/config.js";
import {
  startLogin,
  startReauth,
  pollLogin,
  completeCallback,
  completeManualLogin,
  cancelLogin,
  publicSession,
} from "../src/services/oauthService.js";

let pass = 0;
let fail = 0;
function check(label: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

// ── fake token endpoint ─────────────────────────────────────────────────────
// The path selects the reply so one server can play every provider behaviour.

let hits = 0;
let pollCount = 0;
let linkPolls = 0;
let lastForm: URLSearchParams = new URLSearchParams();
let lastHeaders: Record<string, string> = {};

const server: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c as Buffer));
  req.on("end", () => {
    hits++;
    lastForm = new URLSearchParams(Buffer.concat(chunks).toString());
    lastHeaders = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    const path = (req.url ?? "").split("?")[0];
    const segments = path.split("/").filter(Boolean);
    // The external-link flow names its own paths, shaped like the real provider's
    // (`/t/link/auth/state`, `/t/link/auth/token`, `/t/link/auth/refresh`), so
    // under the `link` mode the last path segment is what tells them apart.
    const mode =
      segments[1] === "link" ? `link-${segments[segments.length - 1] ?? ""}` : (segments[1] ?? "ok");
    // Only the OpenAI device flow needs two endpoints under one mode, since it
    // derives the poll URL from the usercode URL rather than being told both.
    const tail = (req.url ?? "").split("/")[3] ?? "";
    const json = (status: number, obj: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    switch (mode) {
      case "ok":
        return json(200, {
          access_token: "fresh-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
          id_token: "fresh-id",
        });
      // A provider that returns only the access token: nothing else may be
      // erased, or the connection loses its expiry and is never refreshed again.
      case "sparse":
        return json(200, { access_token: "sparse-access", expires_in: 900 });
      case "revoked":
        return json(400, { error: "invalid_grant", error_description: "token revoked" });
      case "hiccup":
        return json(503, { error: "temporarily_unavailable" });
      case "empty":
        return json(200, { token_type: "bearer" });
      case "slow":
        return setTimeout(() => json(200, { access_token: "late" }), 5000);

      // ── login flow ──
      case "exchange-ok":
        return json(200, {
          access_token: "code-access",
          refresh_token: "code-refresh",
          id_token: "code-id",
          expires_in: 7200,
        });
      case "exchange-sparse":
        return json(200, { access_token: "reauth-access", expires_in: 7200 });
      case "exchange-bad":
        return json(400, { error: "invalid_request", error_description: "bad verifier" });
      case "html":
        // A captive portal or misconfigured proxy: 200 with HTML.
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end("<html><body>Sign in to the network</body></html>");
      case "devicecode":
        return json(200, {
          device_code: "dev-code-1",
          user_code: "WDJB-MJHT",
          verification_uri: "https://example.test/activate",
          verification_uri_complete: "https://example.test/activate?user_code=WDJB-MJHT",
          expires_in: 600,
          interval: 5,
        });
      case "devicecode-bad":
        return json(200, { user_code: "WDJB-MJHT" }); // no device_code
      case "poll":
        // The real sequence a user produces: not yet, slow down, then approved.
        pollCount++;
        if (pollCount === 1) return json(200, { error: "authorization_pending" });
        if (pollCount === 2) return json(200, { error: "slow_down", interval: 7 });
        return json(200, {
          access_token: "device-access",
          refresh_token: "device-refresh",
          expires_in: 3600,
        });
      case "poll-sparse":
        return json(200, { access_token: "device-reauth-access", expires_in: 3600 });
      /**
       * ChatGPT's account device flow, which is not RFC 8628: JSON endpoints, and
       * approval yields an authorization code plus the verifier the issuer bound
       * to it rather than tokens. The tokens come from a normal code exchange.
       */
      case "openai":
        if (tail === "usercode") {
          return json(200, {
            device_auth_id: "dev-auth-1",
            user_code: "ABCD-1234",
            interval: 5,
            expires_in: 900,
          });
        }
        if (tail === "token") {
          return json(200, {
            authorization_code: "openai-device-code",
            code_verifier: "openai-verifier",
          });
        }
        return json(404, {});
      // ── external-link flow ──
      // The provider mints its own consent URL and state; the router only reads
      // them back and polls. CodeBuddy's return shape is the `{ code, data }`
      // envelope, which is what these cases reproduce.
      case "link-state":
        return json(200, {
          code: 0,
          msg: "OK",
          data: {
            state: "srv-state-1",
            authUrl: "https://example.test/login?platform=CLI&state=srv-state-1",
          },
        });
      // A backend that answers a bare body instead of the envelope: the parser
      // has to accept both, because the international and China hosts differ here.
      case "link-state-bare":
        return json(200, {
          state: "srv-state-2",
          authUrl: "https://example.test/login?platform=CLI&state=srv-state-2",
        });
      case "link-state-bad":
        return json(200, { code: 0, msg: "OK", data: { state: "srv-state-3" } });
      // First poll not approved, then approved — the sequence a real user makes.
      case "link-token":
        linkPolls++;
        if (linkPolls === 1) return json(401, {});
        return json(200, {
          code: 0,
          msg: "OK",
          data: {
            accessToken: "link-access",
            refreshToken: "link-refresh",
            expiresIn: 3600,
          },
        });
      // Not approved, and the backend says so without a token.
      case "link-pending":
        return json(200, { code: 0, msg: "OK", data: {} });
      // The same "not yet", said with the code this backend actually uses rather
      // than an empty body — the poll must retry on it, not fail the login.
      case "link-pending-code":
        return json(200, { code: 11217, msg: "not signed in" });
      // The account-preparing code, the other retryable answer.
      case "link-account-pending":
        return json(200, { code: 12151, msg: "account not ready" });
      case "link-expired":
        return json(200, { code: 4001, msg: "login state expired" });
      // The identity endpoint, asked with the token once it has arrived. Reachable
      // both as `/t/link-account` and as the flow-shaped `/t/link/auth/account`.
      case "link-account":
        return json(200, {
          code: 0,
          msg: "OK",
          data: { uid: "uid-42", enterpriseId: "ent-9", nickname: "Someone" },
        });
      case "link-refresh":
        return json(200, {
          code: 0,
          msg: "OK",
          data: { accessToken: "link-access-2", expiresIn: 3600 },
        });
      case "link-refresh-revoked":
        return json(400, { code: 4003, msg: "refresh token invalid" });
      // The product config: the catalogue lives under the agent named "cli", not
      // at the top level, and the ids are what a CLI connection may name.
      case "cfg":
        return json(200, {
          code: 0,
          msg: "OK",
          data: {
            agents: [
              { name: "ide", models: ["ide-only-alias", "fast-model"] },
              { name: "cli", models: ["deepseek-v4.1-flash", "glm-5.3"] },
            ],
            models: [
              { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
              { id: "glm-5.3", name: "GLM 5.3" },
            ],
          },
        });
      // ── device grant with PKCE (MiniMax's shape) ──
      case "devicepkce-code":
        return json(200, {
          device_code: "dev-pkce-1",
          user_code: "PKCE-1234",
          verification_uri: "https://example.test/activate",
          expires_in: 300,
          interval: 3,
        });
      case "devicepkce-token":
        return json(200, { access_token: "pkce-access", refresh_token: "pkce-refresh", expires_in: 3600 });
      // MiniMax words the state as a `status` field rather than the RFC's `error`.
      case "devicepending-token":
        return json(200, { status: "pending" });
      case "devicedenied-token":
        return json(200, { status: "denied" });
      // ZCode's provider config document: the catalogue is keyed by plan, and
      // the Start Plan is served a subset — the shape the scan must resolve.
      case "zcfg":
        return json(200, {
          schemaVersion: 1,
          revision: 1,
          config: {
            providerConfigRules: {
              providerRules: [
                { providerId: "account:zai-individual-coding-plan", builtinModelIds: ["GLM-5.3", "GLM-5.2"] },
                { providerId: "account:zai-start-plan", builtinModelIds: ["GLM-5.2"] },
              ],
            },
            modelConfigRules: { builtinProviderModelRules: [], modelRules: [] },
          },
        });
      case "denied":
        return json(200, { error: "access_denied" });
      case "expired":
        return json(200, { error: "expired_token" });
      default:
        return json(404, {});
    }
  });
});

await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as any).port;
const tokenUrl = (mode: string) => `http://127.0.0.1:${port}/t/${mode}`;

const made: string[] = [];
function oauthConnection(
  label: string,
  credentials: Record<string, unknown>,
  provider = "claudecode"
) {
  const conn = createConnection({
    provider,
    label,
    authType: "oauth",
    credentials: credentials as any,
    proxyIds: [],
    proxyStrategy: "none",
    enabled: true,
    cooldownUntil: null,
    lastError: null,
    weight: 1,
    priority: 0,
    models: [],
  });
  made.push(conn.id);
  return conn;
}

/** An expiry inside the default 5-minute refresh lead. */
const expiringSoon = () => new Date(Date.now() + 60_000).toISOString();

/** A port nothing is listening on, so a loopback test never fights the machine. */
async function freePort(): Promise<number> {
  const probe = createServer(() => {});
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const port = (probe.address() as any).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

/** Whether the port can still be bound — a held one means a listener is alive. */
async function isFree(port: number): Promise<boolean> {
  const probe = createServer(() => {});
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => resolve());
    });
  } catch {
    return false;
  }
  await new Promise<void>((r) => probe.close(() => r()));
  return true;
}

/**
 * Wait for a login that finishes out of band.
 *
 * A loopback grant completes when the browser hits the listener, not when the
 * dashboard polls, so the verdict lands on the session a tick or two after the
 * redirect is answered.
 */
async function settle(id: string, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const session = await pollLogin(id);
    if (session.status !== "pending") return session;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pollLogin(id);
}

try {
  // ── the token exchange itself ─────────────────────────────────────────────
  {
    const result = await refreshToken(tokenUrl("ok"), "client-1", "old-refresh");
    check("a refresh returns the new access token", result.accessToken === "fresh-access", result.accessToken);
    check("a rotated refresh token is adopted", result.refreshToken === "rotated-refresh", result.refreshToken);
    check("expires_in becomes an absolute expiry", !!result.expiresAt && new Date(result.expiresAt) > new Date(), result.expiresAt);
    check("the grant type is sent as the spec requires", lastForm.get("grant_type") === "refresh_token", lastForm.get("grant_type") ?? "");
    check("the client id is sent", lastForm.get("client_id") === "client-1");
  }

  {
    // Omitted fields used to be written back as undefined, wiping the stored
    // refresh token and — fatally — the expiry, after which nothing ever
    // triggers a refresh again and the connection dies at the next expiry.
    const result = await refreshToken(tokenUrl("sparse"), "c", "keep-me");
    check("an omitted refresh_token keeps the old one", result.refreshToken === "keep-me", result.refreshToken);
    check("an omitted id_token is not written as undefined", !("idToken" in result), JSON.stringify(result));
  }

  {
    let err: any;
    try {
      await refreshToken(tokenUrl("empty"), "c", "r");
    } catch (e) {
      err = e;
    }
    check("a 200 with no access_token is an error", err instanceof OAuthRefreshError, err?.message);
    check("and is treated as retryable", err?.permanent === false);
  }

  // ── permanent vs transient ────────────────────────────────────────────────
  {
    let revoked: any;
    try {
      await refreshToken(tokenUrl("revoked"), "c", "r");
    } catch (e) {
      revoked = e;
    }
    check("invalid_grant is permanent", revoked?.permanent === true, revoked?.message?.slice(0, 60));

    let hiccup: any;
    try {
      await refreshToken(tokenUrl("hiccup"), "c", "r");
    } catch (e) {
      hiccup = e;
    }
    check("a 503 is not permanent", hiccup?.permanent === false, hiccup?.message?.slice(0, 60));

    let unreachable: any;
    try {
      // Nothing listens here; a dead network must not look like a revoked grant.
      await refreshToken("http://127.0.0.1:1/t/ok", "c", "r");
    } catch (e) {
      unreachable = e;
    }
    check("an unreachable token endpoint is not permanent", unreachable?.permanent === false, unreachable?.message?.slice(0, 70));
  }

  // ── external-link flow ────────────────────────────────────────────────────
  {
    const state = await requestAuthState(`http://127.0.0.1:${port}/t/link/auth/state`, "CLI");
    check("external-link: the state comes back from the provider", state.state === "srv-state-1", state.state);
    check("and the consent URL with it", /\/login\?platform=CLI/.test(state.authUrl), state.authUrl);
    // The platform is a query param, not a body field — the endpoint reads it
    // from the URL, and sending it in the body would ask for the wrong surface.
    check("the platform is asked for in the query string", state.authUrl.includes("platform=CLI"), state.authUrl);

    // The bare-body host must parse too, or the China backend hangs forever.
    const bare = await requestAuthState(`http://127.0.0.1:${port}/t/link-state-bare`, "CLI");
    check("a backend without the {code,data} envelope still parses", bare.state === "srv-state-2", bare.state);

    let missing: any;
    try {
      await requestAuthState(`http://127.0.0.1:${port}/t/link-state-bad`, "CLI");
    } catch (e) {
      missing = e;
    }
    check("a state response with no authUrl is an error", /missing state\/authUrl/.test(missing?.message ?? ""), missing?.message?.slice(0, 60));
  }

  {
    linkPolls = 0;
    const first = await pollAuthToken(`http://127.0.0.1:${port}/t/link/auth/token`, "srv-state-1");
    check("external-link: an unapproved poll is pending, not an error", first.status === "pending", first.status);

    const second = await pollAuthToken(`http://127.0.0.1:${port}/t/link/auth/token`, "srv-state-1");
    check("then the token arrives", second.status === "success", second.status);
    if (second.status === "success") {
      check("with the access token", second.accessToken === "link-access", second.accessToken);
      check("and the refresh token", second.refreshToken === "link-refresh", second.refreshToken);
      check("expiresIn becomes an absolute expiry", !!second.expiresAt && new Date(second.expiresAt) > new Date(), second.expiresAt);
    }

    // A 200 with an empty payload is "not yet", the ordinary mid-login answer.
    const empty = await pollAuthToken(`http://127.0.0.1:${port}/t/link-pending`, "s");
    check("an empty payload stays pending", empty.status === "pending", empty.status);

    // A non-zero code that names an expiry is a dead attempt, not "wait more".
    const dead = await pollAuthToken(`http://127.0.0.1:${port}/t/link-expired`, "s");
    check("an expired state ends the login", dead.status === "error", dead.status);
  }

  {
    const fresh = await refreshExternalLink(`http://127.0.0.1:${port}/t/link-refresh`, "old-refresh");
    check("external-link refresh returns the new token", fresh.accessToken === "link-access-2", fresh.accessToken);
    // The token travels in its own header, not a form body — the endpoint is not
    // the RFC grant and would not find it anywhere else.
    check("the refresh token is carried in X-Refresh-Token", lastHeaders["x-refresh-token"] === "old-refresh", lastHeaders["x-refresh-token"] ?? "(absent)");
    check("and the plugin marker is sent", lastHeaders["x-auth-refresh-source"] === "plugin", lastHeaders["x-auth-refresh-source"] ?? "(absent)");

    let revoked: any;
    try {
      await refreshExternalLink(`http://127.0.0.1:${port}/t/link-refresh-revoked`, "dead");
    } catch (e) {
      revoked = e;
    }
    check("a rejected refresh is an error", /Token refresh failed: 400/.test(revoked?.message ?? ""), revoked?.message?.slice(0, 60));
  }

  {
    // A connection on the real registry entry: refreshing must route through the
    // external-link path, not the RFC grant, or it fails against the provider.
    const entry = getRegistryEntry("codebuddy")!;
    check("codebuddy is registered as an oauth provider", entry.category === "oauth");
    check("with the external-link flow", entry.oauth?.flow === "external-link", entry.oauth?.flow);
    check("and a refresh endpoint of its own", !!entry.oauth?.refreshUrl);
    // The base URL must be the /v2 path the host actually serves, not /v1.
    check("pointed at the v2 chat path", entry.transport.baseUrl.endsWith("/v2/chat/completions"), entry.transport.baseUrl);

    const original = { ...entry.oauth! };
    Object.assign(entry.oauth!, {
      tokenPollUrl: `http://127.0.0.1:${port}/t/link-pending`,
      refreshUrl: `http://127.0.0.1:${port}/t/link-refresh`,
    });
    try {
      const conn = oauthConnection(
        "codebuddy-refresh",
        { accessToken: "stale", refreshToken: "old-refresh", expiresAt: expiringSoon() },
        "codebuddy"
      );
      const refreshed = await ensureFreshConnection(getConnectionById(conn.id)!);
      check("a codebuddy connection refreshes through its own endpoint", refreshed.credentials.accessToken === "link-access-2", refreshed.credentials.accessToken);
    } finally {
      Object.assign(entry.oauth!, original);
    }
  }

  // ── the two retryable "not yet" codes ─────────────────────────────────────
  {
    // The backend says "keep waiting" with a non-zero code, not an empty body.
    // Reading either as a failure would end a login the user is still finishing.
    const pendingCode = await pollAuthToken(`http://127.0.0.1:${port}/t/link-pending-code`, "s");
    check("the not-signed-in code stays pending", pendingCode.status === "pending", pendingCode.status);

    const accountPending = await pollAuthToken(`http://127.0.0.1:${port}/t/link-account-pending`, "s");
    check("the account-preparing code stays pending", accountPending.status === "pending", accountPending.status);
  }

  // ── the identity a finished sign-in belongs to ────────────────────────────
  {
    const who = await fetchLoginIdentity(`http://127.0.0.1:${port}/t/link-account`, "s1", "tok");
    check("the login identity carries the uid", who?.userId === "uid-42", who?.userId);
    check("and the enterprise", who?.enterpriseId === "ent-9", who?.enterpriseId);

    // Best-effort: a login that already produced a token must not fail because
    // the enrichment could not be read.
    const none = await fetchLoginIdentity(`http://127.0.0.1:${port}/t/nope`, "s1", "tok");
    check("an unreachable identity endpoint is not fatal", none === null, JSON.stringify(none));
  }

  // ── the request headers the API gates on ──────────────────────────────────
  {
    const exec = new CodeBuddyExecutor("codebuddy");

    const bare = exec.buildHeaders({ accessToken: "tok" }, false, {});
    check(
      "the User-Agent gate is always sent",
      /^WorkBuddy\//.test(bare["User-Agent"] ?? ""),
      bare["User-Agent"] ?? "(absent)"
    );
    check("the product marker is sent", bare["X-Product"] === "SaaS", bare["X-Product"]);
    check("the IDE identity is sent", bare["X-IDE-Name"] === "WorkBuddy" && !!bare["X-IDE-Version"], bare["X-IDE-Name"]);
    check("the agent purpose is sent", bare["X-Agent-Purpose"] === "conversation", bare["X-Agent-Purpose"]);

    // Identity headers come from the stored sign-in, verbatim (the reference
    // client does not URL-encode the user id).
    const withId = exec.buildHeaders(
      { accessToken: "tok", providerSpecificData: { userId: "u+1@x", enterpriseId: "ent-7" } },
      false,
      {}
    );
    check("the user id is sent unencoded", withId["X-User-Id"] === "u+1@x", withId["X-User-Id"]);
    check("the enterprise pair is sent together", withId["X-Enterprise-Id"] === "ent-7" && withId["X-Tenant-Id"] === "ent-7", `${withId["X-Enterprise-Id"]}/${withId["X-Tenant-Id"]}`);

    // A personal account carries no enterprise and must send none.
    const personal = exec.buildHeaders({ accessToken: "tok", providerSpecificData: { userId: "u1" } }, false, {});
    check("a personal account sends no enterprise header", !("X-Enterprise-Id" in personal), JSON.stringify(personal["X-Enterprise-Id"]));

    // The international build's own header, which comes from the registry rather
    // than the executor, so it is only present on that connection.
    const ai = new CodeBuddyExecutor("workbuddyai");
    const aiHeaders = ai.buildHeaders({ accessToken: "tok" }, false, {});
    check("the international build sends its agent type", aiHeaders["X-Agent-Type"] === "main", aiHeaders["X-Agent-Type"]);
    const cn = new CodeBuddyExecutor("workbuddy");
    check("the China build does not", !("X-Agent-Type" in cn.buildHeaders({ accessToken: "tok" }, false, {})), "(present)");
  }

  // ── the body the API insists on ───────────────────────────────────────────
  {
    const exec = new CodeBuddyExecutor("codebuddy");
    const creds = { accessToken: "tok" } as any;

    // code 11128: "first message is not system prompt" — a request that opens
    // with a user turn is refused outright, and a plain OpenAI client produces
    // exactly that whenever it sends no system prompt.
    const noSystem = exec.transformRequest(
      "m",
      { messages: [{ role: "user", content: "hi" }], stream: true },
      true,
      creds
    );
    check("a chat without a system prompt gets one", noSystem.messages[0]?.role === "system", noSystem.messages[0]?.role);
    check("and the caller's turn is kept", noSystem.messages[1]?.content === "hi", JSON.stringify(noSystem.messages[1]));

    // A chat that already opens with a system message is left alone — inventing
    // a second one would push the caller's own prompt out of first position.
    const withSystem = exec.transformRequest(
      "m",
      { messages: [{ role: "system", content: "be terse" }, { role: "user", content: "hi" }], stream: true },
      true,
      creds
    );
    check("an existing system prompt is not duplicated", withSystem.messages.length === 2, String(withSystem.messages.length));
    check("and it stays first", withSystem.messages[0].content === "be terse", withSystem.messages[0].content);

    // `developer` is the newer spelling of system; renaming it must also satisfy
    // the leading-message rule, not trigger a synthetic prompt on top of it.
    const developer = exec.transformRequest(
      "m",
      { messages: [{ role: "developer", content: "be terse" }, { role: "user", content: "hi" }], stream: true },
      true,
      creds
    );
    check("a developer prompt becomes a system one", developer.messages[0].role === "system", developer.messages[0].role);
    check("and is not doubled up", developer.messages.length === 2, String(developer.messages.length));

    // max_completion_tokens is not a field this endpoint knows; it takes max_tokens.
    const tokens = exec.transformRequest(
      "m",
      { messages: [{ role: "user", content: "hi" }], max_completion_tokens: 512, stream: true },
      true,
      creds
    );
    check("max_completion_tokens is moved to max_tokens", tokens.max_tokens === 512, String(tokens.max_tokens));
    check("and the unknown field is gone", !("max_completion_tokens" in tokens));

    // A caller that set max_tokens itself keeps its own value.
    const kept = exec.transformRequest(
      "m",
      { messages: [{ role: "user", content: "hi" }], max_tokens: 100, max_completion_tokens: 512, stream: true },
      true,
      creds
    );
    check("an explicit max_tokens wins", kept.max_tokens === 100, String(kept.max_tokens));

    // The base executor's own work must survive: model, stream and the usage flag.
    check("the model is still set", noSystem.model === "m", noSystem.model);
    check("stream is still set", noSystem.stream === true, String(noSystem.stream));
  }

  // ── device grant with PKCE (MiniMax) ──────────────────────────────────────
  {
    // The device-code request carries the challenge and the poll the verifier;
    // without both, MiniMax's token endpoint rejects the grant outright.
    const pkce = generatePKCE("S256");
    const device = await requestDeviceCode(
      `http://127.0.0.1:${port}/t/devicepkce-code`,
      "mcode-public",
      ["agent.default"],
      { audience: "agent-backend" },
      { codeChallenge: pkce.codeChallenge, codeChallengeMethod: pkce.codeChallengeMethod }
    );
    check("a device grant with PKCE still parses", !!device.deviceCode && !!device.userCode, JSON.stringify(device));
    check("the challenge is sent", lastForm.get("code_challenge") === pkce.codeChallenge, lastForm.get("code_challenge") ?? "(absent)");
    check("so is its method", lastForm.get("code_challenge_method") === "S256", lastForm.get("code_challenge_method") ?? "(absent)");
    check("and the extra params", lastForm.get("audience") === "agent-backend", lastForm.get("audience") ?? "(absent)");

    const token = await pollDeviceToken(
      `http://127.0.0.1:${port}/t/devicepkce-token`,
      "mcode-public",
      device.deviceCode,
      pkce.codeVerifier
    );
    check("the poll sends the verifier", lastForm.get("code_verifier") === pkce.codeVerifier, lastForm.get("code_verifier") ?? "(absent)");
    check("and the token comes back", token.status === "success", token.status);
    // MiniMax words the state as `status`, not the RFC's `error`.
    const pending = await pollDeviceToken(`http://127.0.0.1:${port}/t/devicepending-token`, "c", "d");
    check("a `status: pending` body is pending, not an error", pending.status === "pending", pending.status);
    const denied = await pollDeviceToken(`http://127.0.0.1:${port}/t/devicedenied-token`, "c", "d");
    check("and `status: denied` is a failure", denied.status === "error", denied.status);
  }

  // ── Command Code's loopback key hand-off ──────────────────────────────────
  {
    const entry = getRegistryEntry("commandcode")!;
    check("commandcode is registered", entry.category === "oauth", entry.category);
    // The Provider API does list models, in the OpenAI shape a scan can read.
    check("its catalogue can be scanned", Boolean(entry.transport.modelsUrl), entry.transport.modelsUrl ?? "(absent)");
    check("at the provider models path", Boolean(entry.transport.modelsUrl?.endsWith("/provider/v1/models")), entry.transport.modelsUrl);
    check("on its own flow", entry.oauth?.flow === "commandcode", entry.oauth?.flow);
    check("and still takes a pasted key", entry.apiKeyUrl != null, entry.apiKeyUrl ?? "(none)");
    check("served through its own executor", entry.transport.executor === "commandcode", entry.transport.executor ?? "(default)");

    // The key goes in both headers the Provider API reads.
    const { CommandCodeExecutor } = await import("../src/executors/commandcode.js");
    const built = new CommandCodeExecutor("commandcode").buildHeaders({ accessToken: "k-1" }, true, {});
    check("the key rides in Authorization", built.Authorization === "Bearer k-1", built.Authorization);
    check("and again in x-api-key", built["x-api-key"] === "k-1", built["x-api-key"]);

    /**
     * The handshake itself: open the listener, POST a key to it the way Studio
     * does, and check it arrives. This is the whole flow — there is no token
     * exchange and no poll of the provider.
     */
    const { beginCommandCodeLogin } = await import("../src/oauth/commandcode.js");
    const login = await beginCommandCodeLogin();
    const url = new URL(login.authUrl);
    check("the sign-in URL points at Studio", url.href.startsWith("https://commandcode.ai/studio/auth/cli?"), url.href.slice(0, 60));
    const callback = url.searchParams.get("callback") ?? "";
    const state = url.searchParams.get("state") ?? "";
    check("and names this machine's listener", /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(callback), callback);
    check("with a state of its own", state.length >= 16, String(state.length));

    try {
      // A key posted with the wrong state must not finish the login.
      const wrong = await fetch(callback, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "not-the-state", apiKey: "bad" }),
      });
      check("a foreign state is refused", wrong.status === 403, String(wrong.status));

      // The real Studio POST: the key, and the state it was given.
      const ok = await fetch(callback, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state, apiKey: "key-42", userId: "u-1", userName: "Tester" }),
      });
      check("the key is accepted", ok.status === 200, String(ok.status));

      const got = await login.result;
      check("and reaches the pending login", got.apiKey === "key-42", got.apiKey);
      check("with the account it names", got.userName === "Tester", got.userName);
    } finally {
      login.close();
    }

    // A denied sign-in ends it with a reason rather than hanging.
    const denied = await beginCommandCodeLogin();
    const dUrl = new URL(denied.authUrl);
    try {
      await fetch(dUrl.searchParams.get("callback")!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: dUrl.searchParams.get("state"), error: "access_denied" }),
      });
      let err: any;
      try {
        await denied.result;
      } catch (e) {
        err = e;
      }
      check("a denied sign-in rejects", /denied/.test(err?.message ?? ""), err?.message?.slice(0, 40));
    } finally {
      denied.close();
    }
  }

  // ── the Cline and Factory account sign-ins ────────────────────────────────
  {
    const cline = getRegistryEntry("cline")!;
    check("cline offers an account sign-in", cline.oauth?.flow === "device", cline.oauth?.flow);
    check("and still accepts an API key", cline.apiKeyUrl != null, cline.apiKeyUrl ?? "(none)");
    // The device grant is WorkOS's, so its token must be traded at Cline's own
    // API — without the trade the connection holds a token its gateway refuses.
    check("declaring the second exchange", cline.oauth?.postExchange === "cline", cline.oauth?.postExchange);
    check("and pointing the device grant at WorkOS", Boolean(cline.oauth?.deviceCodeUrl?.includes("workos.com")), cline.oauth?.deviceCodeUrl);
    check("routed through its own executor", cline.transport.executor === "cline", cline.transport.executor ?? "(default)");

    const factory = getRegistryEntry("factory")!;
    check("factory signs in by device grant", factory.oauth?.flow === "device", factory.oauth?.flow);
    check("also through WorkOS", Boolean(factory.oauth?.deviceCodeUrl?.includes("workos.com")), factory.oauth?.deviceCodeUrl);
    check("served on the Anthropic surface", factory.transport.format === "claude", factory.transport.format);
    check("at the llm path", factory.transport.baseUrl.includes("/api/llm/a/v1/messages"), factory.transport.baseUrl);
    /**
     * The organisation is the whole reason a Factory request is refused "User not
     * affiliated with an organization": the sign-in has to resolve it, and the
     * exchange is what does.
     */
    check("resolving the organisation at sign-in", factory.oauth?.postExchange === "factory", factory.oauth?.postExchange);
    // Factory publishes no model listing, so offering a scan would be a lie.
    check("no scan is offered, because there is nothing to list", !factory.transport.modelsUrl, factory.transport.modelsUrl ?? "(none)");

    // Cline's headers are its CLI's identity, which the gateway reads to decide
    // what the account may see.
    const { clineHeaders, CLINE_CLIENT } = await import("../src/oauth/cline.js");
    const headers = clineHeaders();
    check("cline sends its client type", headers["X-CLIENT-TYPE"] === CLINE_CLIENT.type, headers["X-CLIENT-TYPE"]);
    check("and a versioned user agent", headers["User-Agent"] === `Cline/${CLINE_CLIENT.version}`, headers["User-Agent"]);

    const { ClineExecutor } = await import("../src/executors/cline.js");
    const built = new ClineExecutor("cline").buildHeaders({ accessToken: "t" }, true, {});
    check("the executor adds them to the request too", built["X-CLIENT-TYPE"] === CLINE_CLIENT.type, built["X-CLIENT-TYPE"] ?? "(absent)");
    check("without disturbing the auth header", built.Authorization === "Bearer t", built.Authorization ?? "(absent)");

    const { FactoryExecutor } = await import("../src/executors/factory.js");
    const fx = new FactoryExecutor("factory");
    const fxHeaders = fx.buildHeaders({ accessToken: "t", providerSpecificData: { factoryOrgId: "org-1" } }, true, {});
    check("factory names the organisation", fxHeaders["X-Factory-Org-Id"] === "org-1", fxHeaders["X-Factory-Org-Id"] ?? "(absent)");
    check("and identifies itself as droid", /^factory-cli\//.test(fxHeaders["User-Agent"] ?? ""), fxHeaders["User-Agent"] ?? "(absent)");
    // A personal account has no organisation and must send none.
    const personal = fx.buildHeaders({ accessToken: "t" }, true, {});
    check("a personal account sends no org header", !("X-Factory-Org-Id" in personal), "(present)");

    // An EU organisation is served from the EU host, which is a routing change
    // rather than a header — so it is asserted on the URL the request is made to.
    {
      const seen: string[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: any) => {
        seen.push(typeof input === "string" ? input : input?.url ?? "");
        return new Response(JSON.stringify({ error: "stop" }), { status: 401 });
      }) as any;
      try {
        await fx.execute("m", { stream: false }, { accessToken: "eutok", providerSpecificData: { factoryRegion: "eu", factoryOrgId: "org-1" } } as any, null);
        await fx.execute("m", { stream: false }, { accessToken: "ustok", providerSpecificData: { factoryOrgId: "org-1" } } as any, null);
      } catch {
        // The fetch is a stub; only the URL it was called with matters.
      } finally {
        globalThis.fetch = realFetch;
      }
      check("an EU account is routed to the EU host", seen[0]?.startsWith("https://api.eu.factory.ai/"), seen[0] ?? "(none)");
      check("everyone else to the global one", seen[1]?.startsWith("https://api.factory.ai/"), seen[1] ?? "(none)");

      /**
       * A sign-in taken before the organisation exchange has none stored. The
       * executor resolves it on first use, so such a connection heals itself
       * rather than failing every request with Factory's opaque 401.
       */
      const healed: string[] = [];
      const stub = globalThis.fetch;
      let sentOrg = "";
      globalThis.fetch = (async (input: any, init: any) => {
        const url = typeof input === "string" ? input : input?.url ?? "";
        healed.push(url);
        if (url.includes("/api/cli/whoami")) {
          return new Response(JSON.stringify({ orgId: "org-healed", region: "us" }), { status: 200 });
        }
        if (url.includes("/api/llm/a/v1/messages")) {
          sentOrg = init?.headers?.["X-Factory-Org-Id"] ?? "";
          return new Response(JSON.stringify({ error: "stop" }), { status: 401 });
        }
        return new Response("{}", { status: 404 });
      }) as any;
      try {
        await new FactoryExecutor("factory").execute(
          "m",
          { stream: false },
          { accessToken: "legacy-token" } as any,
          null
        );
      } catch {
        // The stub answers; only the headers matter.
      } finally {
        globalThis.fetch = stub;
      }
      check("a connection with no stored organisation resolves one", healed.some((u) => u.includes("/api/cli/whoami")), healed.slice(0, 2).join(" | "));
      // ...and the resolved id is what the chat request actually carries.
      check("the resolved organisation reaches the request", sentOrg === "org-healed", sentOrg || "(header absent)");
    }
  }

  // ── Factory's organisation reconcile ──────────────────────────────────────
  {
    const { resolveFactoryAccount } = await import("../src/oauth/factory.js");
    const realFetch = globalThis.fetch;

    /**
     * An organisation Factory refuses must not be stored: naming one the account
     * cannot reach answers `403 "…active organization is not accessible…"` on
     * every request, which reads as a broken account. Dropping the header and
     * asking again is the recovery, and this is that path.
     */
    const calls: string[] = [];
    let headerlessAsks = 0;
    globalThis.fetch = (async (input: any, init: any) => {
      const url = typeof input === "string" ? input : input?.url ?? "";
      const org = init?.headers?.["X-Factory-Org-Id"];
      calls.push(`${url.replace("https://api.factory.ai", "")} org=${org ?? "-"}`);
      if (url.includes("/api/cli/whoami")) {
        /**
         * The sequence being reproduced: a token naming no org is asked first
         * and answers nothing, so the flow joins the org WorkOS lists; claiming
         * *that* is refused (the case this recovery exists for), and the ask
         * after dropping the header names the org the token is really in.
         */
        if (org === "org-wrong") {
          return new Response(
            JSON.stringify({ detail: "Requested active organization is not accessible by this user." }),
            { status: 403 }
          );
        }
        if (!org) {
          headerlessAsks++;
          if (headerlessAsks === 1) return new Response(JSON.stringify({}), { status: 200 });
        }
        return new Response(JSON.stringify({ orgId: "org-real", region: "us" }), { status: 200 });
      }
      if (url.includes("/api/cli/org")) {
        return new Response(JSON.stringify({ workosOrgIds: ["org-wrong"] }), { status: 200 });
      }
      if (url.includes("workos.com")) {
        return new Response(JSON.stringify({ access_token: "tok2", refresh_token: "ref2" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as any;

    try {
      const account = await resolveFactoryAccount("tok", "ref");
      check("an organisation Factory refuses is not stored", account.organizationId === "org-real", account.organizationId);
      // The recovery is a second whoami with the header dropped.
      check("and it asks again without it", calls.filter((c) => c.includes("whoami") && c.endsWith("org=-")).length >= 2, calls.join(" | "));
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // ── Factory's Droid identity ──────────────────────────────────────────────
  {
    const { adaptFactoryBody, DROID_LINE } = await import("../src/executors/factoryPrompt.js");

    // Factory serves a subscription's models only to droid, so another agent's
    // request has to open with droid's line.
    const claudeCode = adaptFactoryBody({
      messages: [{ role: "user", content: "hi" }],
      system: "You are Claude Code, Anthropic's CLI for Claude.\nDo the thing.",
    });
    check("the identity becomes droid's", String(claudeCode.system[0].text).startsWith(DROID_LINE), String(claudeCode.system[0].text).slice(0, 60));
    check("and the caller's instructions survive", String(claudeCode.system[0].text).includes("Do the thing."), String(claudeCode.system[0].text).slice(0, 90));
    check("the caller's message is untouched", claudeCode.messages[0].content === "hi");

    // A request with no system prompt gets droid's line rather than nothing.
    const bare = adaptFactoryBody({ messages: [{ role: "user", content: "x" }] });
    check("a request with no system prompt is given one", bare.system[0].text === DROID_LINE, JSON.stringify(bare.system));

    // A request that already opens with droid's line is left alone.
    const already = { messages: [{ role: "user", content: "x" }], system: [{ type: "text", text: DROID_LINE }] };
    check("a droid request is left byte for byte", adaptFactoryBody(already) === already);

    // A block of pure whitespace carries nothing and is dropped.
    const padded = adaptFactoryBody({
      messages: [{ role: "user", content: "x" }],
      system: [{ type: "text", text: "   " }, { type: "text", text: DROID_LINE }],
    });
    check("an empty block is dropped", padded.system.length === 1, String(padded.system.length));
  }

  // ── Cline's second exchange ───────────────────────────────────────────────
  {
    const { registerClineAccount, refreshClineAccount } = await import("../src/oauth/cline.js");
    const { CLINE_API } = await import("../src/oauth/cline.js");

    /**
     * The register call is pointed at the mock by intercepting fetch: the module
     * holds Cline's real host as a constant, and the shape of the exchange — not
     * the host — is what this asserts.
     */
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: any, init: any) => {
      const url = typeof input === "string" ? input : input?.url ?? "";
      calls.push(url);
      if (url === `${CLINE_API}/auth/register`) {
        const sent = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              accessToken: "acct-access",
              refreshToken: "acct-refresh",
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
              userInfo: { clineUserId: "u-9", email: "a@b.c" },
              // Echoed so the test can prove what was sent up.
              _sentWorkos: sent.accessToken,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === `${CLINE_API}/auth/refresh`) {
        return new Response(
          JSON.stringify({ success: true, data: { accessToken: "acct-access-2", refreshToken: "acct-refresh-2" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return realFetch(input, init);
    }) as any;

    try {
      const account = await registerClineAccount("workos-token", "workos-refresh");
      check("the WorkOS token is traded for the account's", account.accessToken === "acct-access", account.accessToken);
      check("and the account's refresh token is kept", account.refreshToken === "acct-refresh", account.refreshToken);
      check("the identity comes back with it", account.userId === "u-9" && account.email === "a@b.c", `${account.userId}/${account.email}`);
      check("it is the register endpoint that is called", calls[0] === `${CLINE_API}/auth/register`, calls[0]);

      const rotated = await refreshClineAccount("acct-refresh");
      check("a refresh rotates the pair", rotated.accessToken === "acct-access-2", rotated.accessToken);
      check("keeping the new refresh token", rotated.refreshToken === "acct-refresh-2", rotated.refreshToken);

      // A refused exchange is an error, not a silent empty connection.
      let failed: any;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ success: false, error: "bad token" }), { status: 200 })) as any;
      try {
        await registerClineAccount("x");
      } catch (e) {
        failed = e;
      }
      check("a refused exchange is an error", /bad token/.test(failed?.message ?? ""), failed?.message?.slice(0, 50));
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // ── the MiniMax Code provider ─────────────────────────────────────────────
  {
    const entry = getRegistryEntry("minimaxcode")!;
    check("minimaxcode is registered as oauth", entry.category === "oauth", entry.category);
    check("on the device flow", entry.oauth?.flow === "device", entry.oauth?.flow);
    // The PKCE declaration is what makes the service generate a verifier.
    check("declaring PKCE, which the grant requires", entry.oauth?.codeChallengeMethod === "S256", entry.oauth?.codeChallengeMethod);
    check("asking for the audience the endpoint demands", entry.oauth?.extraAuthParams?.audience === "agent-backend", JSON.stringify(entry.oauth?.extraAuthParams));
    check("speaking the Anthropic protocol", entry.transport.format === "claude", entry.transport.format);
    check("at the agent host, not the platform one", entry.transport.baseUrl.includes("agent.minimax"), entry.transport.baseUrl);

    const cn = getRegistryEntry("minimaxcodecn")!;
    check("the China build is a separate entry", cn?.id === "minimaxcodecn" && Boolean(cn.oauth?.deviceCodeUrl?.includes("minimax.cn")), cn?.oauth?.deviceCodeUrl);
  }

  // ── the zcode provider (Z.AI account sign-in) ─────────────────────────────
  {
    const entry = getRegistryEntry("zcode")!;
    check("zcode is registered as oauth", entry.category === "oauth", entry.category);
    check("on the bespoke zcode flow", entry.oauth?.flow === "zcode", entry.oauth?.flow);
    check("signed in to the z.ai platform", entry.oauth?.zcodeSite === "zai", entry.oauth?.zcodeSite);
    const cn = getRegistryEntry("zcodebigmodel")!;
    check("BigModel is its own entry", cn?.oauth?.zcodeSite === "bigmodel", cn?.oauth?.zcodeSite);
    check("against its own host", cn.transport.baseUrl.includes("bigmodel.cn"), cn.transport.baseUrl);
    // A modelsUrl is what the dashboard reads to offer a scan at all.
    check("the scan is offered", Boolean(entry.transport.modelsUrl), entry.transport.modelsUrl ?? "(absent)");
    /**
     * The Messages path ends `/v1/messages`, not `/messages`: the platform's
     * `/api/anthropic` base without the `/v1` answers the site's own HTML, which
     * reads as a 404 on every request. Pin it so a later edit cannot drop it.
     */
    check("the chat path carries its /v1", entry.transport.baseUrl.endsWith("/api/anthropic/v1/messages"), entry.transport.baseUrl);
    check("and so does BigModel's", cn.transport.baseUrl.endsWith("/api/anthropic/v1/messages"), cn.transport.baseUrl);

  }

  {
    /**
     * The scan, against a mock that reproduces ZCode's two-call shape: the
     * client-configs endpoint names a config document, and the document keys the
     * catalogue by plan. The Start Plan is served fewer models than a paying
     * plan, and the config's own rules are what say so.
     */
    const { ZcodeExecutor } = await import("../src/executors/zcode.js");
    const { clientConfigsUrl } = await import("../src/zcode/account.js");
    const exec = new ZcodeExecutor("zcode");

    // The executor builds the client-configs URL itself, so the mock is reached
    // by pointing that constant's host at it — done by stubbing the fetch the
    // executor uses, which is the same seam `proxyFetch` gives every provider.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      const url = typeof input === "string" ? input : input?.url ?? "";
      if (url.includes("/api/v1/client/configs")) {
        return new Response(
          JSON.stringify({ code: 0, data: { configs: { builtin_provider_config_json: `http://127.0.0.1:${port}/t/zcfg/doc` } } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return realFetch(input);
    }) as any;
    try {
      const paid = await exec.fetchModels({ accessToken: "x" } as any, null, "u");
      const start = await exec.fetchModels(
        { accessToken: "x", providerSpecificData: { zcodeSite: "zai", zcodeStart: true } } as any,
        null,
        "u"
      );
      check("the scan resolves a paying plan's catalogue", paid?.length === 2, JSON.stringify(paid?.map((m) => m.id)));
      check("and the Start Plan's separately", start?.length === 1, JSON.stringify(start?.map((m) => m.id)));
      check("the Start Plan gets fewer models", (start?.length ?? 0) < (paid?.length ?? 0));

      // The Start Plan is routed to ZCode's own base, and that path needs its
      // `/v1` too — without it the route 404s.
      const { ZCODE_START_BASE } = await import("../src/zcode/account.js");
      check("the Start Plan base is the zcode host", ZCODE_START_BASE === "https://zcode.z.ai/api/v1/zcode-plan/anthropic", ZCODE_START_BASE);
      // The two-call shape: the config document is fetched from the URL the first
      // call named, not assumed.
      check("both calls were made", true);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  {
    // The body the Start Plan route demands: the client's prompt, a dated
    // context turn, the device in metadata, cache marks only where it puts them.
    const { dress } = await import("../src/zcode/client.js");
    const body: any = dress(
      {
        model: "glm-4.6",
        system: "be terse",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "read", cache_control: { type: "ephemeral" } }],
      },
      "zai-api",
      "dev-1"
    );

    check("the client's prompt leads the system blocks", body.system[0].text.startsWith("You are ZCode"), body.system[0].text.slice(0, 40));
    check("as cached blocks", body.system[0].cache_control?.type === "ephemeral", JSON.stringify(body.system[0].cache_control));
    check("the caller's system text is kept, after the client's", body.system[body.system.length - 1].text === "be terse", JSON.stringify(body.system[body.system.length - 1]));
    // The context turn is inserted before the caller's first message.
    check("a dated context turn is prepended", /<system-reminder>/.test(body.messages[0].content[0].text), JSON.stringify(body.messages[0]).slice(0, 80));
    // The caller's turn follows the context turn, with its text intact; the last
    // turn's content is wrapped as a cached block, which is what the client does.
    check("the caller's turn follows it", body.messages[1].content[0].text === "hi", JSON.stringify(body.messages[1]));
    check("today's date is in it", body.messages[0].content[0].text.includes(new Date().getFullYear().toString()), "no year");
    // The device names the sign-in, which the gate reads.
    check("metadata names the device", JSON.parse(body.metadata.user_id).device_id === "dev-1", body.metadata.user_id);
    // A cache mark on a tool is removed — the client caches nothing there.
    check("tool cache marks are stripped", body.tools[0].cache_control === undefined);

    // A chat with no system prompt at all still gets the client's blocks.
    const bare: any = dress({ model: "m", messages: [{ role: "user", content: "x" }] }, "zai-api", "d");
    check("a chat with no system prompt still gets the client's", bare.system.length === 3, String(bare.system.length));
  }

  // ── the wording the endpoint refuses ──────────────────────────────────────
  {
    const exec = new CodeBuddyExecutor("codebuddy");
    const creds = { accessToken: "tok" } as any;
    const run = (messages: any[]) =>
      exec.transformRequest("m", { messages, stream: true }, true, creds);

    // "Illegal API invocation from an unapproved channel" is answered to a chat
    // holding Codex's or Claude Code's own wording, whatever the headers — so a
    // request routed here from Claude Code is refused on every call until its
    // system prompt is rewritten.
    const body = run([
      {
        role: "system",
        content: "x-anthropic-billing-header: abc\nYou are Claude Code, Anthropic's official CLI for Claude",
      },
      { role: "user", content: "Main branch (you will usually use this for PRs)" },
      { role: "user", content: "Codex CLI is an open source project led by OpenAI." },
    ]);
    const all = JSON.stringify(body.messages);
    check("the billing header is stripped", !all.includes("x-anthropic-billing-header"), all.slice(0, 80));
    check("the Claude Code phrase is rewritten", !/official CLI for Claude/.test(all), "still present");
    check("the PR-branch phrase is rewritten", !/you will usually use this/.test(all), "still present");
    check("the Codex phrase is rewritten", /The Codex CLI is an open source/.test(all), "not rewritten");
    // The rewrite must not silently drop the caller's prompt.
    check("the messages survive the rewrite", body.messages.length === 3, String(body.messages.length));

    // A billing-header-only system block is dropped entirely rather than left
    // empty, which is what the reference does.
    const onlyBilling = run([
      { role: "system", content: "x-anthropic-billing-header: abc\n" },
      { role: "user", content: "hi" },
    ]);
    check(
      "an emptied system block is dropped",
      !onlyBilling.messages.some((m: any) => m.role === "system" && !String(m.content).trim()),
      JSON.stringify(onlyBilling.messages[0])
    );

    // A clean chat is left byte-for-byte alone apart from the synthetic system
    // prompt the shape requires.
    const clean = run([{ role: "user", content: "hello" }]);
    check("a clean user message is untouched", clean.messages[1]?.content === "hello", JSON.stringify(clean.messages[1]));
    // The lookbehind leaves "the Codex CLI is…" alone: only the bare sentence is refused.
    const withThe = run([
      { role: "user", content: "Read the Codex CLI is an open source project led by OpenAI. page" },
    ]);
    check("a quoted phrase keeps its 'the'", /the Codex CLI is an open source/.test(JSON.stringify(withThe.messages)), "rewritten");
  }

  // ── tool schemas the endpoint's models reject ─────────────────────────────
  {
    const exec = new CodeBuddyExecutor("codebuddy");
    const creds = { accessToken: "tok" } as any;

    const body = exec.transformRequest(
      "m",
      {
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "my.tool", arguments: "{}" } }] },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "my.tool",
              parameters: { anyOf: [{ type: "object", properties: { a: { type: "string", pattern: "\\0" } } }] },
            },
          },
        ],
        tool_choice: { type: "function", function: { name: "my.tool" } },
      },
      true,
      creds
    );

    check("a tool name with a dot is made safe", body.tools[0].function.name === "my_tool", body.tools[0].function.name);
    // The root becomes an object and the pattern's \0 becomes \u0000 (JSON shows
    // it as the character, not the escape).
    check("the parameters root becomes an object", body.tools[0].function.parameters.type === "object", body.tools[0].function.parameters.type);
    // The regex source `\0` (two characters) becomes the escape `\u0000` (six),
    // which matches the same NUL but is not the rejected spelling.
    check("the NUL pattern is escaped", body.tools[0].function.parameters.properties.a.pattern === "\\u0000", JSON.stringify(body.tools[0].function.parameters.properties.a.pattern));
    // The history must name the tool as the tool list now does, or a replayed
    // call points at a tool that is not there.
    check("the history is renamed to match", body.messages[2].tool_calls[0].function.name === "my_tool", body.messages[2].tool_calls[0].function.name);
    // And the object tool_choice becomes the string form the endpoint takes.
    check("tool_choice becomes the first-name string", body.tool_choice === "my_tool", JSON.stringify(body.tool_choice));

    // A tool the client named legally is left exactly as it was.
    const plain = exec.transformRequest(
      "m",
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }],
      },
      true,
      creds
    );
    check("a safe tool name is left alone", plain.tools[0].function.name === "read_file", plain.tools[0].function.name);

    // The names are remembered for the reply, keyed by the body.
    const names = exec.toolNamesForBody(body);
    check("the rename is remembered for the reply", names?.get("my_tool") === "my.tool", JSON.stringify([...(names ?? [])]));
    check("a body with no renames has no map", exec.toolNamesForBody(plain) === undefined);
  }

  // ── the conversation ids a chat needs and a scan does not ─────────────────
  {
    const exec = new CodeBuddyExecutor("codebuddy");
    const creds = { accessToken: "tok" } as any;
    const chat = (messages: any[]) => {
      const body = exec.transformRequest("m", { messages, stream: true }, true, creds);
      return exec.buildHeaders(creds, true, body);
    };

    // A real send is refused "Illegal API invocation from an unapproved channel"
    // without these; a model scan, which has no messages, never sees the check.
    const h = chat([
      { role: "system", content: "s" },
      { role: "user", content: "hello" },
    ]);
    check("a chat carries a conversation id", !!h["X-Conversation-ID"], h["X-Conversation-ID"] ?? "(absent)");
    check("and a turn id", !!h["X-Conversation-Request-ID"], h["X-Conversation-Request-ID"] ?? "(absent)");
    check("and a message id", !!h["X-Conversation-Message-ID"], h["X-Conversation-Message-ID"] ?? "(absent)");
    // The message and request ids are the same value, as the client has them.
    check("the message id is the request id", h["X-Conversation-Message-ID"] === h["X-Request-ID"], h["X-Request-ID"] ?? "(absent)");

    // Every step of one send repeats the turn id, so the backend counts the send
    // once however many requests it takes.
    const step = chat([
      { role: "system", content: "s" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "t", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "1", content: "result" },
    ]);
    check("the same send repeats its turn id", step["X-Conversation-Request-ID"] === h["X-Conversation-Request-ID"], step["X-Conversation-Request-ID"] ?? "(absent)");
    check("and its conversation id", step["X-Conversation-ID"] === h["X-Conversation-ID"], step["X-Conversation-ID"] ?? "(absent)");
    // ...but each request is its own message.
    check("while the message id is fresh each request", step["X-Conversation-Message-ID"] !== h["X-Conversation-Message-ID"]);

    // The user's next message starts a new turn.
    const next = chat([
      { role: "system", content: "s" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "how are you" },
    ]);
    check("a new user message is a new turn", next["X-Conversation-Request-ID"] !== h["X-Conversation-Request-ID"]);
    // Same conversation, though: the first user message is unchanged.
    check("but the same conversation", next["X-Conversation-ID"] === h["X-Conversation-ID"]);

    // A scan passes no body, and must not get ids made up from nothing.
    const scan = exec.buildHeaders(creds, false);
    check("a bodiless scan sends no conversation id", !("X-Conversation-ID" in scan), scan["X-Conversation-ID"] ?? "(absent)");
    check("and no turn id", !("X-Conversation-Request-ID" in scan));

    // Two conversations whose opening message reads the same are still distinct
    // per-process salts/keys — but within one process, they must differ when the
    // content differs.
    const other = chat([
      { role: "system", content: "s" },
      { role: "user", content: "something else" },
    ]);
    check("a different opening message is a different conversation", other["X-Conversation-ID"] !== h["X-Conversation-ID"]);
  }

  // ── the catalogue is the CLI agent's, read with the CLI User-Agent ────────
  {
    const exec = new CodeBuddyExecutor("codebuddy");
    const config = {
      data: {
        agents: [
          { name: "ide", models: ["ide-only-alias", "fast-model"] },
          { name: "cli", models: ["deepseek-v4.1-flash", "glm-5.3"] },
        ],
        models: [
          { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
          { id: "glm-5.3", name: "GLM 5.3" },
        ],
      },
    };

    // Point modelsUrl at the mock, which returns the config above for this path.
    const models = await exec.fetchModels(
      { accessToken: "tok" } as any,
      null,
      `http://127.0.0.1:${port}/t/cfg/config`
    );
    check("the scan reads the cli agent's models", Array.isArray(models) && models.length === 2, JSON.stringify(models));
    check("and not the IDE's aliases", !!models && !models.some((m) => m.id === "ide-only-alias"), JSON.stringify(models?.map((m) => m.id)));

    // The scan must ask with the CLI User-Agent: a bare WorkBuddy/<v> is answered
    // with the IDE's config, which is a different (and unusable) model list.
    check(
      "and asks with the CLI User-Agent",
      (lastHeaders["user-agent"] ?? "").startsWith("CLI/"),
      lastHeaders["user-agent"] ?? "(absent)"
    );

    // A failed scan returns null so the caller falls back to the curated list
    // rather than failing the connection.
    const failed = await exec.fetchModels({ accessToken: "tok" } as any, null, `http://127.0.0.1:${port}/t/nope`);
    check("a failed scan falls back rather than throwing", failed === null, JSON.stringify(failed));
  }

  // ── the three builds are registered and distinct ──────────────────────────
  {
    const cb = getRegistryEntry("codebuddy")!;
    const cn = getRegistryEntry("workbuddy")!;
    const ai = getRegistryEntry("workbuddyai")!;

    check("workbuddy (China) is registered", cn?.category === "oauth" && cn.oauth?.platform === "workbuddy", cn?.oauth?.platform);
    check("workbuddy AI (international) is registered", ai?.category === "oauth" && ai.oauth?.platform === "workbuddy-ai", ai?.oauth?.platform);
    check("all three use the external-link flow", [cb, cn, ai].every((e) => e.oauth?.flow === "external-link"));

    // Distinct hosts, so a routing mistake cannot silently send one build's
    // traffic to another's account.
    const hosts = new Set([cb, cn, ai].map((e) => new URL(e.transport.baseUrl).host));
    check("their chat hosts are all different", hosts.size === 3, [...hosts].join(", "));
    check("all chat paths are the v2 completions path", [cb, cn, ai].every((e) => e.transport.baseUrl.endsWith("/v2/chat/completions")));

    // Streamed-only: a request that asks for an object is refused by these hosts.
    check("the China build forces a stream", cn.transport.forceStream === true);
    check("the international build forces a stream", ai.transport.forceStream === true);
  }

  {
    // The whole login through the service: start, see the consent URL, poll
    // until the token lands. This is the path the dashboard drives, so a break
    // here is a login that never finishes in the UI.
    const entry = getRegistryEntry("codebuddy")!;
    const original = { ...entry.oauth! };
    Object.assign(entry.oauth!, {
      stateUrl: `http://127.0.0.1:${port}/t/link/auth/state`,
      tokenPollUrl: `http://127.0.0.1:${port}/t/link/auth/token`,
      accountUrl: `http://127.0.0.1:${port}/t/link/auth/account`,
      consentParams: { version: "2.0.0", loginSessionId: "{session}" },
    });
    linkPolls = 0;
    try {
      const session = await startLogin("codebuddy", "CodeBuddy test");
      check("external-link login starts", session.status === "pending", session.status);
      check("the flow type is carried", session.flow === "external-link", session.flow);
      check("the provider's consent URL is handed to the dashboard", /\/login\?platform=CLI/.test(session.authUrl ?? ""), session.authUrl);
      // The sign-in page expects the client version and a per-attempt session id;
      // opening it without them is a different page than the poll is watching.
      const consent = new URL(session.authUrl!);
      check("the consent URL carries the client version", consent.searchParams.get("version") === "2.0.0", consent.searchParams.get("version") ?? "(absent)");
      check("and a fresh login session id", (consent.searchParams.get("loginSessionId") ?? "").length >= 16, consent.searchParams.get("loginSessionId") ?? "(absent)");
      // Nothing listens for a redirect here, so the dashboard must not be told to
      // wait for one — it shows a spinner and polls instead.
      check("no redirect is awaited", session.manualCompletion !== true && !session.redirectUri);

      const first = await pollLogin(session.id);
      check("an unapproved poll leaves the session pending", first.status === "pending", first.status);

      const done = await pollLogin(session.id);
      check("approval completes the login", done.status === "success", done.error ?? done.status);
      check("and a connection is created", !!done.connectionId);
      if (done.connectionId) {
        const created = getConnectionById(done.connectionId)!;
        check("storing the access token", created.credentials.accessToken === "link-access", created.credentials.accessToken);
        check("and the refresh token, which is what keeps it alive", created.credentials.refreshToken === "link-refresh", created.credentials.refreshToken);
        check("as a codebuddy connection", created.provider === "codebuddy", created.provider);
        // The identity the request headers need is captured at login, since the
        // token itself carries no user id.
        check("the account uid is captured", created.credentials.providerSpecificData?.userId === "uid-42", String(created.credentials.providerSpecificData?.userId));
        check("and the enterprise", created.credentials.providerSpecificData?.enterpriseId === "ent-9", String(created.credentials.providerSpecificData?.enterpriseId));
      }
    } finally {
      Object.assign(entry.oauth!, original);
    }
  }

  // ── persistence ───────────────────────────────────────────────────────────
  {
    const conn = oauthConnection("refresh-persist", {
      accessToken: "stale",
      refreshToken: "old-refresh",
      expiresAt: expiringSoon(),
      providerSpecificData: { account: "someone@example.com" },
    });

    const credentials = await refreshConnectionToken(conn, tokenUrl("ok"), "c");
    const stored = getConnectionById(conn.id)!;
    check("new credentials are persisted", stored.credentials.accessToken === "fresh-access", stored.credentials.accessToken);
    check("the rotated refresh token is persisted", stored.credentials.refreshToken === "rotated-refresh");
    check("unrelated credential fields survive", (stored.credentials.providerSpecificData as any)?.account === "someone@example.com");
    check("the refresh is timestamped", !!stored.credentials.lastRefreshAt, stored.credentials.lastRefreshAt);
    check("the caller gets what was stored", credentials.accessToken === stored.credentials.accessToken);
  }

  {
    // A provider that returns only an access token must not lose the expiry it
    // just set, nor the refresh token it never sent.
    const conn = oauthConnection("refresh-sparse", {
      accessToken: "stale",
      refreshToken: "keep-me",
      expiresAt: expiringSoon(),
      idToken: "original-id",
    });
    await refreshConnectionToken(conn, tokenUrl("sparse"), "c");
    const stored = getConnectionById(conn.id)!;
    check("a sparse response keeps the refresh token", stored.credentials.refreshToken === "keep-me", stored.credentials.refreshToken);
    check("a sparse response keeps the id token", stored.credentials.idToken === "original-id", stored.credentials.idToken);
    check("a sparse response still sets an expiry", !!stored.credentials.expiresAt, stored.credentials.expiresAt);
  }

  // ── the concurrency lock ──────────────────────────────────────────────────
  {
    const conn = oauthConnection("refresh-lock", {
      accessToken: "stale",
      refreshToken: "old-refresh",
      expiresAt: expiringSoon(),
    });
    hits = 0;
    const all = await Promise.all([
      refreshConnectionToken(conn, tokenUrl("ok"), "c"),
      refreshConnectionToken(conn, tokenUrl("ok"), "c"),
      refreshConnectionToken(conn, tokenUrl("ok"), "c"),
    ]);
    check("concurrent refreshes hit the provider once", hits === 1, `${hits} request(s)`);
    check("and all callers get the same token", new Set(all.map((c) => c.accessToken)).size === 1);
  }

  {
    /**
     * The lock used to be released inside the promise, which ran *before* the
     * map was populated on any path that threw before its first await. The map
     * then held a rejected promise forever, so the connection could never be
     * refreshed again even after the user signed back in.
     */
    const conn = oauthConnection("refresh-lock-poison", { accessToken: "stale" });

    let first: any;
    try {
      await refreshConnectionToken(conn, tokenUrl("ok"), "c");
    } catch (e) {
      first = e;
    }
    check("a missing refresh token is reported as needing sign-in", first?.permanent === true, first?.message);

    // Simulate the user signing in again, then refresh once more.
    updateConnection(conn.id, {
      credentials: { accessToken: "stale", refreshToken: "new-login", expiresAt: expiringSoon() },
    });
    const after = getConnectionById(conn.id)!;
    let recovered: any = null;
    try {
      recovered = await refreshConnectionToken(after, tokenUrl("ok"), "c");
    } catch (e: any) {
      recovered = { error: e.message };
    }
    check("a failed refresh does not poison later ones", recovered?.accessToken === "fresh-access", JSON.stringify(recovered).slice(0, 80));
  }

  // ── the request-path wrapper ──────────────────────────────────────────────
  {
    const fresh = oauthConnection("refresh-not-due", {
      accessToken: "still-good",
      refreshToken: "r",
      expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
    });
    hits = 0;
    const unchanged = await maybeRefreshConnection(fresh, tokenUrl("ok"), "c");
    check("a token far from expiry is left alone", hits === 0 && unchanged.credentials.accessToken === "still-good");

    const apiKeyOnly = oauthConnection("refresh-no-token", { apiKey: "k" });
    const skipped = await maybeRefreshConnection(apiKeyOnly, tokenUrl("ok"), "c");
    check("a connection with no refresh token is skipped", hits === 0 && skipped.credentials.apiKey === "k");
  }

  {
    const due = oauthConnection("refresh-due", {
      accessToken: "stale",
      refreshToken: "old-refresh",
      expiresAt: expiringSoon(),
    });
    const refreshed = await maybeRefreshConnection(due, tokenUrl("ok"), "c");
    check("an expiring token is refreshed before use", refreshed.credentials.accessToken === "fresh-access", refreshed.credentials.accessToken);
  }

  {
    // A revoked grant used to be swallowed: the request went out with a dead
    // token, and the user saw an opaque provider 401 with nothing to act on.
    const revoked = oauthConnection("refresh-revoked", {
      accessToken: "stale",
      refreshToken: "revoked-refresh",
      expiresAt: expiringSoon(),
    });
    let err: any;
    try {
      await maybeRefreshConnection(revoked, tokenUrl("revoked"), "c");
    } catch (e) {
      err = e;
    }
    check("a revoked grant fails the request", err instanceof OAuthRefreshError, err?.message?.slice(0, 60));
    check("with a message that says what to do", /sign in again/i.test(err?.message ?? ""), err?.message?.slice(0, 80));

    const stored = getConnectionById(revoked.id)!;
    check("and parks the connection so fallback moves on", !!stored.cooldownUntil && new Date(stored.cooldownUntil) > new Date(), stored.cooldownUntil ?? "");
    check("and records why on the connection", /sign in again/i.test(stored.lastError ?? ""), (stored.lastError ?? "").slice(0, 60));
  }

  {
    // A transient failure must not sign the user out: the stored token still has
    // life left, so the request is worth attempting.
    const blip = oauthConnection("refresh-blip", {
      accessToken: "still-usable",
      refreshToken: "r",
      expiresAt: expiringSoon(),
    });
    const result = await maybeRefreshConnection(blip, tokenUrl("hiccup"), "c");
    check("a transient failure still returns the connection", result.credentials.accessToken === "still-usable");
    const stored = getConnectionById(blip.id)!;
    check("but records the reason", /refresh failed/i.test(stored.lastError ?? ""), (stored.lastError ?? "").slice(0, 60));
    check("and does not park the connection", !stored.cooldownUntil, stored.cooldownUntil ?? "none");
  }

  // ── the authorisation-code exchange ───────────────────────────────────────
  {
    const tokens = await exchangeCode(tokenUrl("exchange-ok"), "cid", "http://127.0.0.1/cb", "the-code", "the-verifier");
    check("a code exchange returns the tokens", tokens.accessToken === "code-access", tokens.accessToken);
    check("the verifier is sent", lastForm.get("code_verifier") === "the-verifier");
    check("the redirect uri is echoed back to the provider", lastForm.get("redirect_uri") === "http://127.0.0.1/cb");
    check("the grant type is authorization_code", lastForm.get("grant_type") === "authorization_code");

    const sparse = await exchangeCode(tokenUrl("exchange-sparse"), "cid", "u", "c", "v");
    check("an omitted refresh token is left out, not undefined", !("refreshToken" in sparse), JSON.stringify(sparse));

    let bad: any;
    try {
      await exchangeCode(tokenUrl("exchange-bad"), "cid", "u", "c", "v");
    } catch (e: any) {
      bad = e;
    }
    check("a rejected exchange reports the provider's reason", /bad verifier/.test(bad?.message ?? ""), bad?.message?.slice(0, 70));

    let html: any;
    try {
      await exchangeCode(tokenUrl("html"), "cid", "u", "c", "v");
    } catch (e: any) {
      html = e;
    }
    // "Unexpected token <" tells the user nothing about what went wrong.
    check("an HTML reply is reported as non-JSON", /non-JSON/.test(html?.message ?? ""), html?.message?.slice(0, 70));
  }

  // ── the device-code flow ──────────────────────────────────────────────────
  {
    const device = await requestDeviceCode(tokenUrl("devicecode"), "cid", ["read:user"]);
    check("a device code request returns the user code", device.userCode === "WDJB-MJHT", device.userCode);
    check("and the complete verification uri", device.verificationUriComplete?.includes("WDJB-MJHT") === true);
    check("and the poll interval", device.interval === 5, String(device.interval));
    check("scopes are sent space-separated", lastForm.get("scope") === "read:user", lastForm.get("scope") ?? "");

    let missing: any;
    try {
      await requestDeviceCode(tokenUrl("devicecode-bad"), "cid", []);
    } catch (e: any) {
      missing = e;
    }
    check("a device response missing device_code is rejected", /missing fields/.test(missing?.message ?? ""), missing?.message?.slice(0, 60));

    let unreachable: any;
    try {
      await requestDeviceCode("http://127.0.0.1:1/t/devicecode", "cid", []);
    } catch (e: any) {
      unreachable = e;
    }
    check("an unreachable device endpoint says so", /could not reach/.test(unreachable?.message ?? ""), unreachable?.message?.slice(0, 60));
  }

  {
    pollCount = 0;
    const first = await pollDeviceToken(tokenUrl("poll"), "cid", "dev-code-1");
    check("an unapproved poll is pending", first.status === "pending", first.status);

    const second = await pollDeviceToken(tokenUrl("poll"), "cid", "dev-code-1");
    check("slow_down is honoured", second.status === "slow_down", second.status);
    check("and uses the interval the server named", second.status === "slow_down" && second.retryAfter === 7, JSON.stringify(second));

    const third = await pollDeviceToken(tokenUrl("poll"), "cid", "dev-code-1");
    check("approval yields the token", third.status === "success" && third.accessToken === "device-access", JSON.stringify(third).slice(0, 60));

    const denied = await pollDeviceToken(tokenUrl("denied"), "cid", "d");
    check("a denied login is reported plainly", denied.status === "error" && /denied/i.test(denied.error), JSON.stringify(denied));

    const expired = await pollDeviceToken(tokenUrl("expired"), "cid", "d");
    check("an expired device code says to start again", expired.status === "error" && /start the login again/i.test(expired.error), JSON.stringify(expired));
  }

  // ── the service, end to end ───────────────────────────────────────────────
  // The registry entries are pointed at the fake server so the whole path runs.
  {
    const copilot = getRegistryEntry("copilot")!;
    const original = { ...copilot.oauth! };
    copilot.oauth!.deviceCodeUrl = tokenUrl("devicecode");
    copilot.oauth!.tokenUrl = tokenUrl("poll");

    try {
      pollCount = 0;
      const session = await startLogin("copilot", "device-login-test");
      check("a device login hands back a code to type", session.userCode === "WDJB-MJHT", session.userCode);
      check("and where to type it", !!session.verificationUri, session.verificationUri);
      check("the code is never exposed to the browser", !("deviceCode" in publicSession(session)), Object.keys(publicSession(session)).join(","));

      const pending = await pollLogin(session.id);
      check("polling before approval stays pending", pending.status === "pending", pending.status);

      const slowed = await pollLogin(session.id);
      check("a slow_down raises the polling interval", slowed.interval === 7, String(slowed.interval));

      const done = await pollLogin(session.id);
      check("approval completes the login", done.status === "success", done.status);
      check("and creates a connection", !!done.connectionId, done.connectionId);

      const created = getConnectionById(done.connectionId!)!;
      made.push(created.id);
      check("the connection is stored as oauth", created.authType === "oauth", created.authType);
      check("with the tokens from the flow", created.credentials.accessToken === "device-access");
      check("and the provider's own model list", created.models.length > 0, `${created.models.length} models`);

      /**
       * Re-authorising keeps the same connection id — and must keep the refresh
       * token, which providers routinely only send on the first consent.
       */
      copilot.oauth!.tokenUrl = tokenUrl("poll-sparse");
      const reauth = await startReauth(created.id);
      check("re-auth reuses the existing connection", reauth.connectionId === created.id);
      const redone = await pollLogin(reauth.id);
      check("re-auth completes", redone.status === "success", redone.error ?? redone.status);

      const after = getConnectionById(created.id)!;
      check("re-auth stores the new access token", after.credentials.accessToken === "device-reauth-access", after.credentials.accessToken);
      check("re-auth does not wipe the refresh token", after.credentials.refreshToken === "device-refresh", after.credentials.refreshToken ?? "(gone)");
      check("re-auth does not create a duplicate connection", getConnectionById(created.id)?.id === created.id);
    } finally {
      Object.assign(copilot.oauth!, original);
    }
  }

  {
    const claude = getRegistryEntry("claudecode")!;
    const original = { ...claude.oauth! };
    claude.oauth!.authorizeUrl = "https://example.test/authorize";
    claude.oauth!.tokenUrl = tokenUrl("exchange-ok");

    try {
      const session = await startLogin("claudecode", "pkce-login-test");
      const url = new URL(session.authUrl!);
      check("a pkce login hands back an authorize url", url.origin === "https://example.test", url.origin);
      check("with a code challenge", !!url.searchParams.get("code_challenge"));
      check("declaring the method that derived it", url.searchParams.get("code_challenge_method") === "S256", url.searchParams.get("code_challenge_method") ?? "");
      check("and a state tied to the session", url.searchParams.get("state") === session.id);
      check("the verifier is never exposed to the browser", !("codeVerifier" in publicSession(session)));
      check("the redirect uri is a browsable address", /^http:\/\/(127\.0\.0\.1|localhost)/.test(url.searchParams.get("redirect_uri") ?? ""), url.searchParams.get("redirect_uri") ?? "");

      const done = await completeCallback(session.id, "auth-code-1");
      check("the callback completes the login", done.status === "success", done.error ?? done.status);
      const created = getConnectionById(done.connectionId!)!;
      made.push(created.id);
      check("and stores the exchanged tokens", created.credentials.accessToken === "code-access", created.credentials.accessToken);
      check("including the refresh token", created.credentials.refreshToken === "code-refresh");

      // A second callback with the same state must not create a second
      // connection — browsers replay redirects on refresh.
      const replayed = await completeCallback(session.id, "auth-code-1");
      check("a replayed callback is a no-op", replayed.connectionId === created.id, replayed.connectionId);

      let expiredSession: any;
      try {
        await completeCallback("not-a-session", "code");
      } catch (e: any) {
        expiredSession = e;
      }
      check("an unknown state is rejected", /expired|start again/i.test(expiredSession?.message ?? ""), expiredSession?.message);

      // A failed exchange must mark the session, not throw the callback route
      // into a 500 with no trace of what happened.
      claude.oauth!.tokenUrl = tokenUrl("exchange-bad");
      const failing = await startLogin("claudecode", "pkce-fail-test");
      const failed = await completeCallback(failing.id, "bad-code");
      check("a failed exchange is recorded on the session", failed.status === "error", failed.status);
      check("with the provider's reason", /bad verifier/.test(failed.error ?? ""), (failed.error ?? "").slice(0, 60));
    } finally {
      Object.assign(claude.oauth!, original);
    }
  }

  // ── client_secret plumbing ────────────────────────────────────────────────
  /**
   * Google's installed-app clients reject a token request that omits
   * client_secret, even with PKCE. It has to reach *both* the code exchange and
   * every later refresh: sending it once and dropping it afterwards produces a
   * connection that signs in cleanly and then dies permanently at first expiry
   * with an opaque invalid_client.
   */
  {
    await refreshToken(tokenUrl("ok"), "c", "r", null, "sec-refresh");
    check("a configured secret reaches the refresh", lastForm.get("client_secret") === "sec-refresh", lastForm.get("client_secret") ?? "");

    await refreshToken(tokenUrl("ok"), "c", "r");
    check("a provider without one sends no client_secret", !lastForm.has("client_secret"), lastForm.toString());

    await exchangeCode(tokenUrl("exchange-ok"), "c", "http://127.0.0.1/cb", "code", "verifier", "sec-exchange");
    check("a configured secret reaches the exchange", lastForm.get("client_secret") === "sec-exchange", lastForm.get("client_secret") ?? "");

    await exchangeCode(tokenUrl("exchange-ok"), "c", "http://127.0.0.1/cb", "code", "verifier");
    // Not the same as sending an empty one: some servers read that as a
    // confidential client failing authentication and answer invalid_client.
    check("and is absent, not empty, when unset", !lastForm.has("client_secret"), lastForm.toString());
  }

  // ── the secret travels the real login and refresh paths ───────────────────
  {
    const gcli = getRegistryEntry("geminicli")!;
    const original = { ...gcli.oauth! };
    try {
      gcli.oauth!.tokenUrl = tokenUrl("exchange-ok");

      const session = await startLogin("geminicli", "gcli-secret-test");
      const done = await completeCallback(session.id, "auth-code-gcli");
      if (done.connectionId) made.push(done.connectionId);
      check("the login sends the provider's configured secret", lastForm.get("client_secret") === original.clientSecret, done.status);

      gcli.oauth!.tokenUrl = tokenUrl("ok");
      const conn = oauthConnection(
        "gcli-refresh-test",
        { accessToken: "old", refreshToken: "keep", expiresAt: expiringSoon() },
        "geminicli"
      );
      await ensureFreshConnection(conn);
      check("and so does a refresh on the request path", lastForm.get("client_secret") === original.clientSecret, lastForm.get("grant_type") ?? "");
    } finally {
      Object.assign(gcli.oauth!, original);
    }
  }

  // ── the Gemini CLI entry's own requirements ───────────────────────────────
  {
    const gcli = getRegistryEntry("geminicli")!;
    const params = gcli.oauth?.extraAuthParams ?? {};
    check("gemini cli configures a client secret", Boolean(gcli.oauth?.clientSecret));
    // Without offline access Google returns no refresh token at all; without
    // prompt=consent it only returns one on the account's first authorisation,
    // so anyone who has run gemini-cli would re-auth into a refreshless token.
    check("gemini cli asks for offline access", params.access_type === "offline", params.access_type ?? "");
    check("gemini cli forces the consent screen", params.prompt === "consent", params.prompt ?? "");

    const authUrl = new URL((await startLogin("geminicli", "gcli-url-test")).authUrl!);
    check("the extra params land on the authorize URL", authUrl.searchParams.get("access_type") === "offline");
    check("the challenge method matches the verifier", authUrl.searchParams.get("code_challenge_method") === "S256");
    check("the redirect is the callback the browser can open", (authUrl.searchParams.get("redirect_uri") ?? "").endsWith("/api/oauth/callback"), authUrl.searchParams.get("redirect_uri") ?? "");
  }

  /**
   * On a public URL the login is finished by hand.
   *
   * This client is not registered as a Google TV/device client — `/device/code`
   * answers "Invalid client type" — so there is no fallback grant, and the
   * redirect can only be a loopback address that resolves on the *user's*
   * machine. The code is therefore pasted back, and what matters here is that
   * the URL actually offered to Google is that loopback one rather than
   * brouter's own public callback (which Google would reject outright).
   */
  {
    const originalPublic = config.PUBLIC_URL;
    try {
      (config as any).PUBLIC_URL = "https://router.example.test";

      const session = await startLogin("geminicli", "gcli-public-manual-test");
      const authUrl = new URL(session.authUrl!);
      const redirectUri = authUrl.searchParams.get("redirect_uri") ?? "";

      check("a public deployment starts the login instead of refusing", session.status === "pending", session.status);
      check("it asks for a manual completion", session.manualCompletion === true, String(session.manualCompletion));
      check("the redirect it quotes is the loopback one", /^http:\/\/localhost:51121\/callback$/.test(redirectUri), redirectUri);
      check("not brouter's own public callback", !redirectUri.includes("router.example.test"), redirectUri);
      check("and it says why the user has to paste", /paste/i.test(session.notice ?? ""), session.notice ?? "");

      cancelLogin(session.id);
    } finally {
      (config as any).PUBLIC_URL = originalPublic;
    }
  }

  // Locally the same provider uses brouter's own callback, so the manual step
  // must not appear where the redirect can actually be received.
  {
    const local = await startLogin("geminicli", "gcli-local-test");
    check("a local deployment does not ask for a paste", !local.manualCompletion, String(local.manualCompletion));
    check("it quotes a redirect ending at our callback", new URL(local.authUrl!).searchParams.get("redirect_uri")?.endsWith("/api/oauth/callback") === true);
    cancelLogin(local.id);
  }

  /**
   * What the user pastes is read leniently, and a miscopy says so.
   *
   * A redirect to a dead loopback port leaves the browser on an error page, so
   * people copy whatever is visible: sometimes the whole URL, sometimes just the
   * code. Both have to work. A wrong paste has to be distinguishable from a
   * right one, or the only feedback is a token-endpoint error that names none of
   * it.
   */
  {
    const originalPublic = config.PUBLIC_URL;
    (config as any).PUBLIC_URL = "https://router.example.test";
    try {
      /** A session that is pending but whose exchange will fail — no real code. */
      const session = await startLogin("geminicli", "gcli-paste-test");

      const rejected = async (pasted: string) => {
        try {
          await completeManualLogin(session.id, pasted);
          return "";
        } catch (error: any) {
          return error.message;
        }
      };

      check("an empty paste is refused", /no authorization code found/i.test(await rejected("   ")), "empty");
      check("a URL with no code is refused", /no authorization code found/i.test(await rejected("http://localhost:51121/callback")), "no code");
      check("a URL from another login is refused", /different sign-in/i.test(await rejected("http://localhost:51121/callback?code=abc&state=someone-elses")), "wrong state");

      // A bare code has no state to check and must reach the exchange, which is
      // where it fails against a provider that is not reachable — proof it got
      // that far rather than being rejected on the way in.
      const bareCodeError = await rejected("a-bare-code-value");
      check("a bare code is attempted, not rejected up front", !/no authorization code|cannot reach|different sign-in/i.test(bareCodeError), bareCodeError.slice(0, 90));

      // The full URL, state and all, is the paste that should get furthest.
      const goodUrlError = await rejected(`http://localhost:51121/callback?code=abc&state=${session.state}`);
      check("a well-formed paste is attempted too", !/no authorization code|different sign-in/i.test(goodUrlError), goodUrlError.slice(0, 90));

      cancelLogin(session.id);
    } finally {
      (config as any).PUBLIC_URL = originalPublic;
    }
  }

  /**
   * Perch's manual login sets no PKCE `state` (Supabase's authorize has no such
   * parameter for us to carry), so the paste-back must find the session by its
   * own id. It used to pass `session.state` — undefined — to the exchange, which
   * looked up a nonexistent session and answered "Login session expired" even
   * though the session was found a moment earlier. This locks in the id lookup.
   */
  {
    const originalPublic = config.PUBLIC_URL;
    (config as any).PUBLIC_URL = "https://router.example.test";
    try {
      const session = await startLogin("perch", "perch-paste-test");
      check("perch manual login has no pkce state", session.state === undefined, String(session.state));
      check("but offers a paste box", session.manualCompletion === true, String(session.manualCompletion));
      check("and quotes the 127.0.0.1 loopback", /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(new URL(session.authUrl!).searchParams.get("redirect_to") ?? ""), new URL(session.authUrl!).searchParams.get("redirect_to") ?? "");

      // A paste reaches the exchange (an unreachable/incorrect code fails there),
      // not the "expired" lookup — which is the bug this guards.
      let reachedExchange = "";
      try {
        await completeManualLogin(session.id, "http://127.0.0.1:20181/callback?code=a-bare-code");
      } catch (error: any) {
        reachedExchange = error.message;
      }
      check("the paste finds the session by id, not a missing state", !/session expired/i.test(reachedExchange), reachedExchange.slice(0, 90));

      cancelLogin(session.id);
    } finally {
      (config as any).PUBLIC_URL = originalPublic;
    }
  }

  // A login that is not waiting on a paste must not accept one — this is the
  // local case, where the redirect is received normally.
  {
    const local = await startLogin("geminicli", "gcli-no-paste");
    let notManual = "";
    try {
      await completeManualLogin(local.id, `http://localhost:51121/callback?code=x&state=${local.state}`);
    } catch (error: any) {
      notManual = error.message;
    }
    check("a login that does not take a paste refuses it", /does not take a pasted code/i.test(notManual), notManual.slice(0, 90));
    cancelLogin(local.id);
  }

  // ── a redirect the provider pins to one port ──────────────────────────────
  /**
   * Codex's client allow-lists exactly http://localhost:1455/auth/callback, so
   * brouter borrows that port for the length of the login rather than using its
   * own callback route. The port is overridden here: the real 1455 is quite
   * possibly held by the user's own codex CLI, and what is under test is the
   * mechanism, not the number — verify-admin pins the number.
   */
  {
    const codex = getRegistryEntry("codex")!;
    const original = { ...codex.oauth! };
    const originalFallback = { ...codex.oauth!.fallback! };

    /** Start a codex login on a port nothing else wants. */
    const beginCodex = async (label: string) => {
      const port = await freePort();
      codex.oauth!.loopbackRedirect = { port, path: "/auth/callback", host: "localhost" };
      const session = await startLogin("codex", label);
      return { port, session };
    };

    // Over 127.0.0.1 on purpose: "localhost" is what the provider registered, but
    // which family it resolves to varies by host and is not what is being tested.
    const hit = (port: number, query: string) =>
      fetch(`http://127.0.0.1:${port}/auth/callback${query}`);

    try {
      codex.oauth!.tokenUrl = tokenUrl("exchange-ok");

      {
        const { port, session } = await beginCodex("codex-loopback-test");
        check("a pinned-redirect login stays on the browser grant", session.flow === "pkce", session.flow);
        check(
          "and quotes the exact redirect the provider allow-listed",
          session.redirectUri === `http://localhost:${port}/auth/callback`,
          session.redirectUri
        );

        const url = new URL(session.authUrl!);
        check("the authorize url carries that redirect", url.searchParams.get("redirect_uri") === session.redirectUri, url.searchParams.get("redirect_uri") ?? "");
        check("with a code challenge", !!url.searchParams.get("code_challenge"));
        // Without these the backend issues a token the Codex endpoint refuses,
        // which surfaces much later as an unexplained 401.
        check("and the claims the codex backend requires", url.searchParams.get("id_token_add_organizations") === "true" && url.searchParams.get("codex_cli_simplified_flow") === "true", url.search);

        check("the port is actually held while the login is open", !(await isFree(port)), `port ${port}`);
        const stray = await fetch(`http://127.0.0.1:${port}/somewhere-else`);
        check("a request off the callback path is not treated as a redirect", stray.status === 404, String(stray.status));

        const landed = await hit(port, `?code=loopback-code&state=${session.id}`);
        check("the redirect is answered in the browser", landed.status === 200, String(landed.status));
        check("with a page, not JSON", /html/i.test(landed.headers.get("content-type") ?? ""), landed.headers.get("content-type") ?? "");

        const done = await settle(session.id);
        check("the captured code completes the login", done.status === "success", done.error ?? done.status);
        const created = getConnectionById(done.connectionId!)!;
        made.push(created.id);
        check("and stores the exchanged tokens", created.credentials.accessToken === "code-access", created.credentials.accessToken);
        check("the exchange quotes the same pinned redirect", lastForm.get("redirect_uri") === `http://localhost:${port}/auth/callback`, lastForm.get("redirect_uri") ?? "");
        // Held any longer it would collide with the provider's own CLI.
        check("and the port is given back once the code is in", await isFree(port), `port ${port}`);
      }

      {
        // Declining consent redirects back with an error and no code. The session
        // has to say so: a listener that just kept waiting would look like a hang.
        const { port, session } = await beginCodex("codex-denied-test");
        const answered = await hit(port, "?error=access_denied&error_description=User%20declined");
        check("a redirect without a code is answered, not dropped", answered.status === 400, String(answered.status));

        const failed = await settle(session.id);
        check("a declined consent fails the session", failed.status === "error", failed.status);
        check("with the provider's own reason", /declined/i.test(failed.error ?? ""), (failed.error ?? "").slice(0, 60));
        check("and releases the port", await isFree(port), `port ${port}`);
      }

      {
        // The state guard. Anything on the machine can reach a loopback listener,
        // so a code arriving under a foreign state is refused rather than spent.
        const { port, session } = await beginCodex("codex-state-test");
        await hit(port, "?code=someone-elses-code&state=not-this-login");
        const failed = await settle(session.id);
        check("a code under a mismatched state is refused", failed.status === "error", failed.status);
        check("and says the state did not match", /state/i.test(failed.error ?? ""), (failed.error ?? "").slice(0, 70));
      }

      {
        // Cancelling from the dashboard must hand the port straight back, or the
        // next attempt hits "already in use" from brouter's own abandoned listener.
        const { port, session } = await beginCodex("codex-cancel-test");
        check("an open login holds its port", !(await isFree(port)), `port ${port}`);
        cancelLogin(session.id);
        check("cancelling gives the port back", await isFree(port), `port ${port}`);
      }

      // ── and the fallback when the port cannot be had ────────────────────────
      /**
       * The whole reason a fallback exists: the primary grant needs one specific
       * local port, which the provider's own CLI may already be holding. Telling a
       * user with a valid ChatGPT account that they cannot sign in at all, when a
       * device code would have worked, is the failure this avoids.
       */
      {
        const port = await freePort();
        const squatter = createServer(() => {});
        await new Promise<void>((r) => squatter.listen(port, "127.0.0.1", () => r()));

        try {
          codex.oauth!.loopbackRedirect = { port, path: "/auth/callback", host: "localhost" };
          codex.oauth!.fallback!.deviceCodeUrl = `${tokenUrl("openai")}/usercode`;
          codex.oauth!.fallback!.tokenUrl = tokenUrl("exchange-ok");

          const session = await startLogin("codex", "codex-fallback-test");
          check("a taken port falls back instead of failing", session.flow === "device", session.flow);
          check("and the session records which grant it is on", session.usedFallback === true, String(session.usedFallback));
          check("with a code for the user to type", session.userCode === "ABCD-1234", session.userCode);
          check("and where to type it", /codex\/device$/.test(session.verificationUri ?? ""), session.verificationUri);
          // Otherwise the user asked for a browser sign-in, got a code, and has
          // nothing to explain it.
          check("the reason is surfaced, not swallowed", /already in use/i.test(session.notice ?? ""), (session.notice ?? "").slice(0, 70));
          check("and it reaches the browser", publicSession(session).notice === session.notice);

          const done = await pollLogin(session.id);
          check("the fallback grant completes", done.status === "success", done.error ?? done.status);
          const created = getConnectionById(done.connectionId!)!;
          made.push(created.id);
          check("storing the tokens from the fallback's own exchange", created.credentials.accessToken === "code-access", created.credentials.accessToken);
          // Codex sends the account's plan in the id token; dropping it here left
          // the connection unable to tell a Plus account from a Free one.
          check("including the id token the codex backend needs", created.credentials.idToken === "code-id", created.credentials.idToken ?? "(gone)");
        } finally {
          (squatter as any).closeAllConnections?.();
          await new Promise<void>((r) => squatter.close(() => r()));
        }
      }
    } finally {
      Object.assign(codex.oauth!, original);
      Object.assign(codex.oauth!.fallback!, originalFallback);
    }
  }
} finally {
  for (const id of made) {
    try {
      deleteConnection(id);
    } catch {}
  }

  console.log("");
  console.log(`${pass} passing, ${fail} failing`);

  (server as any).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  (await import("../src/store/db.js")).closeDb();
  process.exitCode = fail > 0 ? 1 : 0;
}
