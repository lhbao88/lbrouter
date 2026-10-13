import { BaseExecutor } from "./base.js";
import type { ConnectionCredentials } from "../types.js";

/**
 * Command Code's Provider API speaks OpenAI, so nothing about the body is
 * translated — but every request has to carry the key **twice**: as
 * `Authorization: Bearer` and as `x-api-key`. The gateway reads them as two
 * signals (a signed-in client sends both), and a request carrying only one is
 * answered differently from one carrying both.
 */
export class CommandCodeExecutor extends BaseExecutor {
  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    const token = credentials.accessToken || credentials.apiKey;
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
      // Both, deliberately: the Provider API is documented to take the key in
      // either header, and a caller that sends only one is treated as an
      // unknown client rather than refused.
      headers["x-api-key"] = token;
    }

    return headers;
  }
}
