import { BaseExecutor } from "./base.js";
import { decodeJwtPayload } from "./codex.js";
import type { ConnectionCredentials } from "../types.js";

/**
 * CodeBuddy speaks plain OpenAI on `/v2/chat/completions`, so there is nothing to
 * translate. What it does need is a user identity on every request: the CLI sends
 * `X-User-Id`, and the account-scoped endpoints behind this one read it to pick
 * the right tenant. Without it a request can be answered as whichever account the
 * token maps to by default — which for a token that spans organisations is not
 * necessarily the one the user signed in as.
 *
 * The value comes from the stored credentials when the login captured it, and
 * otherwise out of the access token's own claims. A token that carries neither is
 * still sent as-is rather than failing here: the header is an optimisation for
 * account resolution, and refusing the request over its absence would break
 * accounts for which the default resolution is already correct.
 */
export class CodeBuddyExecutor extends BaseExecutor {
  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    const userId = this.resolveUserId(credentials);
    if (userId && !headers["X-User-Id"]) {
      // The CLI URL-encodes this; the value is an identity, not a path segment,
      // so an unencoded one with a `+` or `@` would not survive the hop intact.
      headers["X-User-Id"] = encodeURIComponent(userId);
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
}
