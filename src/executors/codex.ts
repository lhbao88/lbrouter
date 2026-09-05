import { BaseExecutor } from "./base.js";
import type { ConnectionCredentials } from "../types.js";

/**
 * The ChatGPT Codex backend.
 *
 * It is not a normal OpenAI endpoint. On top of the Responses dialect it needs
 * two things no other provider does, both of which come back as 401/400 when
 * missing:
 *
 *  - `chatgpt-account-id`, naming which ChatGPT account the token belongs to.
 *    It is not in the token response — it is a claim inside the id_token, so it
 *    has to be decoded out of the JWT at request time.
 *  - `session_id`, a per-conversation identifier in the body.
 *
 * Without this executor an OAuth "Sign in with ChatGPT" connection authenticates
 * successfully and then fails every single request.
 */
export class CodexExecutor extends BaseExecutor {
  buildHeaders(credentials: ConnectionCredentials, stream: boolean): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream);

    const accountId = accountIdFrom(credentials);
    if (accountId) headers["chatgpt-account-id"] = accountId;

    return headers;
  }

  transformRequest(
    model: string,
    body: any,
    stream: boolean,
    credentials: ConnectionCredentials
  ): any {
    const transformed = super.transformRequest(model, body, stream, credentials);

    /**
     * The backend requires a session id and rejects the request without one.
     * A fresh uuid per request is correct here: brouter is stateless between
     * calls and sends the whole conversation every time, so there is no
     * server-side session to continue.
     */
    if (!transformed.session_id) transformed.session_id = crypto.randomUUID();

    // `store` is not accepted on this endpoint at all — the ordinary Responses
    // translation sets it, so strip it back off.
    delete transformed.store;

    return transformed;
  }
}

/**
 * Dig the ChatGPT account id out of the credentials.
 *
 * Checked in order of reliability: an id explicitly captured at login, then the
 * id_token's auth claim, then the access token's. The tokens are read as opaque
 * base64 JSON — no signature check, because this is our own token and the only
 * thing being extracted is a routing hint the server re-validates anyway.
 */
function accountIdFrom(credentials: ConnectionCredentials): string | null {
  const stored = credentials.providerSpecificData?.chatgptAccountId;
  if (typeof stored === "string" && stored) return stored;

  for (const token of [credentials.idToken, credentials.accessToken]) {
    const claims = decodeJwtPayload(token);
    const auth = claims?.["https://api.openai.com/auth"];
    const id =
      (auth && typeof auth === "object" ? (auth as any).chatgpt_account_id : null) ??
      claims?.chatgpt_account_id;
    if (typeof id === "string" && id) return id;
  }

  return null;
}

/** Decode a JWT payload without verifying it. Returns null for anything odd. */
export function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
