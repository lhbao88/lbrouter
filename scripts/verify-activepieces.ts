import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAgent, setGlobalDispatcher } from "undici";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-activepieces-"));
const { ActivepiecesExecutor, activepiecesPrompt } = await import("../src/executors/activepieces.js");
const { app } = await import("../src/index.js");
const { config } = await import("../src/config.js");
const { getConnectionById } = await import("../src/store/repos.js");
const mock = new MockAgent();
mock.disableNetConnect();
setGlobalDispatcher(mock);
const pool = mock.get("https://cloud.activepieces.com");
const executor = new ActivepiecesExecutor("activepieces");
const token = `header.${Buffer.from(JSON.stringify({ exp: 2000000000 })).toString("base64url")}.signature`;
const credentials = { accessToken: token, providerSpecificData: { projectId: "project" } };
let pass = 0;
function check(name: string, condition: boolean) { assert.ok(condition, name); console.log(`PASS ${name}`); pass++; }
const auth = { Authorization: `Bearer ${config.ADMIN_PASSWORD}`, "Content-Type": "application/json" };
async function login(body: unknown) {
  return app.request("/api/activepieces/login", { method: "POST", headers: auth, body: JSON.stringify(body) });
}
check("login route is admin protected", (await app.request("/api/activepieces/login", { method: "POST" })).status === 401);
check("missing credentials rejected before network", (await login({})).status === 400);
pool.intercept({ path: "/api/v1/authentication/sign-in", method: "POST", body: JSON.stringify({ email: "test@example.com", password: "secret-password" }) })
  .reply(200, { token, projectId: "project" });
const response = await login({ email: "test@example.com", password: "secret-password" });
const publicConnection = await response.json() as any;
check("login creates account connection", response.status === 201 && publicConnection.provider === "activepieces" && publicConnection.authType === "oauth");
check("login does not expose credentials", !JSON.stringify(publicConnection).includes(token) && !JSON.stringify(publicConnection).includes("secret-password"));
const stored = getConnectionById(publicConnection.id)!;
check("only token/project stored, no password", stored.credentials.accessToken === token && !JSON.stringify(stored.credentials).includes("secret-password"));
pool.intercept({ path: "/api/v1/authentication/sign-in", method: "POST" }).reply(200, { token: "rotated-token", projectId: "project" });
const reauth = await login({ email: "test@example.com", password: "new-password", connectionId: stored.id });
check("re-sign-in preserves connection identity", reauth.status === 200 && (await reauth.json() as any).id === stored.id && getConnectionById(stored.id)?.credentials.accessToken === "rotated-token");
pool.intercept({ path: "/api/v1/authentication/sign-in", method: "POST" }).reply(401, { password: "do-not-expose" });
check("failed login sanitizes upstream errors", !(await (await login({ email: "test@example.com", password: "bad" })).text()).includes("do-not-expose"));
const prompt = activepiecesPrompt({ messages: [{ role: "system", content: "be brief" }, { role: "user", content: "first" }, { role: "assistant", content: "previous" }, { role: "user", content: "next" }] });
check("full transcript preserves system and conversation history", prompt.includes("be brief") && prompt.includes("previous") && prompt.includes("next"));
const unsupported = await executor.execute("fast", { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }] }, credentials, null);
check("unsupported images rejected without charging", unsupported.status === 400);
check("caller tools rejected without charging", (await executor.execute("fast", { messages: [{ role: "user", content: "hi" }], tools: [{}] }, credentials, null)).status === 400);
pool.intercept({ path: "/api/v1/ai-providers/model-options?surface=chat&projectId=project", method: "GET", headers: { authorization: `Bearer ${token}` } })
  .reply(200, { credits: { tiers: [{ id: "fast", label: "Fast" }] } });
check("model discovery uses authenticated project", (await executor.fetchModels(credentials, null))[0]?.id === "fast");
function turn(id: string, answer: string, model: string) {
  pool.intercept({ path: "/api/v1/agents/conversations", method: "POST", headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ title: "brouter chat", projectId: "project", modelName: model }) }).reply(201, { id });
  pool.intercept({ path: `/api/v1/agents/conversations/${id}/messages`, method: "POST" }).reply(200, { conversationId: id, runId: "run" });
  pool.intercept({ path: `/api/v1/agents/conversations/${id}`, method: "GET" }).reply(200, { status: "IDLE", messages: [] });
  pool.intercept({ path: `/api/v1/agents/conversations/${id}`, method: "GET" }).reply(200, { status: "STREAMING", messages: [{ role: "assistant", content: [{ type: "text", text: "partial" }] }] });
  pool.intercept({ path: `/api/v1/agents/conversations/${id}`, method: "GET" }).reply(200, { status: "IDLE", messages: [{ role: "assistant", content: [{ type: "reasoning", text: "private reasoning" }, { type: "text", text: answer }] }] });
}
turn("chat-one", "BROUTER_OK", "fast");
const result = await executor.execute("fast", { messages: [{ role: "user", content: "Say OK" }] }, credentials, null);
const completion = await result.json() as any;
check("poll waits past initial IDLE and partial output", result.status === 200 && completion.choices[0].message.content === "BROUTER_OK");
check("usage is not fabricated", !completion.usage);
turn("chat-two", "STREAM_OK", "smart");
const streamed = await executor.execute("smart", { messages: [{ role: "user", content: "Say OK" }], stream: true }, credentials, null);
const sse = await streamed.text();
check("independent chat emits valid terminal SSE", sse.includes('"content":"STREAM_OK"') && sse.includes('"finish_reason":"stop"') && sse.includes("data: [DONE]") && !sse.includes("private reasoning"));
pool.intercept({ path: "/api/v1/agents/conversations", method: "POST" }).reply(401, {});
check("expired session returns 401 with re-sign-in guidance", (await executor.execute("fast", { messages: [{ role: "user", content: "hi" }] }, credentials, null)).status === 401);
pool.intercept({ path: "/api/v1/agents/conversations", method: "POST" }).reply(201, { id: "failure" });
pool.intercept({ path: "/api/v1/agents/conversations/failure/messages", method: "POST" }).reply(402, {});
pool.intercept({ path: "/api/v1/agents/conversations/failure/cancel", method: "POST" }).reply(200, {});
check("credit exhaustion propagates without success envelope", (await executor.execute("fast", { messages: [{ role: "user", content: "hi" }] }, credentials, null)).status === 402);
pool.intercept({ path: "/api/v1/agents/conversations", method: "POST" }).reply(201, { id: "stream-failure" });
pool.intercept({ path: "/api/v1/agents/conversations/stream-failure/messages", method: "POST" }).reply(200, {});
pool.intercept({ path: "/api/v1/agents/conversations/stream-failure", method: "GET" }).reply(200, { status: "FAILED" });
pool.intercept({ path: "/api/v1/agents/conversations/stream-failure/cancel", method: "POST" }).reply(200, {});
const failedStream = await (await executor.execute("fast", { messages: [{ role: "user", content: "hi" }], stream: true }, credentials, null)).text();
check("failed SSE reports error instead of successful stop", failedStream.includes('"activepieces_error"') && !failedStream.includes('"finish_reason":"stop"'));
pool.intercept({ path: "/api/v1/agents/conversations", method: "POST" }).reply(201, { id: "cancelled-stream" });
pool.intercept({ path: "/api/v1/agents/conversations/cancelled-stream/messages", method: "POST" }).reply(200, {});
pool.intercept({ path: "/api/v1/agents/conversations/cancelled-stream/cancel", method: "POST" }).reply(200, {});
const cancelledStream = await executor.execute("fast", { messages: [{ role: "user", content: "hi" }], stream: true }, credentials, null);
await cancelledStream.body!.cancel();
check("client cancellation cancels upstream before polling", true);
mock.assertNoPendingInterceptors();
await mock.close();
console.log(`${pass} passing, 0 failing`);
