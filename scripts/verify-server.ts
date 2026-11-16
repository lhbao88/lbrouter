/**
 * Regressions for the server shell in src/index.ts: what is mounted where, what
 * a miss answers with, and that importing the module does not take a port.
 *
 * Deliberately runs from a temp working directory. The dashboard used to be
 * served from "./public", which only resolved when the process happened to start
 * in the project root, so every assertion below about static files is also an
 * assertion that the path no longer depends on the CWD.
 *
 * start() is never called: it binds the real port, and a port already held by a
 * dev server would exit this process by design.
 */
import "dotenv/config"; // before the chdir, or .env is nowhere to be found
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-server-"));
process.env.DATA_DIR = TEMP_DATA_DIR;

const ORIGINAL_CWD = process.cwd();
process.chdir(TEMP_DATA_DIR);

const { config } = await import("../src/config.js");
const { app, start } = await import("../src/index.js");

/**
 * Registered before the first request, not next to its assertion below: Hono
 * builds its matcher on the first lookup and refuses routes added after that.
 */
app.get("/verify-explode", () => {
  throw new Error("boom-verify");
});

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

const AUTH = { Authorization: `Bearer ${config.ADMIN_PASSWORD}` };

// ────────────────────────────────────────────────────────────────────────────────
// 1. Importing the module builds the app and nothing else
// ────────────────────────────────────────────────────────────────────────────────

const resources = (process as any).getActiveResourcesInfo?.() ?? [];
check(
  "importing the app takes no port",
  !resources.includes("TCPSERVERWRAP"),
  JSON.stringify(resources)
);
check("listening is start()'s job, and it is exported", typeof start === "function");

// ────────────────────────────────────────────────────────────────────────────────
// 2. Health and mount order
// ────────────────────────────────────────────────────────────────────────────────

const health = await app.request("/health");
const healthBody: any = await health.json();
check("/health answers 200 ok", health.status === 200 && healthBody.status === "ok");
check("/health carries a version", typeof healthBody.version === "string" && healthBody.version.length > 0, healthBody.version);

// The static handler matches "/*", so a mounting mistake shows up as the
// dashboard's HTML where an API response belongs.
const adminClosed = await app.request("/api/registry");
check("/api is mounted ahead of the static files", adminClosed.status === 401, `status=${adminClosed.status}`);
check("...and refuses in JSON", (adminClosed.headers.get("content-type") || "").includes("json"), String(adminClosed.headers.get("content-type")));

const v1Closed = await app.request("/v1/models");
check("/v1 is mounted and gated by its own keys", v1Closed.status === 401, `status=${v1Closed.status}`);
check("...and also answers JSON", (v1Closed.headers.get("content-type") || "").includes("json"), String(v1Closed.headers.get("content-type")));

const claudeClosed = await app.request("/v1/messages", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
});
const claudeClosedBody: any = await claudeClosed.json();
check("/v1/messages is mounted and gated", claudeClosed.status === 401, `status=${claudeClosed.status}`);
check("...and uses the Anthropic error envelope", claudeClosedBody?.type === "error" && claudeClosedBody?.error?.type === "authentication_error", JSON.stringify(claudeClosedBody));

// ────────────────────────────────────────────────────────────────────────────────
// 3. Misses on the API surfaces stay machine-readable
// ────────────────────────────────────────────────────────────────────────────────

const unknownApi = await app.request("/api/no-such-thing", { headers: AUTH });
const unknownBody: any = await unknownApi.json().catch(() => ({}));
check("an authorized but unknown /api path is a 404", unknownApi.status === 404, `status=${unknownApi.status}`);
check("...and names the path it could not find", /no-such-thing/.test(unknownBody?.error?.message || ""), JSON.stringify(unknownBody));

// ────────────────────────────────────────────────────────────────────────────────
// 4. The two SPAs, served from the module's own directory
// ────────────────────────────────────────────────────────────────────────────────

// The portal is the front door at "/"; the admin dashboard moved to "/admin".
const root = await app.request("/");
check("the portal loads from a temp CWD", root.status === 200, `cwd=${process.cwd()} status=${root.status}`);
const rootHtml = await root.text();
check("...and it is the user portal, not the admin dashboard", /<html/i.test(rootHtml) && rootHtml.includes("/app/app.js"), rootHtml.slice(0, 48).replace(/\n/g, " "));

const adminRoot = await app.request("/admin");
check("the admin dashboard loads at /admin", adminRoot.status === 200, `status=${adminRoot.status}`);
const adminHtml = await adminRoot.text();
check("...and it is the dashboard", /<html/i.test(adminHtml) && adminHtml.includes("/dashboard/app.js"), adminHtml.slice(0, 48).replace(/\n/g, " "));

const asset = await app.request("/dashboard/app.js");
check("assets are served with a usable type", asset.status === 200 && /javascript/.test(asset.headers.get("content-type") || ""), `${asset.status} ${asset.headers.get("content-type")}`);

const portalAsset = await app.request("/app/app.js");
check("portal assets are served with a usable type", portalAsset.status === 200 && /javascript/.test(portalAsset.headers.get("content-type") || ""), `${portalAsset.status} ${portalAsset.headers.get("content-type")}`);

/**
 * A dialog must never outgrow the viewport.
 *
 * "Create an API key" lists every published model. Without a height cap on the
 * modal — and with a backdrop that cannot scroll — a long list pushed the
 * Create/Cancel buttons off-screen on a phone, leaving the dialogue with no way
 * to submit or dismiss it. The guarantee is in the stylesheet: the modal is
 * capped to the viewport, its form scrolls, and the actions stay pinned.
 */
const portalCss = await (await app.request("/app/style.css")).text();
const modalRule = portalCss.match(/\.modal\s*\{[^}]*\}/)?.[0] ?? "";
check("/app/style.css is served", portalCss.length > 1000, `${portalCss.length} bytes`);
check("the modal is capped to the viewport", /max-height:\s*calc\(100d?vh/.test(modalRule), modalRule.replace(/\s+/g, " ").slice(0, 100));
check("...so its form can scroll", /\.modal form\s*\{[^}]*overflow-y:\s*auto/.test(portalCss));
check("...and its actions stay reachable", /\.modal-actions\s*\{[^}]*position:\s*sticky/.test(portalCss));

/**
 * A dialog is dismissed only by its own controls.
 *
 * Clicking the backdrop used to close it, which discarded a half-filled form
 * (a key being created, a password being changed) with no way to get it back.
 * The portal must therefore ship an explicit × and must not wire the backdrop
 * to `closeModal`.
 */
const portalJs = await (await app.request("/app/app.js")).text();
check("the portal dialog has an explicit close control", /class="modal-close"[^>]*onclick="closeModal\(\)"/.test(portalJs));
check("a backdrop click no longer dismisses the dialog", !/modalBackdrop"\)\.addEventListener\("click"/.test(portalJs));
check("...and Escape is not a dismissal path", !/Escape/.test(portalJs.match(/function closeModal[\s\S]{0,400}/)?.[0] ?? ""));

const docs = await (await app.request("/docs")).text();
const documentedApps = [
  "Claude Code", "Codex CLI", "OpenCode", "ZCode", "DeepSeek Harness", "Hermes Agent",
  "Minis", "WorkBuddy", "Cursor", "pi / omp", "Qoder", "Kilo", "Cline", "Roo Code",
  "Trae", "GitHub Copilot", "Grok CLI",
];
for (const name of documentedApps) check(`/docs names ${name}`, docs.includes(name));
check("/docs documents Chat Completions", docs.includes("/chat/completions"));
check("/docs documents Responses", docs.includes("/responses"));
check("/docs documents Anthropic Messages", docs.includes("/messages"));
check("/docs documents brouter key format", docs.includes("br_..."));
check("/docs states private OAuth boundary", /does not (?:emulate|use|provide).*(?:OAuth|account)/i.test(docs));
check("/docs avoids universal compatibility claim", !/all 17 apps are fully compatible/i.test(docs));
check("/docs has app guide anchor", docs.includes('id="apps"'));

/**
 * Every miss used to redirect to "/", which answered a request for a script with
 * the dashboard's HTML: the browser reported a MIME error and never mentioned
 * the file that was actually missing.
 */
const missingAsset = await app.request("/dashboard/not-here.js");
check("a missing asset 404s", missingAsset.status === 404, `status=${missingAsset.status}`);
check("...instead of handing back HTML", !/<html/i.test(await missingAsset.text()));

const deepLink = await app.request("/connections");
check("an extensionless deep link still goes to the dashboard", deepLink.status === 302 && deepLink.headers.get("location") === "/", `${deepLink.status} → ${deepLink.headers.get("location")}`);

for (const attempt of ["/../package.json", "/%2e%2e/package.json", "/dashboard/../../package.json"]) {
  const traversal = await app.request(attempt);
  check(`traversal is refused: ${attempt}`, traversal.status !== 200, `status=${traversal.status}`);
}

// ────────────────────────────────────────────────────────────────────────────────
// 5. An unhandled throw is still an answer a client can parse
// ────────────────────────────────────────────────────────────────────────────────

const boom = await app.request("/verify-explode");
check("an unhandled throw becomes a 500", boom.status === 500, `status=${boom.status}`);
check("...in JSON", (boom.headers.get("content-type") || "").includes("json"), String(boom.headers.get("content-type")));
const boomBody: any = await boom.json().catch(() => ({}));
check("...carrying the message", boomBody?.error?.message === "boom-verify", JSON.stringify(boomBody));

// ────────────────────────────────────────────────────────────────────────────────
// 6. CORS, so browser clients can reach /v1 at all
// ────────────────────────────────────────────────────────────────────────────────

const preflight = await app.request("/v1/chat/completions", {
  method: "OPTIONS",
  headers: { Origin: "https://example.com", "Access-Control-Request-Method": "POST" },
});
check("/v1 answers a preflight", preflight.status < 400, `status=${preflight.status}`);
check("...allowing any origin", preflight.headers.get("access-control-allow-origin") === "*", String(preflight.headers.get("access-control-allow-origin")));
check("...and the auth headers clients actually send", /authorization/i.test(preflight.headers.get("access-control-allow-headers") || ""), String(preflight.headers.get("access-control-allow-headers")));

// A preflight carries no Authorization header, so the admin guard has to let it
// through or the dashboard's own writes fail from a browser.
const adminPreflight = await app.request("/api/connections", {
  method: "OPTIONS",
  headers: { Origin: "http://127.0.0.1:20180", "Access-Control-Request-Method": "POST" },
});
check("an /api preflight is not turned away by auth", adminPreflight.status !== 401, `status=${adminPreflight.status}`);

// ────────────────────────────────────────────────────────────────────────────────
// 7. Per-key requests-per-minute cap surfaces as a 429 with Retry-After
// ────────────────────────────────────────────────────────────────────────────────

const repos = await import("../src/store/repos.js");
repos.resetRpmCounters();
const { key: rpmKey } = repos.createApiKey("server-rpm", { rpmLimit: 1 });
const callOnce = () =>
  app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rpmKey}` },
    body: JSON.stringify({ model: "no-such-model", messages: [{ role: "user", content: "hi" }] }),
  });

// The first call passes the middleware (it then fails later on an unknown model,
// which is a 4xx from routing — not an auth 401/429). The second is throttled by
// the key's own RPM cap before routing is even reached.
const firstCall = await callOnce();
check("the first call is not throttled by the per-minute cap", firstCall.status !== 429, `status=${firstCall.status}`);
const secondCall = await callOnce();
check("the next call in the same minute is throttled", secondCall.status === 429, `status=${secondCall.status}`);
check(
  "the 429 names the rate limit and carries Retry-After",
  Number(secondCall.headers.get("retry-after")) >= 1,
  `retry-after=${secondCall.headers.get("retry-after")}`
);
const body: any = await secondCall.json().catch(() => ({}));
check("the error type is a rate-limit error", body?.error?.type === "rate_limit_error", JSON.stringify(body?.error));
repos.resetRpmCounters();

// ────────────────────────────────────────────────────────────────────────────────

console.log("");
console.log(`${pass} passing, ${fail} failing`);

process.chdir(ORIGINAL_CWD);
(await import("../src/store/db.js")).closeDb();
try {
  rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
} catch {
  // Windows can hold the WAL files briefly; a leftover temp dir is harmless.
}
process.exitCode = fail > 0 ? 1 : 0;
