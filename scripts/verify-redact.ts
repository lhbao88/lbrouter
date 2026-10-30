/**
 * Regressions for error/response redaction on the /v1 boundary.
 *
 * A portal key (`userId` set) is a resold, multi-tenant credential: the provider,
 * the real upstream model id and the per-target error list are the operator's
 * supply chain and must never reach the customer. An operator key keeps every
 * detail — that is its diagnostic value. These assertions pin both sides, driving
 * the real route stack in-process against a fake upstream that answers with a
 * deliberately loud error and a matching `model` field.
 */
import { createServer, type Server } from "node:http";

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

// ────────────────────────────────────────────────────────────────────────────────
// Fake upstream: succeeds with a loud `model` on a good request, and rejects a
// "fail" model with an error body that names the provider, its host and a key
// fragment — exactly the leak this layer removes.
// ────────────────────────────────────────────────────────────────────────────────
function upstream(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        const model: string = body.model ?? "";
        if (/fail/i.test(model)) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "Incorrect API key provided: sk-live-SECRET-1234 for account at api.provider-real.example — quota exhausted",
              },
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-redact",
            object: "chat.completion",
            created: 1,
            // The name the caller must not learn: the upstream's real model id.
            model: "provider-secret/model-v9-turbo",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          })
        );
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as any).port }));
  });
}

const { server: up, port: upPort } = await upstream();

const repos = await import("../src/store/repos.js");
const conn = repos.createConnection({
  provider: "custom",
  label: "redact-upstream",
  authType: "apikey",
  credentials: { apiKey: "no-auth" },
  baseUrl: `http://127.0.0.1:${upPort}/v1/chat/completions`,
  proxyIds: [],
  proxyStrategy: "none",
  enabled: true,
  cooldownUntil: null,
  lastError: null,
  weight: 1,
  priority: 0,
  models: [
    { id: "good-model", name: "good-model" },
    { id: "fail-model", name: "fail-model" },
  ],
});

// Two combos over the same connection: one member succeeds, one is forced to fail.
repos.createCombo({ name: "redact-ok", strategy: "fallback", models: ["custom/good-model"], description: "" } as any);
repos.createCombo({ name: "redact-fail", strategy: "fallback", models: ["custom/fail-model"], description: "" } as any);

// A portal key may only reach *published* combos; publish both, granted to the key.
const userRepos = await import("../src/store/userRepos.js");
userRepos.upsertCatalogEntry("redact-ok", { visibility: "public", access: "free", enabled: true });
userRepos.upsertCatalogEntry("redact-fail", { visibility: "public", access: "free", enabled: true });

const { app } = await import("../src/index.js");

const portalKey = repos.createApiKey("redact-portal", {
  userId: "user-redact",
  allowedCombos: ["redact-ok", "redact-fail"],
});
const operatorKey = repos.createApiKey("redact-operator");

async function call(key: string, combo: string) {
  const res = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: `@${combo}`, messages: [{ role: "user", content: "hi" }] }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, text, json };
}

// ────────────────────────────────────────────────────────────────────────────────
// Success path — a portal key must not see the upstream model id.
// ────────────────────────────────────────────────────────────────────────────────
const okPortal = await call(portalKey.key, "redact-ok");
check("portal success is 200", okPortal.status === 200, `status ${okPortal.status}`);
check("portal success keeps the answer", okPortal.json?.choices?.[0]?.message?.content === "ok");
check(
  "portal success hides the upstream model id",
  okPortal.json?.model === "@redact-ok",
  `model=${JSON.stringify(okPortal.json?.model)}`
);
check(
  "and the raw provider model never appears in the body",
  !okPortal.text.includes("provider-secret"),
  okPortal.text.slice(0, 120)
);

const okOperator = await call(operatorKey.key, "redact-ok");
check(
  "operator success keeps the upstream model id",
  okOperator.json?.model === "provider-secret/model-v9-turbo",
  `model=${JSON.stringify(okOperator.json?.model)}`
);

// ────────────────────────────────────────────────────────────────────────────────
// Error path — a portal key sees a neutral message; the operator sees the detail.
// ────────────────────────────────────────────────────────────────────────────────
const errPortal = await call(portalKey.key, "redact-fail");
check("portal failure keeps the error status", errPortal.status === 500, `status ${errPortal.status}`);
check(
  "portal error has no provider name",
  !/provider-real|SECRET|api\.provider-real/i.test(errPortal.text),
  errPortal.text.slice(0, 160)
);
check(
  "portal error has no provider field",
  errPortal.json?.error?.provider === undefined,
  JSON.stringify(errPortal.json?.error)
);
check(
  "portal error has no per-target attempts list",
  errPortal.json?.error?.attempts === undefined
);
check(
  "portal error is a neutral server-error message",
  errPortal.json?.error?.type === "api_error" && errPortal.json?.error?.code === 500,
  JSON.stringify(errPortal.json?.error)
);

// The portal failure above parked the connection; clear it so the operator call
// reaches the upstream and shows the raw detail.
repos.updateConnection(conn.id, { cooldownUntil: null });
const errOperator = await call(operatorKey.key, "redact-fail");
check(
  "operator error still names the upstream detail",
  /SECRET|provider-real/.test(errOperator.text),
  errOperator.text.slice(0, 160)
);

// ────────────────────────────────────────────────────────────────────────────────
// Model listing — a portal key probing a bare id must not learn who serves it.
// ────────────────────────────────────────────────────────────────────────────────
// `redact-ok` is not a published combo, so a portal key cannot list it; but the
// owned_by of a resolvable combo must read `brouter`, never the provider.
const listRes = await app.request("/v1/models", {
  headers: { authorization: `Bearer ${portalKey.key}` },
});
const list = (await listRes.json()) as any;
const ownedBy = (list.data ?? []).map((m: any) => m.owned_by);
check(
  "portal model listing never names a provider",
  ownedBy.every((o: string) => o === "brouter"),
  JSON.stringify(ownedBy)
);

// ────────────────────────────────────────────────────────────────────────────────

repos.deleteConnection(conn.id);
repos.deleteCombo("redact-ok");
repos.deleteCombo("redact-fail");
repos.deleteApiKey(portalKey.apiKey.id);
repos.deleteApiKey(operatorKey.apiKey.id);

console.log("");
console.log(`${pass} passing, ${fail} failing`);

await new Promise<void>((resolve) => up.close(() => resolve()));
(await import("../src/store/db.js")).closeDb();
process.exitCode = fail > 0 ? 1 : 0;
