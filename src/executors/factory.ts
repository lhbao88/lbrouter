import { BaseExecutor } from "./base.js";
import type { ConnectionCredentials } from "../types.js";

/**
 * The droid release the requests claim to be.
 *
 * Factory's API gates a request on the client that sends it, so this is part of
 * the identity rather than decoration. It is the one value here that drifts, and
 * bumping it is the fix for a gate that starts refusing.
 */
const DROID_VERSION = "0.233.0";

/**
 * Factory serves an Anthropic-shaped surface, so nothing about the body is
 * translated — but every request has to present droid's identity, and an account
 * that belongs to an organisation has to name it, or the request is answered for
 * no organisation at all.
 *
 * The organisation id is captured at sign-in; an account with none (a personal
 * one) sends none, which is what droid does too.
 */
export class FactoryExecutor extends BaseExecutor {
  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    headers["User-Agent"] ??= `factory-cli/${DROID_VERSION}`;
    headers["X-Factory-Client"] ??= "cli";
    headers["X-Client-Version"] ??= DROID_VERSION;
    headers["anthropic-version"] ??= "2023-06-01";

    const org = credentials.providerSpecificData?.factoryOrgId;
    if (typeof org === "string" && org) headers["X-Factory-Org-Id"] = org;

    return headers;
  }
}
