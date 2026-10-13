import { BaseExecutor } from "./base.js";
import { clineHeaders } from "../oauth/cline.js";
import type { ConnectionCredentials } from "../types.js";

/**
 * Cline's gateway speaks OpenAI, so there is nothing to translate — but it files
 * every request under a client, and only a known one is served the account's own
 * models (the free-models gate reads these headers). The identity is Cline's own
 * CLI's, which is what a signed-in connection is: see `CLINE_CLIENT`.
 *
 * An API-key connection gets the same headers: the gateway reads them to decide
 * what the caller may see, and a request without them is answered as an unknown
 * client whatever credential it carries.
 */
export class ClineExecutor extends BaseExecutor {
  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);
    for (const [key, value] of Object.entries(clineHeaders())) {
      headers[key] ??= value;
    }
    return headers;
  }
}
