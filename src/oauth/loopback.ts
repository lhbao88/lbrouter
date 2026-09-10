/**
 * A one-shot loopback listener for an OAuth redirect that must land on a fixed
 * port.
 *
 * Most providers let an installed-app client name any loopback redirect (RFC 8252
 * §7.3 — the port is explicitly not matched). A few pin the whole URI instead,
 * because the client was registered for one specific CLI: OpenAI's Codex client
 * only accepts `http://localhost:1455/auth/callback`, the port its own CLI listens
 * on, and answers `invalid_authorize_request` to anything else. There is no way to
 * register brouter's own callback for such a client.
 *
 * So brouter borrows the port for the length of the login: it listens on exactly
 * the URI the provider expects, takes the `code` out of the query, and shuts down.
 * Nothing is persisted here and the listener is gone within seconds of the user
 * approving — it is the same trick the CLI performs, not a second server.
 *
 * The one requirement is that the browser runs on the same machine as brouter,
 * since the redirect goes to *its* loopback. When it does not, the caller falls
 * back to a device-code login instead.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { callbackPage } from "./callbackPage.js";

export interface LoopbackCapture {
  /** Exactly the redirect_uri the provider allow-listed. */
  redirectUri: string;
  /** Resolves once the browser is redirected back, rejects on error or timeout. */
  result: Promise<{ code: string; state: string }>;
  /** Stop listening. Safe to call repeatedly, and called automatically on finish. */
  close(): void;
}

/** Both loopback families, because "localhost" resolves to either one. */
const LOOPBACK_HOSTS = ["127.0.0.1", "::1"];

export interface LoopbackOptions {
  port: number;
  path: string;
  /** Hostname used in the redirect URI. Must be what the provider registered. */
  host?: string;
  timeoutMs?: number;
}

export async function captureLoopbackCode(
  options: LoopbackOptions
): Promise<LoopbackCapture> {
  const host = options.host ?? "localhost";
  const path = options.path.startsWith("/") ? options.path : `/${options.path}`;
  const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
  const redirectUri = `http://${host}:${options.port}${path}`;

  let resolveResult!: (value: { code: string; state: string }) => void;
  let rejectResult!: (error: Error) => void;
  const result = new Promise<{ code: string; state: string }>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const servers: Server[] = [];
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const server of servers) server.close();
  };

  const timer = setTimeout(() => {
    rejectResult(new Error("The sign-in was not completed in time — start again"));
    close();
  }, timeoutMs);
  // A login that is never finished must not hold the process open.
  timer.unref?.();

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", redirectUri);

    if (url.pathname !== path) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }

    const failure = url.searchParams.get("error_description") || url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state") ?? "";

    if (failure || !code) {
      const message = failure || "The provider redirected back without a code";
      res
        .writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
        .end(callbackPage(false, message));
      rejectResult(new Error(message));
      close();
      return;
    }

    res
      .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      .end(callbackPage(true, "You can close this tab and return to the dashboard."));
    resolveResult({ code, state });
    // Deliberately after resolving: the response is already written, and holding
    // the port any longer only risks colliding with the provider's own CLI.
    close();
  };

  /**
   * The first address has to bind — a port already in use means the real CLI is
   * mid-login, and the caller needs to hear that rather than wait forever. The
   * second is best effort: a host with IPv6 disabled has no ::1 to listen on, and
   * one family is enough for a browser that only resolves to that family.
   */
  for (const [index, address] of LOOPBACK_HOSTS.entries()) {
    try {
      servers.push(await listen(handler, options.port, address));
    } catch (error: any) {
      if (index === 0) {
        close();
        throw new Error(
          error?.code === "EADDRINUSE"
            ? `Port ${options.port} is already in use, and this provider only accepts a redirect on that exact port. Close whatever is listening there (the provider's own CLI, most likely) and try again.`
            : `Could not listen on ${address}:${options.port}: ${error?.message ?? error}`
        );
      }
    }
  }

  return { redirectUri, result, close };
}

function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  port: number,
  address: string
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(port, address, () => {
      server.removeListener("error", reject);
      // Errors after binding (a client resetting mid-response) must not take the
      // process down over a login page nobody is reading any more.
      server.on("error", () => {});
      resolve(server);
    });
  });
}
