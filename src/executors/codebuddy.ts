import { BaseExecutor } from "./base.js";
import { decodeJwtPayload } from "./codex.js";
import type { ConnectionCredentials } from "../types.js";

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
}

export { APP_VERSION as CODEBUDDY_APP_VERSION, WORKBUDDY_UA_VERSION };
