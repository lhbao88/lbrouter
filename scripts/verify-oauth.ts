/**
 * Regressions for the OAuth refresh path.
 *
 * This runs on every request against an oauth connection, and its failure modes
 * are all silent: a wiped expiry means the token is never refreshed again, a
 * poisoned lock means one bad refresh breaks every later one, and a revoked
 * grant surfaced as an opaque upstream 401 instead of "sign in again".
 */
import { createServer, type Server } from "node:http";
import { createConnection, deleteConnection, getConnectionById, updateConnection } from "../src/store/repos.js";
import {
  refreshToken,
  refreshConnectionToken,
  maybeRefreshConnection,
  OAuthRefreshError,
} from "../src/oauth/refresh.js";

let pass = 0;
let fail = 0;
function check(label: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

// ── fake token endpoint ─────────────────────────────────────────────────────
// The path selects the reply so one server can play every provider behaviour.

let hits = 0;
let lastForm: URLSearchParams = new URLSearchParams();

const server: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c as Buffer));
  req.on("end", () => {
    hits++;
    lastForm = new URLSearchParams(Buffer.concat(chunks).toString());
    const mode = (req.url ?? "").split("/")[2] ?? "ok";
    const json = (status: number, obj: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    switch (mode) {
      case "ok":
        return json(200, {
          access_token: "fresh-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
          id_token: "fresh-id",
        });
      // A provider that returns only the access token: nothing else may be
      // erased, or the connection loses its expiry and is never refreshed again.
      case "sparse":
        return json(200, { access_token: "sparse-access", expires_in: 900 });
      case "revoked":
        return json(400, { error: "invalid_grant", error_description: "token revoked" });
      case "hiccup":
        return json(503, { error: "temporarily_unavailable" });
      case "empty":
        return json(200, { token_type: "bearer" });
      case "slow":
        return setTimeout(() => json(200, { access_token: "late" }), 5000);
      default:
        return json(404, {});
    }
  });
});

await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as any).port;
const tokenUrl = (mode: string) => `http://127.0.0.1:${port}/t/${mode}`;

const made: string[] = [];
function oauthConnection(label: string, credentials: Record<string, unknown>) {
  const conn = createConnection({
    provider: "claudecode",
    label,
    authType: "oauth",
    credentials: credentials as any,
    proxyIds: [],
    proxyStrategy: "none",
    enabled: true,
    cooldownUntil: null,
    lastError: null,
    weight: 1,
    priority: 0,
    models: [],
  });
  made.push(conn.id);
  return conn;
}

/** An expiry inside the default 5-minute refresh lead. */
const expiringSoon = () => new Date(Date.now() + 60_000).toISOString();

try {
  // ── the token exchange itself ─────────────────────────────────────────────
  {
    const result = await refreshToken(tokenUrl("ok"), "client-1", "old-refresh");
    check("a refresh returns the new access token", result.accessToken === "fresh-access", result.accessToken);
    check("a rotated refresh token is adopted", result.refreshToken === "rotated-refresh", result.refreshToken);
    check("expires_in becomes an absolute expiry", !!result.expiresAt && new Date(result.expiresAt) > new Date(), result.expiresAt);
    check("the grant type is sent as the spec requires", lastForm.get("grant_type") === "refresh_token", lastForm.get("grant_type") ?? "");
    check("the client id is sent", lastForm.get("client_id") === "client-1");
  }

  {
    // Omitted fields used to be written back as undefined, wiping the stored
    // refresh token and — fatally — the expiry, after which nothing ever
    // triggers a refresh again and the connection dies at the next expiry.
    const result = await refreshToken(tokenUrl("sparse"), "c", "keep-me");
    check("an omitted refresh_token keeps the old one", result.refreshToken === "keep-me", result.refreshToken);
    check("an omitted id_token is not written as undefined", !("idToken" in result), JSON.stringify(result));
  }

  {
    let err: any;
    try {
      await refreshToken(tokenUrl("empty"), "c", "r");
    } catch (e) {
      err = e;
    }
    check("a 200 with no access_token is an error", err instanceof OAuthRefreshError, err?.message);
    check("and is treated as retryable", err?.permanent === false);
  }

  // ── permanent vs transient ────────────────────────────────────────────────
  {
    let revoked: any;
    try {
      await refreshToken(tokenUrl("revoked"), "c", "r");
    } catch (e) {
      revoked = e;
    }
    check("invalid_grant is permanent", revoked?.permanent === true, revoked?.message?.slice(0, 60));

    let hiccup: any;
    try {
      await refreshToken(tokenUrl("hiccup"), "c", "r");
    } catch (e) {
      hiccup = e;
    }
    check("a 503 is not permanent", hiccup?.permanent === false, hiccup?.message?.slice(0, 60));

    let unreachable: any;
    try {
      // Nothing listens here; a dead network must not look like a revoked grant.
      await refreshToken("http://127.0.0.1:1/t/ok", "c", "r");
    } catch (e) {
      unreachable = e;
    }
    check("an unreachable token endpoint is not permanent", unreachable?.permanent === false, unreachable?.message?.slice(0, 70));
  }

  // ── persistence ───────────────────────────────────────────────────────────
  {
    const conn = oauthConnection("refresh-persist", {
      accessToken: "stale",
      refreshToken: "old-refresh",
      expiresAt: expiringSoon(),
      providerSpecificData: { account: "someone@example.com" },
    });

    const credentials = await refreshConnectionToken(conn, tokenUrl("ok"), "c");
    const stored = getConnectionById(conn.id)!;
    check("new credentials are persisted", stored.credentials.accessToken === "fresh-access", stored.credentials.accessToken);
    check("the rotated refresh token is persisted", stored.credentials.refreshToken === "rotated-refresh");
    check("unrelated credential fields survive", (stored.credentials.providerSpecificData as any)?.account === "someone@example.com");
    check("the refresh is timestamped", !!stored.credentials.lastRefreshAt, stored.credentials.lastRefreshAt);
    check("the caller gets what was stored", credentials.accessToken === stored.credentials.accessToken);
  }

  {
    // A provider that returns only an access token must not lose the expiry it
    // just set, nor the refresh token it never sent.
    const conn = oauthConnection("refresh-sparse", {
      accessToken: "stale",
      refreshToken: "keep-me",
      expiresAt: expiringSoon(),
      idToken: "original-id",
    });
    await refreshConnectionToken(conn, tokenUrl("sparse"), "c");
    const stored = getConnectionById(conn.id)!;
    check("a sparse response keeps the refresh token", stored.credentials.refreshToken === "keep-me", stored.credentials.refreshToken);
    check("a sparse response keeps the id token", stored.credentials.idToken === "original-id", stored.credentials.idToken);
    check("a sparse response still sets an expiry", !!stored.credentials.expiresAt, stored.credentials.expiresAt);
  }

  // ── the concurrency lock ──────────────────────────────────────────────────
  {
    const conn = oauthConnection("refresh-lock", {
      accessToken: "stale",
      refreshToken: "old-refresh",
      expiresAt: expiringSoon(),
    });
    hits = 0;
    const all = await Promise.all([
      refreshConnectionToken(conn, tokenUrl("ok"), "c"),
      refreshConnectionToken(conn, tokenUrl("ok"), "c"),
      refreshConnectionToken(conn, tokenUrl("ok"), "c"),
    ]);
    check("concurrent refreshes hit the provider once", hits === 1, `${hits} request(s)`);
    check("and all callers get the same token", new Set(all.map((c) => c.accessToken)).size === 1);
  }

  {
    /**
     * The lock used to be released inside the promise, which ran *before* the
     * map was populated on any path that threw before its first await. The map
     * then held a rejected promise forever, so the connection could never be
     * refreshed again even after the user signed back in.
     */
    const conn = oauthConnection("refresh-lock-poison", { accessToken: "stale" });

    let first: any;
    try {
      await refreshConnectionToken(conn, tokenUrl("ok"), "c");
    } catch (e) {
      first = e;
    }
    check("a missing refresh token is reported as needing sign-in", first?.permanent === true, first?.message);

    // Simulate the user signing in again, then refresh once more.
    updateConnection(conn.id, {
      credentials: { accessToken: "stale", refreshToken: "new-login", expiresAt: expiringSoon() },
    });
    const after = getConnectionById(conn.id)!;
    let recovered: any = null;
    try {
      recovered = await refreshConnectionToken(after, tokenUrl("ok"), "c");
    } catch (e: any) {
      recovered = { error: e.message };
    }
    check("a failed refresh does not poison later ones", recovered?.accessToken === "fresh-access", JSON.stringify(recovered).slice(0, 80));
  }

  // ── the request-path wrapper ──────────────────────────────────────────────
  {
    const fresh = oauthConnection("refresh-not-due", {
      accessToken: "still-good",
      refreshToken: "r",
      expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
    });
    hits = 0;
    const unchanged = await maybeRefreshConnection(fresh, tokenUrl("ok"), "c");
    check("a token far from expiry is left alone", hits === 0 && unchanged.credentials.accessToken === "still-good");

    const apiKeyOnly = oauthConnection("refresh-no-token", { apiKey: "k" });
    const skipped = await maybeRefreshConnection(apiKeyOnly, tokenUrl("ok"), "c");
    check("a connection with no refresh token is skipped", hits === 0 && skipped.credentials.apiKey === "k");
  }

  {
    const due = oauthConnection("refresh-due", {
      accessToken: "stale",
      refreshToken: "old-refresh",
      expiresAt: expiringSoon(),
    });
    const refreshed = await maybeRefreshConnection(due, tokenUrl("ok"), "c");
    check("an expiring token is refreshed before use", refreshed.credentials.accessToken === "fresh-access", refreshed.credentials.accessToken);
  }

  {
    // A revoked grant used to be swallowed: the request went out with a dead
    // token, and the user saw an opaque provider 401 with nothing to act on.
    const revoked = oauthConnection("refresh-revoked", {
      accessToken: "stale",
      refreshToken: "revoked-refresh",
      expiresAt: expiringSoon(),
    });
    let err: any;
    try {
      await maybeRefreshConnection(revoked, tokenUrl("revoked"), "c");
    } catch (e) {
      err = e;
    }
    check("a revoked grant fails the request", err instanceof OAuthRefreshError, err?.message?.slice(0, 60));
    check("with a message that says what to do", /sign in again/i.test(err?.message ?? ""), err?.message?.slice(0, 80));

    const stored = getConnectionById(revoked.id)!;
    check("and parks the connection so fallback moves on", !!stored.cooldownUntil && new Date(stored.cooldownUntil) > new Date(), stored.cooldownUntil ?? "");
    check("and records why on the connection", /sign in again/i.test(stored.lastError ?? ""), (stored.lastError ?? "").slice(0, 60));
  }

  {
    // A transient failure must not sign the user out: the stored token still has
    // life left, so the request is worth attempting.
    const blip = oauthConnection("refresh-blip", {
      accessToken: "still-usable",
      refreshToken: "r",
      expiresAt: expiringSoon(),
    });
    const result = await maybeRefreshConnection(blip, tokenUrl("hiccup"), "c");
    check("a transient failure still returns the connection", result.credentials.accessToken === "still-usable");
    const stored = getConnectionById(blip.id)!;
    check("but records the reason", /refresh failed/i.test(stored.lastError ?? ""), (stored.lastError ?? "").slice(0, 60));
    check("and does not park the connection", !stored.cooldownUntil, stored.cooldownUntil ?? "none");
  }
} finally {
  for (const id of made) {
    try {
      deleteConnection(id);
    } catch {}
  }

  console.log("");
  console.log(`${pass} passing, ${fail} failing`);

  (server as any).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  (await import("../src/store/db.js")).closeDb();
  process.exitCode = fail > 0 ? 1 : 0;
}
