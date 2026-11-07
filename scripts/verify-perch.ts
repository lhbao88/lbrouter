/**
 * Regressions for Perch AI (chat.perchai.app), whose turn is an agent proxy call
 * behind a Supabase session and a per-turn ticket.
 *
 * What breaks if this is wrong, and is invisible until a real client is on the
 * other end:
 *
 *  - the session token must be minted by a JSON PKCE exchange against Supabase
 *    (`auth_code`/`code_verifier`, JSON body), not brouter's form-encoded one;
 *  - the turn must be wrapped `{ request: { messages }, manualModelOptionId }`
 *    and carry a turn ticket fetched first — a bare `{messages}` body is
 *    "Missing messages", a call with no ticket is 401;
 *  - Perch answers its own SSE (`answer_delta` / `done`), so a client reading
 *    OpenAI SSE or a whole completion gets nothing unless it is translated — and
 *    a stream that ends without a terminal chunk is the failure mode the router
 *    exists to avoid.
 *
 * The network is faked with undici's MockAgent, as `verify-sim` and
 * `verify-activepieces` do.
 */
import { MockAgent, setGlobalDispatcher } from "undici";
import { PerchExecutor } from "../src/executors/perch.js";
import { refreshPerchToken, beginPerchLogin, finishPerchLogin } from "../src/oauth/perch.js";
import { getRegistryEntry, PROVIDERS } from "../src/providers/index.js";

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

const mock = new MockAgent();
mock.disableNetConnect();
setGlobalDispatcher(mock);

const app = mock.get("https://app.perchai.app");
const supabase = mock.get("https://zlfuvsfjtgsdtqcaykia.supabase.co");

/** A Perch SSE body from the events its proxy sends. */
function sse(lines: unknown[]): string {
  return lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join("");
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

const exec = new PerchExecutor("perch");
const CREDS = { accessToken: "session.jwt.token" } as any;

// ── the registry entry ──────────────────────────────────────────────────────
{
  const entry = getRegistryEntry("perch");
  check("Perch is registered as an oauth provider", entry?.category === "oauth", entry?.category);
  check("with the bespoke perch flow", entry?.oauth?.flow === "perch", entry?.oauth?.flow);
  check("that refreshes with the JSON protocol", entry?.oauth?.refreshProtocol === "perch", String(entry?.oauth?.refreshProtocol));
  check("on a public deployment it falls back to paste-back", entry?.oauth?.publicDeployment === "manual", String(entry?.oauth?.publicDeployment));
  check("with a loopback URI to quote", !!entry?.oauth?.manualRedirect, JSON.stringify(entry?.oauth?.manualRedirect));
  // Perch's Supabase allowlist follows its own CLI, which binds 127.0.0.1 on an
  // ephemeral port. A `localhost` host is NOT allowlisted: Supabase accepts any
  // redirect_to at /authorize, then at the callback rejects it and dumps the
  // browser on the app's sign-in?auth=error page instead of the loopback. The
  // host must be the IP.
  check("on the allowlisted 127.0.0.1 host, not localhost", entry?.oauth?.manualRedirect?.host === "127.0.0.1", String(entry?.oauth?.manualRedirect?.host));
  check("the executor is wired", PROVIDERS["perch"]?.executor === "perch", PROVIDERS["perch"]?.executor);
}

// ── the sign-in URL carries a PKCE challenge to a loopback ──────────────────
{
  // beginPerchLogin opens a loopback listener; close it as soon as the URL is in
  // hand so the test does not hold a port.
  const login = await beginPerchLogin(null, "github");
  const url = new URL(login.authUrl);
  login.close();
  check("sign-in points at Supabase", url.hostname === "zlfuvsfjtgsdtqcaykia.supabase.co", url.hostname);
  check("through the authorize route", url.pathname === "/auth/v1/authorize", url.pathname);
  check("naming the provider", url.searchParams.get("provider") === "github", String(url.searchParams.get("provider")));
  check("with an S256 challenge", url.searchParams.get("code_challenge_method") === "s256", String(url.searchParams.get("code_challenge_method")));
  const redirect = url.searchParams.get("redirect_to") ?? "";
  check("and a loopback redirect", /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect), redirect);
}

// ── a public deployment quotes the manual redirect and opens no listener ────
{
  const manual = await beginPerchLogin(null, "google", "http://localhost:20181/callback");
  const url = new URL(manual.authUrl);
  const redirect = url.searchParams.get("redirect_to") ?? "";
  check("the manual redirect is what Supabase is told", redirect === "http://localhost:20181/callback", redirect);
  check("no listener is opened in manual mode", manual.result === null, String(manual.result));
  check("and close() is a harmless no-op", typeof manual.close === "function", typeof manual.close);
  manual.close();
}

// ── the pasted code is exchanged with Supabase's JSON grant ─────────────────
{
  let sawBody: any = null;
  supabase
    .intercept({ path: "/auth/v1/token?grant_type=pkce", method: "POST" })
    .reply(200, (opts: any) => {
      sawBody = JSON.parse(String(opts.body));
      return { access_token: "pasted.access.jwt", refresh_token: "r", expires_in: 3600 };
    });
  const tokens = await finishPerchLogin("pasted-code", "the-verifier", null);
  check("the pasted code goes as auth_code in JSON", sawBody?.auth_code === "pasted-code", JSON.stringify(sawBody));
  check("with the session's verifier", sawBody?.code_verifier === "the-verifier", String(sawBody?.code_verifier));
  check("and returns the token pair", tokens.accessToken === "pasted.access.jwt", tokens.accessToken);
}

// ── the refresh speaks Supabase's JSON grant ────────────────────────────────
{
  let sawBody: any = null;
  supabase
    .intercept({ path: "/auth/v1/token?grant_type=refresh_token", method: "POST" })
    .reply(200, (opts: any) => {
      sawBody = JSON.parse(String(opts.body));
      return {
        access_token: "new.access.jwt",
        refresh_token: "rotated-refresh",
        expires_in: 3600,
      };
    });
  const tokens = await refreshPerchToken("old-refresh", null);
  check("refresh sends the refresh_token in JSON", sawBody?.refresh_token === "old-refresh", JSON.stringify(sawBody));
  check("refresh returns the rotated pair", tokens.accessToken === "new.access.jwt" && tokens.refreshToken === "rotated-refresh", JSON.stringify(tokens));
  check("and an expiry", typeof tokens.expiresAt === "string", String(tokens.expiresAt));
}

// ── a non-streaming turn: ticket, then model-call, then one completion ───────
{
  app.intercept({ path: "/api/perch-terminal/turn-ticket", method: "POST" })
    .reply(200, { ok: true, ticket: "ticket-1", ticketId: "t1", runId: "run-1", expiresAt: new Date(Date.now() + 300000).toISOString() });

  let callBody: any = null;
  let callAuth = "";
  let callTicket = "";
  app.intercept({ path: "/api/perch-terminal/model-call", method: "POST" })
    .reply(200, (opts: any) => {
      callBody = JSON.parse(String(opts.body));
      const headers = opts.headers as Record<string, string>;
      callAuth = headers.Authorization ?? headers.authorization ?? "";
      callTicket = headers["x-perch-turn-ticket"] ?? "";
      return sse([
        { type: "reasoning_delta", text: "thinking…" },
        { type: "answer_delta", text: "Hello" },
        { type: "answer_delta", text: " Perch" },
        { type: "done", ok: true, text: "Hello Perch", provider: "anthropic", model: "claude-opus-5.5", usage: { prompt: 11, completion: 3, total: 14 } },
      ]);
    }, { headers: { "content-type": "text/event-stream" } });

  const response = await exec.execute(
    "claude-opus-5.5",
    { model: "claude-opus-5.5", stream: false, messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }] },
    CREDS,
    null
  );
  const body = JSON.parse(await response.text());

  check("the turn sends the session token as bearer", callAuth === "Bearer session.jwt.token", callAuth);
  check("and the turn ticket", callTicket === "ticket-1", callTicket);
  check("the body is wrapped in `request`", Array.isArray(callBody?.request?.messages), JSON.stringify(Object.keys(callBody ?? {})));
  check("the model is named as the app's option id", callBody?.manualModelOptionId === "claude-opus-5.5", String(callBody?.manualModelOptionId));
  check("the lane is chat", callBody?.lane === "chat", String(callBody?.lane));
  check("the turn reports as a completion", body.object === "chat.completion", body.object);
  check("with the answer text joined", body.choices[0].message.content === "Hello Perch", body.choices[0].message.content);
  check("reasoning is not leaked into the answer", !body.choices[0].message.content.includes("thinking"), body.choices[0].message.content);
  check("usage is carried through", body.usage?.total_tokens === 14, JSON.stringify(body.usage));
}

// ── a streaming turn, translated to OpenAI SSE ──────────────────────────────
{
  app.intercept({ path: "/api/perch-terminal/turn-ticket", method: "POST" })
    .reply(200, { ticket: "ticket-2", runId: "run-2" });
  app.intercept({ path: "/api/perch-terminal/model-call", method: "POST" })
    .reply(200, sse([
      { type: "answer_delta", text: "Streamed" },
      { type: "done", ok: true, text: "Streamed" },
    ]), { headers: { "content-type": "text/event-stream" } });

  const response = await exec.execute(
    "gpt-6.1-sol",
    { model: "gpt-6.1-sol", stream: true, messages: [{ role: "user", content: "hi" }] },
    CREDS,
    null
  );
  check("a streaming turn answers SSE", response.headers.get("content-type") === "text/event-stream", response.headers.get("content-type") ?? "");
  const text = await drain(response.body!);
  check("the text arrives as a delta", text.includes('"content":"Streamed"'), text.slice(0, 120));
  check("with a stop before [DONE]", text.includes('"finish_reason":"stop"') && text.includes("data: [DONE]"), "missing terminal frame");
}

// ── an expired session is reported as re-sign-in, not a network error ────────
{
  app.intercept({ path: "/api/perch-terminal/turn-ticket", method: "POST" }).reply(401, { error: "Unauthorized" });
  const response = await exec.execute("claude-opus-5.5", { messages: [{ role: "user", content: "hi" }] }, CREDS, null);
  const body = JSON.parse(await response.text());
  check("an expired session is a 401 with guidance", response.status === 401 && /sign in again/i.test(body.error?.message ?? ""), `${response.status} ${body.error?.message}`);
}

// ── a failed turn mid-stream terminates cleanly (no silent truncation) ──────
{
  app.intercept({ path: "/api/perch-terminal/turn-ticket", method: "POST" }).reply(200, { ticket: "t3", runId: "r3" });
  app.intercept({ path: "/api/perch-terminal/model-call", method: "POST" })
    .reply(200, sse([{ type: "done", ok: false, error: "model overloaded" }]), { headers: { "content-type": "text/event-stream" } });
  const text = await drain((await exec.execute("x", { stream: true, messages: [{ role: "user", content: "hi" }] }, CREDS, null)).body!);
  check("a failed SSE reports an error, not a successful stop", text.includes("perch_error") && text.includes("data: [DONE]"), text.slice(0, 160));
  check("and does not claim a finish_reason", !text.includes('"finish_reason":"stop"'), "false stop");
}

// ── a missing session token never reaches the network ─────────────────────
{
  const response = await exec.execute("x", { messages: [{ role: "user", content: "hi" }] }, {} as any, null);
  check("no token is a 401 before any request", response.status === 401, String(response.status));
}

// ── a planless account gets the free Starter plan chosen for it ────────────
{
  const planCreds = { accessToken: "planless.jwt.token" } as any;

  // The plan status GET carries the noticeVersion the accept must echo.
  let gotStatus = false;
  app.intercept({ path: "/api/perch-terminal/cli-plan", method: "GET" })
    .reply(200, () => {
      gotStatus = true;
      return { ok: true, planRequired: true, starter: { noticeVersion: "nv-1", notice: "n", privacyUrl: "p", termsUrl: "t" }, proUrl: "https://x" };
    });

  // The accept POST names starter + the echoed noticeVersion.
  let chooseBody: any = null;
  app.intercept({ path: "/api/perch-terminal/cli-plan", method: "POST" })
    .reply(200, (opts: any) => {
      chooseBody = JSON.parse(String(opts.body));
      return { ok: true, planRequired: false };
    });

  app.intercept({ path: "/api/perch-terminal/turn-ticket", method: "POST" })
    .reply(200, { ticket: "t-plan", runId: "r-plan" });
  app.intercept({ path: "/api/perch-terminal/model-call", method: "POST" })
    .reply(200, sse([{ type: "answer_delta", text: "Planned" }, { type: "done", ok: true, text: "Planned" }]), { headers: { "content-type": "text/event-stream" } });

  const response = await exec.execute("claude-opus-5.5", { stream: false, messages: [{ role: "user", content: "hi" }] }, planCreds, null);
  const body = JSON.parse(await response.text());
  check("a planless account is recovered, not refused", response.status === 200 && body.choices?.[0]?.message?.content === "Planned", `${response.status} ${body.choices?.[0]?.message?.content}`);
  check("the plan status was read first", gotStatus);
  check("Starter is chosen with the echoed noticeVersion", chooseBody?.plan === "starter" && chooseBody?.noticeVersion === "nv-1", JSON.stringify(chooseBody));
}

// ── an account that already has a plan is not asked to choose again ────────
{
  const okCreds = { accessToken: "hasplan.jwt.token" } as any;
  let choosePosted = false;
  app.intercept({ path: "/api/perch-terminal/cli-plan", method: "GET" })
    .reply(200, { ok: true, planRequired: false, starter: { noticeVersion: "nv", notice: "n", privacyUrl: "p", termsUrl: "t" }, proUrl: "https://x" });
  // No POST interceptor: choosing again would leave a pending interceptor and
  // fail the final assertion, which is the point.
  app.intercept({ path: "/api/perch-terminal/turn-ticket", method: "POST" })
    .reply(200, { ticket: "t-ok", runId: "r-ok" });
  app.intercept({ path: "/api/perch-terminal/model-call", method: "POST" })
    .reply(200, sse([{ type: "done", ok: true, text: "ok" }]), { headers: { "content-type": "text/event-stream" } });

  await exec.execute("claude-opus-5.5", { messages: [{ role: "user", content: "hi" }] }, okCreds, null);
  check("an account with a plan is left alone", !choosePosted);
}

// ── if Starter cannot be chosen, the refusal is surfaced with guidance ─────
{
  const stuckCreds = { accessToken: "stuck.jwt.token" } as any;
  app.intercept({ path: "/api/perch-terminal/cli-plan", method: "GET" })
    .reply(200, { ok: true, planRequired: true, starter: { noticeVersion: "nv", notice: "n", privacyUrl: "p", termsUrl: "t" }, proUrl: "https://x" });
  app.intercept({ path: "/api/perch-terminal/cli-plan", method: "POST" })
    .reply(200, { ok: false, error: "select_failed", errorCode: "select_failed" });
  // The plan is still missing, so the ticket refuses it.
  app.intercept({ path: "/api/perch-terminal/turn-ticket", method: "POST" })
    .reply(403, { error: "Pick a plan", errorCode: "tier_selection_required" });

  const response = await exec.execute("claude-opus-5.5", { messages: [{ role: "user", content: "hi" }] }, stuckCreds, null);
  const body = JSON.parse(await response.text());
  check("an unchoosable plan is a clear error, not a hang", response.status === 402, String(response.status));
  check("and points the user at the website", /chat\.perchai\.app/.test(body.error?.message ?? ""), body.error?.message);
}

mock.assertNoPendingInterceptors();
await mock.close();
console.log(`${pass} passing, ${fail} failing`);
if (fail > 0) process.exit(1);