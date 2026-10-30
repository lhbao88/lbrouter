/**
 * Regressions for the Cloudflare Workers AI provider.
 *
 * Cloudflare is the first provider whose account id is part of the URL rather
 * than something the registry can know, and the first whose catalogue is not
 * `/models`. Both were the reason a scan failed with
 * `405 GET not supported for requested URI` — a message that reads like an auth
 * problem and is really brouter asking the wrong address. These checks pin the
 * three things that must hold:
 *
 *  - the key `account_id:api_token` splits, with the id going into the path and
 *    only the token going into the Authorization header;
 *  - a key with no `:` is refused with a message that names the fix, not sent
 *    as a broken URL;
 *  - the scan reads `/ai/models/search`'s `result` array and keeps only
 *    text-generation models.
 *
 * The network is faked with undici's MockAgent, as `verify-sim` does: the host
 * is fixed and what matters is what reaches it.
 */
import { MockAgent, setGlobalDispatcher } from "undici";
import { CloudflareExecutor } from "../src/executors/cloudflare.js";
import { getRegistryEntry, PROVIDERS } from "../src/providers/index.js";
import { createConnection, deleteConnection } from "../src/store/repos.js";
import { discoverModels } from "../src/services/connectionTest.js";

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

const cf = mock.get("https://api.cloudflare.com");
const exec = new CloudflareExecutor("cloudflare");
const CREDS = { apiKey: "acct-123:tok-456" } as any;

// ── the registry names the right two paths ─────────────────────────────────
{
  const entry = getRegistryEntry("cloudflare");
  const transport = PROVIDERS.cloudflare;
  check("registry entry exists", entry !== null);
  check("it is an API-key provider", entry?.category === "apikey");
  check("it uses the cloudflare executor", transport?.executor === "cloudflare");
  check(
    "the chat URL carries an {account} placeholder",
    transport.baseUrl.includes("/accounts/{account}/ai/v1/chat/completions"),
    transport.baseUrl
  );
  check(
    "the catalogue is /ai/models/search, not /models",
    transport.modelsUrl?.endsWith("/ai/models/search") === true,
    transport.modelsUrl
  );
}

// ── the key splits, and only the token is sent as the credential ───────────
{
  let seenAuth = "";
  cf.intercept({ path: /.*/, method: "POST" }).reply(200, (opts) => {
    const headers = (opts.headers ?? {}) as Record<string, string>;
    const key = Object.keys(headers).find((name) => name.toLowerCase() === "authorization");
    seenAuth = key ? String(headers[key]) : "";
    return {
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    };
  });

  const response = await exec.execute(
    "@cf/meta/llama-3.1-8b-instruct",
    { model: "@cf/meta/llama-3.1-8b-instruct", messages: [{ role: "user", content: "hi" }] },
    CREDS,
    null
  );

  check("the request succeeded", response.status === 200, `status ${response.status}`);
  check("only the token is in the Authorization header", seenAuth === "Bearer tok-456", seenAuth);
}

// ── the account id actually lands in the path ──────────────────────────────
{
  let path = "";
  cf.intercept({
    path: (p: string) => {
      path = p;
      return p.includes("/accounts/acct-123/ai/v1/chat/completions");
    },
    method: "POST",
  }).reply(200, { choices: [{ message: { role: "assistant", content: "OK" } }] });

  const response = await exec.execute(
    "@cf/meta/llama-3.1-8b-instruct",
    { messages: [{ role: "user", content: "hi" }] },
    CREDS,
    null
  );
  check("the account id is substituted into the path", path.includes("/accounts/acct-123/"), path);
  check("and that request succeeded", response.status === 200);
}

// ── a key with no separator is refused with an actionable message ──────────
{
  const response = await exec.execute(
    "@cf/meta/llama-3.1-8b-instruct",
    { messages: [{ role: "user", content: "hi" }] },
    { apiKey: "just-a-token" } as any,
    null
  );
  const body: any = await response.json();
  check("a separator-less key is a 400", response.status === 400, `status ${response.status}`);
  check(
    "the message names the expected format",
    /account_id:api_token/.test(body?.error?.message ?? ""),
    body?.error?.message
  );
}

// ── the scan reads `result` and keeps only chat models ─────────────────────
{
  cf.intercept({
    path: "/client/v4/accounts/acct-123/ai/models/search",
    method: "GET",
  }).reply(200, {
    success: true,
    result: [
      { name: "@cf/meta/llama-3.1-8b-instruct", task: { name: "Text Generation" } },
      { name: "@cf/baai/bge-large-en-v1.5", task: { name: "Text Embeddings" } },
      { name: "@cf/stabilityai/stable-diffusion-xl-base-1.0", task: { name: "Text-to-Image" } },
      { name: "@cf/qwen/qwen2.5-coder-32b-instruct", task: { name: "Text Generation" } },
    ],
  });

  const models = await exec.fetchModels(
    CREDS,
    null,
    "https://api.cloudflare.com/client/v4/accounts/{account}/ai/models/search"
  );

  const ids = (models ?? []).map((m) => m.id);
  check("the chat models are returned", ids.includes("@cf/meta/llama-3.1-8b-instruct"), ids.join(", "));
  check("a second chat model too", ids.includes("@cf/qwen/qwen2.5-coder-32b-instruct"));
  check("embeddings are dropped", !ids.includes("@cf/baai/bge-large-en-v1.5"));
  check("image models are dropped", !ids.some((id) => id.includes("stable-diffusion")));
  check("a scan with no separator-less key is not the case here", (models ?? []).length === 2, `${models?.length} models`);
}

// ── the scan without the account id refuses rather than 404s ───────────────
{
  let threw = false;
  try {
    await exec.fetchModels({ apiKey: "no-colon" } as any, null, "https://api.cloudflare.com/client/v4/accounts/{account}/ai/models/search");
  } catch (error: any) {
    threw = /account_id:api_token/.test(error?.message ?? "");
  }
  check("a scan without the account id names the fix", threw);
}

// ── the dashboard's Scan button, end to end ────────────────────────────────
//
// This is the path that was broken in the report ("sao không quét được model"):
// the button calls `discoverModels`, which builds the URL from the connection's
// own endpoint, not the executor's. With no Base URL override it must fall back
// to the registry's `/ai/models/search` — a `/models` suffix there is the 405.
{
  const conn = createConnection({
    provider: "cloudflare",
    label: "cf-scan",
    authType: "apikey",
    credentials: { apiKey: "acct-999:tok-888" },
    models: [],
  });

  let scanPath = "";
  cf.intercept({
    path: (p: string) => {
      scanPath = p;
      return p.includes("/accounts/acct-999/ai/models/search");
    },
    method: "GET",
  }).reply(200, {
    success: true,
    result: [{ name: "@cf/meta/llama-3.1-8b-instruct", task: { name: "Text Generation" } }],
  });

  const scan = await discoverModels(conn);
  check("a scan reaches /ai/models/search, not /models", scanPath.includes("/ai/models/search"), scanPath);
  check("and reports provider-sourced models", scan.source === "provider", scan.source);
  check("the scanned id comes back", scan.models.some((m) => m.id === "@cf/meta/llama-3.1-8b-instruct"));

  deleteConnection(conn.id);
}

/**
 * ── The same host reached as a plain OpenAI-compatible endpoint ────────────
 *
 * This is the shape the production report had: Cloudflare added as a generic
 * "OpenAI-compatible" connection, key pasted as `account_id:api_token`, base URL
 * pointing at `/ai/v1/chat/completions`. Nothing about that connection says
 * "Cloudflare", so the scan appended `/models` and got the 405, and the key was
 * sent verbatim. Both are fixed by recognising the URL, not the provider id.
 */
{
  const conn = createConnection({
    provider: "custom",
    label: "cf-as-compatible",
    authType: "apikey",
    credentials: { apiKey: "acct-777:tok-666" },
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct-777/ai/v1/chat/completions",
    models: [],
  });

  let scanPath = "";
  cf.intercept({
    path: (p: string) => {
      scanPath = p;
      return p.includes("/ai/models/search");
    },
    method: "GET",
    headers: { authorization: "Bearer tok-666" },
  }).reply(200, {
    success: true,
    result: [{ name: "@cf/meta/llama-3.1-8b-instruct", task: { name: "Text Generation" } }],
  });

  const scan = await discoverModels(conn);
  check(
    "a compatible connection on Cloudflare scans /ai/models/search",
    scanPath.includes("/accounts/acct-777/ai/models/search"),
    scanPath
  );
  check("...and succeeds", scan.source === "provider", `${scan.source}: ${scan.error ?? ""}`);
  check("the scanned model is kept", scan.models.some((m) => m.id === "@cf/meta/llama-3.1-8b-instruct"));

  deleteConnection(conn.id);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
