import { randomBytes } from "node:crypto";
import { BaseExecutor } from "./base.js";
import type { ConnectionCredentials } from "../types.js";

/**
 * The placeholder MiniMax Code puts in `x-api-key`.
 *
 * The Anthropic SDK it uses refuses to send a request without one, so the real
 * credential goes in `Authorization` and this stands in for the header the SDK
 * demands. It is a literal from the client, not a secret, and the endpoint reads
 * the bearer token.
 */
const PLACEHOLDER_API_KEY = "sk-xxx";

/**
 * MiniMax Code serves the Anthropic Messages API, so there is nothing to
 * translate — but it authenticates and identifies itself in a way the base
 * executor does not build, and each missing piece is a rejected request:
 *
 *  - the real token rides in `Authorization: Bearer`, while `x-api-key` holds a
 *    placeholder the Anthropic SDK insists on;
 *  - `User-Agent: MiniMaxAgent` is the client the account's quota is served to;
 *  - the `X-Mavis-*` headers name the agent and session, and the timezone offset
 *    the client sends with every request.
 */
export class MiniMaxCodeExecutor extends BaseExecutor {
  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    const token = credentials.accessToken || credentials.apiKey;
    if (token) headers["Authorization"] = `Bearer ${token}`;
    // Stands in for the key the Anthropic SDK requires; the token above is what
    // the account is actually read from.
    headers["x-api-key"] = PLACEHOLDER_API_KEY;

    headers["User-Agent"] ??= "MiniMaxAgent";
    headers["anthropic-version"] ??= "2023-06-01";
    headers["X-Mavis-Agent-Id"] ??= "main";
    // Seconds west of UTC, which is what the client sends (JS returns minutes
    // east-negative, hence the sign flip).
    headers["X-Mavis-Timezone-Offset"] ??= String(new Date().getTimezoneOffset() * -60);
    /**
     * A session id groups the requests of one conversation. The client keeps one
     * per session; brouter has no session of its own to reuse, so a fresh one per
     * request is the honest default — it groups nothing wrongly, and a provider
     * that only needs it present is satisfied.
     */
    headers["X-Mavis-Session-Id"] ??= randomBytes(16).toString("hex");

    return headers;
  }
}
