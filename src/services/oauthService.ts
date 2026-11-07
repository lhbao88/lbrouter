import { randomBytes } from "node:crypto";
import type { OAuthSession, ProviderOAuthConfig, ProxyConfig } from "../types.js";
import { getRegistryEntry } from "../providers/index.js";
import { generatePKCE, buildAuthUrl, exchangeCode } from "../oauth/pkce.js";
import { requestDeviceCode, pollDeviceToken } from "../oauth/deviceCode.js";
import { requestOpenAIDeviceCode, pollOpenAIDeviceToken } from "../oauth/openaiDevice.js";
import { requestAuthState, pollAuthToken, fetchLoginIdentity } from "../oauth/externalLink.js";
import { captureLoopbackCode, type LoopbackCapture } from "../oauth/loopback.js";
import { createConnection, getConnectionById, getAllProxies, updateConnection } from "../store/repos.js";
import { resolveProxyConfig } from "../net/resolveProxy.js";
import { config, publicBaseUrl } from "../config.js";

/** In-flight logins. Deliberately in memory: they expire in minutes. */
const sessions = new Map<string, OAuthSession>();
const SESSION_TTL_MS = 15 * 60 * 1000;

/**
 * Loopback listeners belonging to in-flight logins, so a cancelled or expired
 * session gives the port back instead of holding it until the process exits.
 */
const loopbacks = new Map<string, LoopbackCapture>();

/**
 * Command Code logins hold a live listener rather than a captured redirect, so
 * they are tracked beside the loopbacks: the listener belongs to the session and
 * has to be closed when the login ends, however it ends.
 */
const commandCodeLogins = new Map<
  string,
  {
    login: { result: Promise<{ apiKey: string; userId?: string; userName?: string }>; close: () => void };
    readAccount: (apiKey: string, proxyConfig: ProxyConfig | null) => Promise<{ email?: string; plan?: string }>;
  }
>();

/**
 * Perch logins hold their own loopback listener (Supabase redirects back to it)
 * and the closed-over verifier that finishes the exchange, so they are tracked
 * beside the others and released the same way when the login ends.
 */
const perchLogins = new Map<
  string,
  { login: { result: Promise<{ code: string; state: string }> | null; close: () => void }; exchange: (code: string, proxy: ProxyConfig | null) => Promise<import("../oauth/perch.js").PerchTokens> }
>();

function pruneSessions(): void {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      sessions.delete(id);
      releaseLogin(id);
    }
  }
}

function closeLoopback(id: string): void {
  const capture = loopbacks.get(id);
  if (!capture) return;
  loopbacks.delete(id);
  capture.close();
}

/** Release whatever a login is holding, whichever kind it was. */
function releaseLogin(id: string): void {
  closeLoopback(id);
  const perch = perchLogins.get(id);
  if (perch) {
    perchLogins.delete(id);
    perch.login.close();
  }
  const cc = commandCodeLogins.get(id);
  if (cc) {
    commandCodeLogins.delete(id);
    cc.login.close();
  }
}

/** True when this process is explicitly advertised through a non-loopback URL. */
function isPublicDeployment(): boolean {
  const configured = config.PUBLIC_URL.trim();
  if (!configured) return false;
  try {
    const host = new URL(configured).hostname.toLowerCase();
    return host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]";
  } catch {
    // `publicBaseUrl` will still produce a usable diagnostic elsewhere; do not
    // silently choose a different OAuth grant for a malformed config value.
    return false;
  }
}

export function getSession(id: string): OAuthSession | null {
  pruneSessions();
  return sessions.get(id) ?? null;
}

/** Give up an in-flight login and release anything it is holding. */
export function cancelLogin(id: string): void {
  // The listener is the resource here: a Command Code login holds a port for the
  // whole sign-in, and abandoning the dialog must give it back rather than wait
  // out the session's expiry.
  releaseLogin(id);
  sessions.delete(id);
}

export function redirectUriFor(): string {
  // A provider will only accept a redirect the browser can actually open, which
  // is why this is the public origin and not the bind address. See publicBaseUrl.
  return `${publicBaseUrl()}/api/oauth/callback`;
}

/**
 * The OAuth config a session is actually running on.
 *
 * A provider may declare a `fallback` grant for the case where its primary one
 * cannot be started in this environment, and everything after `startLogin` — the
 * poll, the code exchange — has to speak to the same one that was begun.
 */
function configFor(session: OAuthSession): ProviderOAuthConfig | null {
  const oauth = getRegistryEntry(session.provider)?.oauth;
  if (!oauth) return null;
  return session.usedFallback ? oauth.fallback ?? null : oauth;
}

/**
 * The proxy a *new* login should egress through.
 *
 * There is no connection yet when a fresh sign-in starts, so the operator
 * supplies the proxies inline. Building a throwaway `Connection` lets the same
 * selection and strictness rules that govern the account's later traffic decide
 * the login's hop too — so the sign-in and the requests it authorises arrive
 * from one IP. A single proxy is picked (first active); rotation is forced off
 * for account logins, exactly as it is at request time.
 */
export function loginProxyConfig(proxyIds: string[]): ProxyConfig | null {
  if (!proxyIds.length) return null;
  const known = new Set(getAllProxies().map((p) => p.id));
  const ids = proxyIds.filter((id) => known.has(id));
  if (!ids.length) return null;
  return resolveProxyConfig({
    proxyIds: ids,
    proxyStrategy: "none",
    proxyPinned: true,
    authType: "oauth",
    id: "login",
  } as Parameters<typeof resolveProxyConfig>[0]);
}

/**
 * Begin a login. Returns the session the dashboard should poll, plus whatever
 * the user has to act on (a URL to open, or a code to type).
 *
 * `proxyConfig` is the hop the whole login should take. A fresh sign-in passes
 * the proxies the operator chose for it; a re-auth passes the ones already
 * assigned to the connection. It is stored on the session so every later step
 * of the flow — the token poll, the code exchange — uses the same egress rather
 * than falling back to this host's own address.
 */
export async function startLogin(
  provider: string,
  label?: string,
  proxyConfig: ProxyConfig | null = null,
  proxyIds: string[] = []
): Promise<OAuthSession> {
  pruneSessions();

  const entry = getRegistryEntry(provider);
  if (!entry) throw new Error(`Unknown provider: ${provider}`);
  if (!entry.oauth) {
    throw new Error(`${entry.display.name} does not support OAuth login — use an API key`);
  }

  const id = randomBytes(16).toString("hex");
  const session: OAuthSession = {
    id,
    provider: entry.id,
    flow: entry.oauth.flow,
    label: label || `${entry.display.name} (OAuth)`,
    createdAt: Date.now(),
    status: "pending",
    proxyConfig,
    proxyIds,
  };

  if (isPublicDeployment() && entry.oauth.publicDeployment === "unsupported") {
    throw new Error(
      `${entry.display.name} account sign-in requires a localhost browser redirect and cannot run on a public server. Use an API key for this provider instead.`
    );
  }

  /**
   * A client pinned to localhost with no device grant is finished by hand.
   *
   * The consent page opens on the user's own machine, so Google's redirect goes
   * to *their* loopback and never reaches this server. Nothing can catch it —
   * but the URL it lands on carries the code, and the user can copy that back.
   * PKCE is what makes this safe to accept: the `code_verifier` never leaves
   * here, so a code that leaks into a browser history is still useless to
   * anyone else.
   */
  session.manualCompletion =
    isPublicDeployment() && entry.oauth.publicDeployment === "manual";

  try {
    /**
     * Installed-app OAuth clients used by Gemini CLI and Codex only allow a
     * localhost redirect. On a VPS, a redirect to the server's localhost points
     * at the visitor's machine, while a public domain is rejected by the OAuth
     * client registration. Both providers include a device-code fallback that
     * works from any browser, so select it before opening a doomed consent page.
     */
    if (
      isPublicDeployment() &&
      entry.oauth.publicDeployment === "device" &&
      entry.oauth.fallback?.flow === "device"
    ) {
      session.usedFallback = true;
      session.flow = "device";
      session.notice = "Using device-code sign-in because this router is running on a public URL.";
      await beginGrant(session, entry.oauth.fallback);
    } else {
      await beginGrant(session, entry.oauth);
    }
  } catch (error: any) {
    /**
     * The primary grant could not even be started — a loopback port already in
     * use, a device endpoint that is unavailable. That is exactly what a fallback
     * grant is for, and it is worth trying before telling the user a provider they
     * have an account with cannot be signed in to at all.
     */
    if (!entry.oauth.fallback) throw error;

    console.warn(
      `[startLogin] ${entry.display.name}: primary grant unavailable (${error.message}); using the fallback`
    );
    closeLoopback(id);
    session.usedFallback = true;
    session.flow = entry.oauth.fallback.flow;
    session.notice = error.message;
    await beginGrant(session, entry.oauth.fallback);
  }

  sessions.set(id, session);
  return session;
}

/** Start one specific grant, filling in whatever the dashboard has to show. */
async function beginGrant(
  session: OAuthSession,
  oauth: ProviderOAuthConfig
): Promise<void> {
  /**
   * External-link: the provider mints the consent URL and the state, so there is
   * nothing for brouter to build and — crucially — no redirect to receive. The
   * poll is the only thing that finishes the login, which is why this flow works
   * the same whether brouter runs on localhost or behind a public domain: the
   * browser never has to come back to it.
   */
  if (oauth.flow === "external-link") {
    if (!oauth.stateUrl) throw new Error("Provider is missing stateUrl");

    /**
     * `loginSessionId` is minted fresh per attempt, exactly as the provider's own
     * client does: it is what distinguishes this sign-in from an earlier tab the
     * user left open, so the page and the token poll agree on which attempt is
     * being finished.
     */
    const consentParams = oauth.consentParams
      ? Object.fromEntries(
          Object.entries(oauth.consentParams).map(([k, v]) =>
            v === "{session}" ? [k, randomBytes(16).toString("hex")] : [k, v]
          )
        )
      : undefined;

    const { state, authUrl } = await requestAuthState(
      oauth.stateUrl,
      oauth.platform || "CLI",
      oauth.staticHeaders,
      consentParams,
      session.proxyConfig ?? null
    );
    session.authState = state;
    // `state` is the provider's, and it is what the poll is keyed on; the
    // dashboard's poll and cancel paths both read `session.state`, so keeping the
    // two in step here is what lets the existing poll machinery work unchanged.
    session.state = state;
    session.authUrl = authUrl;
    session.interval = 3;
    return;
  }

  /**
   * Command Code: no grant at all — the provider's own studio POSTs a key to a
   * loopback listener this router opens for the length of the login. The
   * listener's own module holds the flow; the session just carries the URL and
   * waits, so the dashboard's poll machinery works unchanged.
   */
  if (oauth.flow === "commandcode") {
    /**
     * Studio approves the key and POSTs it to a **loopback** address, which
     * resolves on the machine running the browser. On a public deployment that is
     * the user's own computer, not this server — nothing here would ever receive
     * the key, and the login could only hang until it timed out. The honest answer
     * is to say so and point at the key, which is the same credential.
     */
    if (isPublicDeployment()) {
      throw new Error(
        "Command Code's sign-in delivers its key to a loopback address on the machine running the browser, so it cannot complete on a server. Create a key at commandcode.ai/settings/keys and add it as an API key instead."
      );
    }

    const { beginCommandCodeLogin, readCommandCodeAccount } = await import("../oauth/commandcode.js");
    const login = await beginCommandCodeLogin();
    session.authUrl = login.authUrl;
    session.interval = 2;
    session.expiresAt = Date.now() + 10 * 60 * 1000;
    session.flowExtra = { kind: "commandcode" };
    commandCodeLogins.set(session.id, { login, readAccount: readCommandCodeAccount });
    return;
  }

  /**
   * ZCode: the provider mints a flow id and a consent URL, the user approves in a
   * browser, and the router polls the flow id — then exchanges the session token
   * the poll returns for the account's own key, or recognises it as the free
   * Start Plan. The exchange is provider-specific and lives in `src/zcode`, so
   * the session only carries the flow's opaque handles here.
   */
  if (oauth.flow === "zcode") {
    const { beginLogin } = await import("../zcode/account.js");
    const site = oauth.zcodeSite ?? "zai";
    const flow = await beginLogin(site, session.proxyConfig ?? null);
    session.authState = flow.flowId;
    session.authUrl = flow.authUrl;
    session.interval = Math.max(1, Math.round(flow.intervalMs / 1000));
    session.expiresAt = flow.expiresAt;
    session.flowExtra = { pollToken: flow.pollToken, device: flow.device, site };
    return;
  }

  /**
   * Perch: a browser PKCE grant brokered by the app's own Supabase project, with
   * a loopback redirect (the same one its CLI registers).
   *
   *  - **Local**: brouter listens on the loopback, the browser redirects straight
   *    back, and the poll exchanges the captured code.
   *  - **Public deployment**: nothing can listen on the *user's* loopback, so the
   *    redirect is quoted but never received — the user pastes the URL they land
   *    on back, and `completeManualLogin` finishes it (the `manual` path).
   */
  if (oauth.flow === "perch") {
    const { beginPerchLogin } = await import("../oauth/perch.js");
    const manual = isPublicDeployment();
    const redirectUri = manual
      ? `http://${oauth.manualRedirect?.host ?? "localhost"}:${oauth.manualRedirect?.port ?? 20181}${oauth.manualRedirect?.path ?? "/callback"}`
      : undefined;
    const login = await beginPerchLogin(session.proxyConfig ?? null, "google", redirectUri);
    session.authUrl = login.authUrl;
    session.redirectUri = login.redirectUri;
    session.codeVerifier = login.codeVerifier;
    session.expiresAt = Date.now() + 10 * 60 * 1000;
    session.flowExtra = { kind: "perch" };
    if (manual) {
      // The paste-back flow: no listener, and the dashboard shows an input.
      session.manualCompletion = true;
      session.notice =
        "Approve the sign-in in your browser, then paste the URL you land on back here — this server cannot receive the loopback redirect directly.";
      return;
    }
    session.interval = 2;
    perchLogins.set(session.id, { login, exchange: login.exchange });
    return;
  }

  if (oauth.flow === "device") {
    if (!oauth.deviceCodeUrl) throw new Error("Provider is missing deviceCodeUrl");

    if (oauth.deviceProtocol === "openai") {
      // ChatGPT's account device flow: JSON endpoints, and the id it returns is
      // what the poll speaks to — stored in deviceCode, the same slot the
      // standard flow uses for its polling handle.
      const device = await requestOpenAIDeviceCode(
        oauth.deviceCodeUrl,
        oauth.clientId,
        session.proxyConfig ?? null
      );
      session.deviceCode = device.deviceAuthId;
      session.userCode = device.userCode;
      session.verificationUri = device.verificationUri;
      session.interval = device.interval;
      session.expiresAt = Date.now() + device.expiresIn * 1000;
    } else {
      /**
       * PKCE over the device grant, which some providers require even though RFC
       * 8628 has no such thing: the challenge goes on the device-code request and
       * the verifier on every poll, tying the two halves of the grant together.
       * Declared by `codeChallengeMethod` on the entry, so a provider that wants
       * it says so and the rest keep the plain grant.
       */
      let pkce;
      if (oauth.codeChallengeMethod) {
        const generated = generatePKCE(oauth.codeChallengeMethod);
        session.codeVerifier = generated.codeVerifier;
        pkce = {
          codeChallenge: generated.codeChallenge,
          codeChallengeMethod: generated.codeChallengeMethod,
        };
      }

      const device = await requestDeviceCode(
        oauth.deviceCodeUrl,
        oauth.clientId,
        oauth.scopes,
        oauth.extraAuthParams,
        pkce,
        session.proxyConfig ?? null
      );
      session.deviceCode = device.deviceCode;
      session.userCode = device.userCode;
      session.verificationUri = device.verificationUriComplete || device.verificationUri;
      session.interval = device.interval;
      session.expiresAt = Date.now() + device.expiresIn * 1000;
    }
    return;
  }

  if (!oauth.authorizeUrl) throw new Error("Provider is missing authorizeUrl");

  const pkce = generatePKCE(oauth.codeChallengeMethod ?? "S256");
  session.codeVerifier = pkce.codeVerifier;
  session.state = session.id;

  /**
   * A provider that pins its redirect gets its own listener; everyone else is
   * redirected back to brouter's own callback route. Either way the session ends
   * up holding the redirect URI the exchange has to quote back, since a mismatch
   * there is rejected even after a successful approval.
   */
  if (oauth.loopbackRedirect) {
    const capture = await captureLoopbackCode({
      ...oauth.loopbackRedirect,
      timeoutMs: SESSION_TTL_MS,
    });
    loopbacks.set(session.id, capture);
    session.redirectUri = capture.redirectUri;
    // Nothing awaits this: the browser hits the listener while the dashboard is
    // polling, and finishSession moves the session to success or error.
    void capture.result.then(
      ({ code, state }) => finishLoopback(session.id, code, state),
      (error: Error) => failSession(session.id, error.message)
    );
  } else if (session.manualCompletion && oauth.manualRedirect) {
    /**
     * Quoted to the provider, never listened on.
     *
     * It has to be a loopback URI because the client is registered as an
     * installed app and Google allows it nothing else — but it resolves on the
     * *user's* machine, where nothing is waiting. That is the point rather than a
     * shortcoming: the resulting URL is what they paste back.
     */
    const { port, path, host } = oauth.manualRedirect;
    const normalisedPath = path.startsWith("/") ? path : `/${path}`;
    session.redirectUri = `http://${host ?? "localhost"}:${port}${normalisedPath}`;
    session.notice =
      "Approve the sign-in in your browser, then paste the URL you land on back here — this server cannot receive it directly.";
  } else {
    session.redirectUri = redirectUriFor();
  }

  session.authUrl = buildAuthUrl(
    oauth.authorizeUrl,
    oauth.clientId,
    session.redirectUri,
    oauth.scopes,
    pkce.codeChallenge,
    // The state carries the session id so the callback can find its session.
    session.id,
    oauth.extraAuthParams,
    // Must match how the challenge was derived, or the provider rejects the
    // exchange. Defaulting both ends separately only works while they agree.
    oauth.codeChallengeMethod ?? "S256"
  );
}

/** A loopback redirect arrived. Same exchange as the hosted callback route. */
async function finishLoopback(id: string, code: string, state: string): Promise<void> {
  const session = sessions.get(id);
  if (!session || session.status !== "pending") return;

  if (state && state !== session.state) {
    failSession(id, "The provider redirected back with a state that does not match this login");
    return;
  }

  try {
    await completeCallback(session.state!, code);
  } catch (error: any) {
    failSession(id, error.message);
  } finally {
    closeLoopback(id);
  }
}

function failSession(id: string, error: string): void {
  const session = sessions.get(id);
  if (!session || session.status !== "pending") return;
  session.status = "error";
  session.error = error;
  closeLoopback(id);
}

/**
 * Poll a device-code login. Safe to call repeatedly; once it succeeds the
 * session keeps returning the same connection id.
 */
export async function pollLogin(id: string): Promise<OAuthSession> {
  const session = getSession(id);
  if (!session) throw new Error("Login session expired — start again");
  if (session.status !== "pending") return session;
  /**
   * Only the two flow types that are *advanced* by polling get here. A PKCE login
   * is finished by its redirect arriving, so polling it is meaningless; both
   * device and external-link only move when the token endpoint is asked again.
   */
  if (
    session.flow !== "device" &&
    session.flow !== "external-link" &&
    session.flow !== "zcode" &&
    session.flow !== "commandcode" &&
    session.flow !== "perch"
  ) {
    return session;
  }

  if (session.expiresAt && Date.now() > session.expiresAt) {
    session.status = "error";
    session.error = "The device code expired — start the login again";
    return session;
  }

  const oauth = configFor(session);
  if (!oauth) {
    session.status = "error";
    session.error = "Provider no longer supports OAuth";
    return session;
  }

  /**
   * Perch: the loopback listener's promise settles when Supabase redirects the
   * browser back with the code, then that code is exchanged for the account's
   * token pair. A poll before the redirect arrives finds the session pending —
   * the same race-the-listener shape as Command Code, so a poll never blocks the
   * dashboard while the user is still approving in the browser.
   */
  if (session.flow === "perch") {
    // A public deployment finishes through the pasted URL (`completeManualLogin`),
    // not a listener, so there is nothing to poll — stay pending.
    if (session.manualCompletion) return session;

    const tracked = perchLogins.get(session.id);
    if (!tracked || !tracked.login.result) {
      session.status = "error";
      session.error = "Login session expired — start again";
      return session;
    }

    const settled: { captured: { code: string; state: string } | null; failure: Error | null } = {
      captured: null,
      failure: null,
    };
    await Promise.race([
      tracked.login.result!.then(
        (value) => {
          settled.captured = value;
        },
        (error: Error) => {
          settled.failure = error;
        }
      ),
      new Promise<void>((resolve) => setImmediate(resolve)),
    ]);

    if (settled.failure) {
      session.status = "error";
      session.error = settled.failure.message;
      releaseLogin(session.id);
      return session;
    }
    if (!settled.captured) return session; // still waiting for the browser

    try {
      const tokens = await tracked.exchange(settled.captured.code, session.proxyConfig ?? null);
      session.connectionId = persistConnection(
        session,
        {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
        },
        { accountEmail: tokens.email, perchUserId: tokens.userId }
      );
      session.status = "success";
    } catch (error: any) {
      session.status = "error";
      session.error = error?.message || "Could not complete the Perch sign-in";
    }
    releaseLogin(session.id);
    return session;
  }

  /**
   * Command Code: the "poll" is the loopback listener's own promise, which
   * settles when Studio posts the key. Nothing is asked of the provider here —
   * the browser's POST is what finishes the login — so a poll before that
   * arrives simply finds the session still pending.
   */
  if (session.flow === "commandcode") {
    const tracked = commandCodeLogins.get(session.id);
    if (!tracked) {
      session.status = "error";
      session.error = "Login session expired — start again";
      return session;
    }

    /**
     * The listener's promise is the login's outcome, and it settles exactly once.
     * It is raced against an already-resolved timer so a poll that arrives before
     * the browser does finds the session pending rather than blocking the
     * dashboard's request until the user gets round to approving.
     */
    let settled: { apiKey: string; userId?: string; userName?: string } | null = null;
    let failure: Error | null = null;
    await Promise.race([
      tracked.login.result.then(
        (value) => {
          settled = value;
        },
        (error: Error) => {
          failure = error;
        }
      ),
      new Promise<void>((resolve) => setImmediate(resolve)),
    ]);

    if (failure) {
      session.status = "error";
      session.error = (failure as Error).message;
      releaseLogin(session.id);
      return session;
    }
    if (!settled) return session; // still waiting for the browser

    const { apiKey, userName } = settled;
    const account = await tracked
      .readAccount(apiKey, session.proxyConfig ?? null)
      .catch(() => ({}));

    session.connectionId = persistConnection(
      session,
      { accessToken: apiKey },
      {
        commandCodePlan: (account as any).plan,
        commandCodeUser: userName,
        accountEmail: (account as any).email ?? userName,
      }
    );
    session.status = "success";
    releaseLogin(session.id);
    return session;
  }

  /**
   * ZCode's poll, then the exchange that turns the session token into something
   * a request can spend. Handled before the device poll it resembles: the handle
   * is a flow id, the token comes back in a provider-shaped body, and the work
   * does not stop at "token in hand" — a plan has to be resolved.
   */
  if (session.flow === "zcode") {
    const { pollLogin: pollZcode, resolveAccount } = await import("../zcode/account.js");
    const site = (session.flowExtra?.site as "zai" | "bigmodel") ?? "zai";

    let result: Awaited<ReturnType<typeof pollZcode>>;
    try {
      result = await pollZcode(session.flowExtra?.pollToken ?? "", session.flowExtra?.device ?? "", session.authState!, session.proxyConfig ?? null);
    } catch (error: any) {
      // A dropped poll is not a failed login; the flow's own expiry ends it.
      console.warn(`[pollLogin] ZCode poll failed, will retry: ${error.message}`);
      session.error = error.message;
      return session;
    }

    if (result.status === "pending") {
      session.error = undefined;
      return session;
    }
    if (result.status === "failed") {
      session.status = "error";
      session.error = "The sign-in was declined";
      return session;
    }

    /**
     * The exchange is where an account with no plan is refused, so its failure is
     * a session error with the message the user needs (which names the subscribe
     * page) rather than a silent success with an unusable connection.
     */
    let account: Awaited<ReturnType<typeof resolveAccount>>;
    try {
      account = await resolveAccount(site, result.token, result.jwt, session.flowExtra?.device ?? "", session.proxyConfig ?? null);
    } catch (error: any) {
      session.status = "error";
      session.error = error.message;
      return session;
    }

    session.connectionId = persistConnection(
      session,
      {
        // The Start Plan has no key: its session token is what authenticates, so
        // it is stored as the access token and the executor sends it as a bearer.
        accessToken: account.start ? account.jwt : account.key,
        ...(account.jwt ? { idToken: account.jwt } : {}),
      },
      {
        zcodeSite: account.site,
        zcodeStart: account.start,
        zcodeBase: account.base,
        zcodePlan: account.plan,
        zcodeDevice: account.device,
        ...(account.key ? { zcodeKey: account.key } : {}),
      }
    );
    session.status = "success";
    return session;
  }

  /**
   * External-link polls its own endpoint by the provider's state — it has no
   * device code and no interval negotiation, so it answers a much smaller union
   * than the device poll and is handled before it.
   */
  if (session.flow === "external-link") {
    if (!oauth.tokenPollUrl) {
      session.status = "error";
      session.error = "Provider is missing tokenPollUrl";
      return session;
    }

    let link: Awaited<ReturnType<typeof pollAuthToken>>;
    try {
      link = await pollAuthToken(
        oauth.tokenPollUrl,
        session.authState!,
        oauth.staticHeaders,
        session.proxyConfig ?? null
      );
    } catch (error: any) {
      // Same contract as the device poll: a hiccup keeps the session pending and
      // is retried on the next dashboard tick.
      console.warn(`[pollLogin] External-link poll failed, will retry: ${error.message}`);
      session.error = error.message;
      return session;
    }

    if (link.status === "pending") {
      session.error = undefined;
      return session;
    }
    if (link.status === "error") {
      session.status = "error";
      session.error = link.error;
      return session;
    }

    /**
     * The token says what the account may do, not who it is. The identity the
     * request headers need (uid, enterprise) is read from the account endpoint,
     * best-effort — a login that produced a working token but could not be
     * enriched still succeeds, just without the attribution headers.
     */
    let identity: { userId?: string; enterpriseId?: string; nickname?: string } | null = null;
    if (oauth.accountUrl) {
      identity = await fetchLoginIdentity(
        oauth.accountUrl,
        session.authState!,
        link.accessToken,
        oauth.staticHeaders,
        session.proxyConfig ?? null
      );
    }

    session.connectionId = persistConnection(
      session,
      {
        accessToken: link.accessToken,
        refreshToken: link.refreshToken,
        expiresAt: link.expiresAt,
        idToken: link.idToken,
      },
      identity
        ? {
            userId: identity.userId,
            enterpriseId: identity.enterpriseId,
            accountEmail: identity.nickname,
          }
        : undefined
    );
    session.status = "success";
    return session;
  }

  let result: Awaited<ReturnType<typeof pollDeviceToken>>;
  try {
    if (oauth.deviceProtocol === "openai") {
      // The OpenAI poll needs the user code as well as the device id, and it
      // never reports slow_down — a non-200 is just "not approved yet".
      result = await pollOpenAIDeviceToken(
        oauth.deviceCodeUrl!,
        oauth.tokenUrl,
        oauth.clientId,
        session.deviceCode!,
        session.userCode!,
        session.proxyConfig ?? null
      );
    } else {
      result = await pollDeviceToken(
        oauth.tokenUrl,
        oauth.clientId,
        session.deviceCode!,
        // Present only when the entry declared PKCE; a plain grant sends none.
        oauth.codeChallengeMethod ? session.codeVerifier : undefined,
        session.proxyConfig ?? null
      );
    }
  } catch (error: any) {
    /**
     * A dropped poll is not a failed login. The dashboard polls every few
     * seconds while the user is off approving in a browser, so one unreachable
     * request must leave the session pending and simply be tried again; the
     * device code has its own expiry to end it if approval never comes.
     */
    console.warn(`[pollLogin] Poll failed, will retry: ${error.message}`);
    session.error = error.message;
    return session;
  }

  if (result.status === "pending" || result.status === "slow_down") {
    if (result.status === "slow_down") session.interval = result.retryAfter;
    // Clear any note left by an earlier failed poll now that one got through.
    session.error = undefined;
    return session;
  }

  if (result.status === "error") {
    session.status = "error";
    session.error = result.error;
    return session;
  }

  /**
   * A provider whose grant returns the issuer's token rather than the product's:
   * the trade is made here, so the connection stores what a request can actually
   * spend. A failure is the login's, not a later request's — an unexchanged token
   * would authenticate nowhere.
   */
  let tokens: StoredTokens = {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    expiresAt: result.expiresAt,
    idToken: result.idToken,
  };
  let identity: Record<string, unknown> | undefined;

  if (oauth.postExchange) {
    try {
      const traded = await runPostExchange(oauth.postExchange, tokens, session.proxyConfig ?? null);
      tokens = traded.tokens;
      identity = traded.identity;
    } catch (error: any) {
      session.status = "error";
      session.error = error.message;
      return session;
    }
  }

  session.connectionId = persistConnection(session, tokens, identity);
  session.status = "success";
  return session;
}

/** What a finished grant hands over, before it is stored on a connection. */
interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  idToken?: string;
}

/**
 * The provider's own second step, keyed by `oauth.postExchange`.
 *
 * Kept as a named dispatch rather than an inline branch so a second provider
 * needing one adds its case here rather than another `if` in the poll.
 */
async function runPostExchange(
  kind: NonNullable<ProviderOAuthConfig["postExchange"]>,
  tokens: StoredTokens,
  proxyConfig: ProxyConfig | null = null
): Promise<{
  tokens: StoredTokens;
  identity?: Record<string, unknown>;
}> {
  if (kind === "cline") {
    const { registerClineAccount } = await import("../oauth/cline.js");
    const account = await registerClineAccount(
      tokens.accessToken,
      tokens.refreshToken,
      proxyConfig
    );
    return {
      tokens: {
        accessToken: `workos:${account.accessToken}`,
        refreshToken: account.refreshToken,
        expiresAt: account.expiresAt,
      },
      identity: {
        clineUserId: account.userId,
        accountEmail: account.email,
      },
    };
  }

  if (kind === "factory") {
    /**
     * Factory's WorkOS token may name no organisation, and every request it
     * serves has to name one — without it a model call is answered "User not
     * affiliated with an organization". Joining the first organisation is a
     * refresh, so the token may come back rotated and is stored as it is.
     */
    const { resolveFactoryAccount } = await import("../oauth/factory.js");
    const account = await resolveFactoryAccount(
      tokens.accessToken,
      tokens.refreshToken,
      proxyConfig
    );
    return {
      tokens: {
        ...tokens,
        ...(account.accessToken ? { accessToken: account.accessToken } : {}),
        ...(account.refreshToken ? { refreshToken: account.refreshToken } : {}),
      },
      identity: {
        factoryOrgId: account.organizationId,
        factoryRegion: account.region,
        ...(account.email ? { accountEmail: account.email } : {}),
      },
    };
  }

  return { tokens };
}

/**
 * Finish a PKCE login from the browser redirect.
 */
export async function completeCallback(
  state: string,
  code: string
): Promise<OAuthSession> {
  const session = getSession(state);
  if (!session) throw new Error("Login session expired — start again");
  if (session.status === "success") return session;

  const oauth = configFor(session);
  if (!oauth) throw new Error("Provider no longer supports OAuth");

  try {
    if (session.flow === "perch") {
      // Supabase's token endpoint is JSON-only (`auth_code`/`code_verifier`); the
      // form-encoded `exchangeCode` above is rejected with `400 bad_json`.
      const { finishPerchLogin } = await import("../oauth/perch.js");
      const tokens = await finishPerchLogin(code, session.codeVerifier!, session.proxyConfig ?? null);
      session.connectionId = persistConnection(
        session,
        {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
        },
        { accountEmail: tokens.email, perchUserId: tokens.userId }
      );
      session.status = "success";
      return session;
    }

    const tokens = await exchangeCode(
      oauth.tokenUrl,
      oauth.clientId,
      session.redirectUri!,
      code,
      session.codeVerifier!,
      oauth.clientSecret,
      session.proxyConfig ?? null
    );

    session.connectionId = persistConnection(session, tokens);
    session.status = "success";
  } catch (error: any) {
    session.status = "error";
    session.error = error.message;
  }

  return session;
}

/**
 * Finish a PKCE login from a URL the user copied out of their browser.
 *
 * Used when brouter runs behind a public domain and the provider's client only
 * accepts a loopback redirect, so the code lands on the user's own machine. They
 * paste either the whole redirect URL or just the code; both are accepted,
 * because a redirect to a dead loopback port shows a browser error page and
 * some people copy only the visible part.
 *
 * The state is checked whenever the paste carries one — it is what ties the code
 * to this session, and a mismatched state is the signature of a response meant
 * for a different login. A bare code has no state to check, which is safe here
 * because the code is only exchangeable with the `code_verifier` held by the
 * session it belongs to.
 */
export async function completeManualLogin(
  id: string,
  pasted: string
): Promise<OAuthSession> {
  const session = getSession(id);
  if (!session) throw new Error("Login session expired — start again");
  if (session.status === "error") throw new Error(session.error || "This login already failed");
  if (!session.manualCompletion) {
    throw new Error("This login does not take a pasted code");
  }
  if (session.status === "success") return session;

  const { code, state, error } = parseRedirectInput(pasted, session.redirectUri);

  if (error) {
    session.status = "error";
    session.error = error;
    return session;
  }
  if (!code) {
    throw new Error(
      "No authorization code found in that. Paste the full URL from the address bar of the page you were redirected to."
    );
  }
  if (state && state !== (session.state ?? session.id)) {
    throw new Error("That URL belongs to a different sign-in attempt — start again.");
  }

  // Key by the session's own id, not `state`: PKCE sets state = id, but a Perch
  // manual login sets no state at all, and passing `undefined` here looked up a
  // session that does not exist ("Login session expired") even though this one
  // was found a moment earlier.
  return completeCallback(session.id, code);
}

/**
 * Pull `code`, `state` and `error` out of whatever the user pasted.
 *
 * Accepts a full URL, a `?query` fragment, or a bare code — the three things
 * someone actually copies. Anything that is not clearly a URL is treated as a
 * bare code rather than rejected, since an authorization code has no structure
 * to validate against and a false "that is not a URL" would be a dead end.
 */
function parseRedirectInput(
  pasted: string,
  redirectUri: string | undefined
): { code?: string; state?: string; error?: string } {
  const raw = pasted.trim();
  if (!raw) return {};

  const tryParams = (text: string): URLSearchParams | null => {
    try {
      // A bare query string parses against any base; a full URL parses on its own.
      return new URL(text, redirectUri ?? "http://localhost").searchParams;
    } catch {
      return null;
    }
  };

  const looksLikeUrl = /^https?:\/\//i.test(raw) || raw.startsWith("?") || raw.includes("code=") || raw.includes("error=");
  const params = looksLikeUrl ? tryParams(raw) : null;

  if (params) {
    const error = params.get("error_description") || params.get("error");
    if (error) return { error };
    const code = params.get("code");
    if (code) return { code, state: params.get("state") ?? undefined };
  }

  /**
   * A whole URL that carries no code is a wrong paste, not a bare code — saying
   * "no code found" is more useful than sending `https://…` to the token
   * endpoint and reporting whatever it answers.
   */
  if (looksLikeUrl) return {};
  return { code: raw };
}

/**
 * Store the tokens as a connection. When the session was started to re-authorise
 * an existing connection, update that one instead of creating a duplicate.
 */
function persistConnection(
  session: OAuthSession,
  tokens: { accessToken: string; refreshToken?: string; expiresAt?: string; idToken?: string },
  /**
   * Identity the login learned about the account, for providers whose request
   * headers depend on it. Merged into `providerSpecificData` rather than
   * replacing it, so anything an earlier step recorded survives.
   */
  identity?: Record<string, unknown>
): string {
  const entry = getRegistryEntry(session.provider);
  const existing = session.connectionId ? getConnectionById(session.connectionId) : null;

  /**
   * Merged, not replaced. Several providers only hand out a refresh token on
   * the first consent and omit it on every later authorisation; replacing the
   * whole credential object would drop the one already stored and leave a
   * connection that works now and cannot be refreshed later.
   */
  const credentials = {
    ...(existing?.credentials ?? {}),
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
    ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
    ...(identity
      ? {
          providerSpecificData: {
            ...(existing?.credentials?.providerSpecificData ?? {}),
            ...Object.fromEntries(Object.entries(identity).filter(([, v]) => v !== undefined)),
          },
        }
      : {}),
    lastRefreshAt: new Date().toISOString(),
  };

  if (existing) {
    updateConnection(existing.id, {
      credentials,
      lastError: null,
      cooldownUntil: null,
      enabled: true,
    });
    return existing.id;
  }

  const connection = createConnection({
    provider: session.provider,
    label: session.label,
    authType: "oauth",
    credentials,
    // Pin the created account to the egress its login used, so the tokens are
    // spent from the same IP they were issued to. A re-auth keeps its own.
    proxyIds: session.proxyIds ?? [],
    proxyStrategy: "none",
    proxyPinned: true,
    enabled: true,
    cooldownUntil: null,
    lastError: null,
    weight: 1,
    priority: 0,
    models: entry?.models ?? [],
  });

  return connection.id;
}

/**
 * Re-authorise an existing OAuth connection, keeping its id (and therefore its
 * combos, proxies and weights) intact.
 */
export async function startReauth(connectionId: string): Promise<OAuthSession> {
  const connection = getConnectionById(connectionId);
  if (!connection) throw new Error("Connection not found");
  if (connection.authType !== "oauth") throw new Error("This connection does not use OAuth");

  // Re-auth runs through the connection's own proxies, so a fresh token is
  // obtained from the same IP the account keeps using. `proxyIds` is not set:
  // the existing connection already carries them, and persistConnection keeps
  // that row rather than creating a new one.
  const session = await startLogin(
    connection.provider,
    connection.label,
    resolveProxyConfig(connection)
  );
  session.connectionId = connectionId;
  return session;
}

/** Public view of a session — never leaks the verifier or device code. */
export function publicSession(session: OAuthSession) {
  return {
    id: session.id,
    provider: session.provider,
    flow: session.flow,
    status: session.status,
    error: session.error,
    connectionId: session.connectionId,
    authUrl: session.authUrl,
    userCode: session.userCode,
    verificationUri: session.verificationUri,
    interval: session.interval,
    expiresAt: session.expiresAt,
    /**
     * Why this login looks different from the one the provider documents. The
     * dashboard shows it above the code, because a user who asked for a browser
     * sign-in and got a device code deserves to know what happened.
     */
    notice: session.notice,
    /**
     * The dashboard shows a paste box rather than a spinner when this is set —
     * nothing here will ever receive the redirect, so waiting for it would hang
     * until the session expired.
     */
    manualCompletion: session.manualCompletion === true,
  };
}
