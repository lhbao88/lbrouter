import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { proxyFetch } from "../net/proxyFetch.js";
import type { ProxyConfig } from "../types.js";

/**
 * Command Code's sign-in.
 *
 * Not an OAuth grant at all: Command Code Studio asks the user to approve a key
 * for this machine and then **POSTs the key back** to a loopback listener the
 * client opened. There is no code to exchange and no token to refresh — a
 * Command Code key does not expire — so the shape is its own: open a listener,
 * send the browser to Studio with the listener's URL, and wait for the key.
 *
 * The listener answers `/callback` (the POST carrying the key) and
 * `/callback/complete` (the page the browser lands on afterwards), which is what
 * `src/oauth/loopback.ts` cannot serve — that one captures a `?code=` query on a
 * GET. Hence a listener of this module's own.
 */

const API = "https://api.commandcode.ai";
const STUDIO = "https://commandcode.ai";

/** How long Studio has to approve a key before the attempt is abandoned. */
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

/** The origins Studio's page may call the listener from. */
const ORIGINS = [STUDIO, "https://www.commandcode.ai", "http://localhost:3000"];

export interface CommandCodeLogin {
  /** Where to send the browser. */
  authUrl: string;
  /** Resolves once the key arrives, or rejects with why it did not. */
  result: Promise<{ apiKey: string; userId?: string; userName?: string; keyName?: string }>;
  /** Release the port. */
  close: () => void;
}

/**
 * Open the listener and build the sign-in URL.
 *
 * The port is chosen by the OS (`listen(0)`) because Studio only has to be told
 * where to post, and a fixed port would collide with the real CLI, which is
 * signed in on the same machine.
 */
export async function beginCommandCodeLogin(): Promise<CommandCodeLogin> {
  const state = randomBytes(24).toString("base64url");
  let settle!: (value: any) => void;
  let reject!: (error: Error) => void;
  let done = false;

  const result = new Promise<{ apiKey: string; userId?: string; userName?: string; keyName?: string }>(
    (resolve, rejectFn) => {
      settle = (value) => {
        if (done) return;
        done = true;
        resolve(value);
      };
      reject = (error) => {
        if (done) return;
        done = true;
        rejectFn(error);
      };
    }
  );

  const page = (ok: boolean, title: string, body: string) =>
    `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
    `<body style="font-family:system-ui;padding:2rem;max-width:32rem;margin:auto">` +
    `<h1>${title}</h1><p>${body}</p></body>`;

  const server = createServer(async (req, res) => {
    const origin = ORIGINS.includes(String(req.headers.origin)) ? String(req.headers.origin) : ORIGINS[0];
    // Studio posts from its own page, which is a different origin to this
    // listener; without these the browser refuses the request before it arrives.
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.headers["access-control-request-private-network"] === "true") {
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }

    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const html = (code: number, body: string) => {
      res.writeHead(code, { "Content-Type": "text/html; charset=utf-8" });
      res.end(body);
    };

    if (req.method === "OPTIONS") return void res.writeHead(204).end();

    if (path === "/callback/complete" && req.method === "GET") {
      return html(
        200,
        page(true, "You're signed in", "Command Code is connected. You can close this tab.")
      );
    }
    if (path !== "/callback") {
      res.writeHead(404);
      return void res.end();
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      return void res.end();
    }

    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 10_000) break;
    }

    const isJson = String(req.headers["content-type"] ?? "").trim().toLowerCase().startsWith("application/json");
    let got: any = {};
    if (isJson) {
      try {
        got = JSON.parse(raw) ?? {};
      } catch {
        // A body that will not parse is answered as "no key", below.
      }
    } else {
      got = Object.fromEntries(new URLSearchParams(raw));
    }

    const answer = (ok: boolean, message: string) => {
      if (isJson) {
        res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: ok, error: message }));
      } else {
        res.writeHead(303, {
          Location: "/callback/complete?state=" + encodeURIComponent(got.state ?? ""),
          "Cache-Control": "no-store",
        });
        res.end();
      }
    };

    // The state is what proves this POST belongs to the sign-in this listener
    // started, rather than a page someone else opened.
    if (got.state !== state) return html(403, page(false, "This link isn't from this sign-in", "Start it again."));
    if (done) return answer(false, "this sign-in is over");
    if (got.error) {
      const message = got.error === "access_denied" ? "the sign-in was denied" : got.error_description || got.error;
      reject(new Error(message));
      return answer(false, message);
    }
    if (!got.apiKey) return answer(false, "Command Code sent back no key");

    settle({
      apiKey: String(got.apiKey),
      userId: typeof got.userId === "string" ? got.userId : undefined,
      userName: typeof got.userName === "string" ? got.userName : undefined,
      keyName: typeof got.keyName === "string" ? got.keyName : undefined,
    });
    answer(true, "");
  });

  await new Promise<void>((resolve, rejectFn) => {
    server.once("error", rejectFn);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const port = (server.address() as any).port;
  const timer = setTimeout(() => reject(new Error("the sign-in timed out")), SIGN_IN_TIMEOUT_MS);
  timer.unref?.();

  const close = () => {
    clearTimeout(timer);
    try {
      (server as any).closeAllConnections?.();
      server.close();
    } catch {
      // Already closed.
    }
  };

  // The browser returns for its page after the key, so the listener stays up a
  // little past the result rather than closing under the redirect.
  result.then(
    () => setTimeout(close, 10_000).unref?.(),
    () => close()
  );

  const query = new URLSearchParams({
    callback: `http://127.0.0.1:${port}/callback`,
    state,
    mode: "redirect",
  });

  return { authUrl: `${STUDIO}/studio/auth/cli?${query}`, result, close };
}

/** Command Code's API, read through its own envelope. */
async function api(url: string, apiKey: string, proxyConfig: ProxyConfig | null): Promise<any> {
  const response = await proxyFetch(
    url,
    {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}`, "x-api-key": apiKey },
      signal: AbortSignal.timeout(20_000),
    },
    proxyConfig
  );
  if (!response.ok) {
    throw new Error(`Command Code request failed (HTTP ${response.status})`);
  }
  const text = (await response.text()).trim();
  try {
    const body = JSON.parse(text);
    return body && typeof body === "object" && "data" in body ? body.data : body;
  } catch {
    return null;
  }
}

/**
 * Who the key belongs to and which plan it is on.
 *
 * Best-effort: a key that works but whose account cannot be read is still a
 * usable key, so the failures here never fail the login. The plan is stored
 * because it decides which surface serves the account — the Go plan has no
 * Provider API access — and the identity so the dashboard can name the account.
 */
export async function readCommandCodeAccount(
  apiKey: string,
  proxyConfig: ProxyConfig | null = null
): Promise<{ email?: string; plan?: string }> {
  const account: { email?: string; plan?: string } = {};
  try {
    const me = await api(`${API}/alpha/whoami`, apiKey, proxyConfig);
    const user = me?.user ?? me;
    const email = user?.email ?? user?.userName;
    if (typeof email === "string" && email) account.email = email;
  } catch {
    // Not fatal; the key stands on its own.
  }
  try {
    const subs = await api(`${API}/alpha/billing/subscriptions`, apiKey, proxyConfig);
    const list = Array.isArray(subs) ? subs : Array.isArray(subs?.subscriptions) ? subs.subscriptions : [];
    const active = list.find((s: any) => String(s?.status ?? "").toLowerCase() === "active") ?? list[0];
    const plan = active?.planId ?? active?.plan ?? active?.name;
    if (typeof plan === "string" && plan) account.plan = plan;
  } catch {
    // Same.
  }
  return account;
}

export { API as COMMANDCODE_API };
