/**
 * Regressions for the sign-up anti-abuse layers: disposable-email blocking, the
 * operator's own blocked-domain list, the per-user API-key cap, the durable
 * per-IP daily sign-up cap, the admin bulk/purge routes, and the Turnstile gate
 * (with Cloudflare stubbed, so the run stays offline).
 *
 * Runs against a throwaway database, like verify-portal.ts. The in-memory rate
 * limiter is disabled so the scripts that register many accounts from one IP are
 * not throttled — the durable IP cap under test is checked explicitly and is
 * independent of it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-signup-"));
process.env.DATA_DIR = TEMP_DATA_DIR;
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin-pw";
process.env.RATE_LIMIT_DISABLED = "1";
process.env.TRUST_PROXY = "1";

const { config } = await import("../src/config.js");
const { app } = await import("../src/index.js");
const userRepos = await import("../src/store/userRepos.js");
const repos = await import("../src/store/repos.js");
const settings = await import("../src/settings.js");
const { isDisposableEmail, emailDomainAllowed } = await import("../src/auth/disposableEmail.js");
const { getDb, closeDb } = await import("../src/store/db.js");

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

type JsonResponse = Omit<Response, "json"> & { json(): Promise<any> };
const ADMIN = { Authorization: `Bearer ${config.ADMIN_PASSWORD}`, "Content-Type": "application/json" };

// A distinct client IP per call, so tests that rely on the per-IP cap can opt in
// or out by choosing whether to reuse one. Default XFF is a fixed test address.
function portalReq(path: string, init: RequestInit = {}, token?: string, ip = "203.0.113.7"): Promise<JsonResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json", "X-Forwarded-For": ip, ...(init.headers as any) };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(`/api/portal${path}`, { ...init, headers }) as Promise<JsonResponse>;
}
function adminReq(path: string, init: RequestInit = {}): Promise<JsonResponse> {
  return app.request(`/api${path}`, { ...init, headers: { ...ADMIN, ...(init.headers as any) } }) as Promise<JsonResponse>;
}

userRepos.installBilling();

const password = "password123";
let regSeq = 0;
function uniqEmail(domain = "example.com") {
  regSeq++;
  return `user${regSeq}-${Date.now()}@${domain}`;
}

// ────────────────────────────────────────────────────────────────────────────────
// 1. Disposable-email detection (unit)
// ────────────────────────────────────────────────────────────────────────────────

check("guerrillamailblock.com is disposable", isDisposableEmail("a@guerrillamailblock.com"));
check("sharklasers.com is disposable", isDisposableEmail("a@sharklasers.com"));
check("mailinator is disposable", isDisposableEmail("a@mailinator.com"));
check("a new domain in the mailinator family is caught by keyword", isDisposableEmail("a@mailinator9.example"));
check("a normal address is not disposable", !isDisposableEmail("ada@example.com"));
check("a normal address with a similar-looking name is not disposable", !isDisposableEmail("ada@mail.example.com"));
check("an extra domain is honoured", isDisposableEmail("a@my-junk.com", ["my-junk.com"]));

// Allow-list: only listed domains (and their subdomains) pass.
check("empty allow-list lets any domain through", emailDomainAllowed("a@anything.com", []));
check("an allow-listed domain passes", emailDomainAllowed("a@gmail.com", ["gmail.com"]));
check("a non-listed domain is refused", !emailDomainAllowed("a@9k3r.com", ["gmail.com"]));
check("a subdomain of a listed domain passes", emailDomainAllowed("a@mail.gmail.com", ["gmail.com"]));
check("a look-alike domain is refused", !emailDomainAllowed("a@notgmail.com", ["gmail.com"]));
check("a leading @ on an entry is tolerated", emailDomainAllowed("a@gmail.com", ["@gmail.com"]));

// Allow-list enforced at /register with a flag the portal turns into a modal.
{
  await settings.updateSetting("allowedEmailDomains", "gmail.com");
  const denied = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail("9k3r.com"), password }) });
  const deniedBody = await denied.json();
  check("register refuses a non-allow-listed domain (400)", denied.status === 400, `got ${denied.status}`);
  check("...with the emailDomainNotAllowed flag", deniedBody.emailDomainNotAllowed === true, JSON.stringify(deniedBody));
  check("...and the accepted domains for the modal", Array.isArray(deniedBody.allowedEmailDomains) && deniedBody.allowedEmailDomains.includes("gmail.com"), JSON.stringify(deniedBody.allowedEmailDomains));
  const ok = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail("gmail.com"), password }) });
  check("register accepts an allow-listed domain (201)", ok.status === 201, `got ${ok.status}`);
  const meta = await (await portalReq("/meta")).json();
  check("/meta exposes the allow-list", Array.isArray(meta.allowedEmailDomains) && meta.allowedEmailDomains.includes("gmail.com"));
  await settings.updateSetting("allowedEmailDomains", "");
  const reopened = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail("example.com"), password }) });
  check("clearing the allow-list re-opens all domains (201)", reopened.status === 201, `got ${reopened.status}`);
}

// ────────────────────────────────────────────────────────────────────────────────
// 2. Disposable email is refused at /register
// ────────────────────────────────────────────────────────────────────────────────

{
  const res = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail("guerrillamailblock.com"), password }) });
  check("register refuses a disposable email (400)", res.status === 400, `got ${res.status}`);
}

// Operator's own blocked-domain list.
{
  await settings.updateSetting("blockedEmailDomains", "my-spam.com, toss-me.org");
  const blocked = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail("my-spam.com"), password }) });
  check("register refuses an operator-blocked domain (400)", blocked.status === 400, `got ${blocked.status}`);
  const ok = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail("example.com"), password }) });
  check("a normal address still registers (201)", ok.status === 201, `got ${ok.status}`);
  await settings.updateSetting("blockedEmailDomains", "");
}

// ────────────────────────────────────────────────────────────────────────────────
// 3. Per-user API-key cap
// ────────────────────────────────────────────────────────────────────────────────

let cappedToken = "";
{
  await settings.updateSetting("maxKeysPerUser", 2);
  const reg = await (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail(), password }) })).json();
  cappedToken = reg.token;
  const k1 = await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "k1" }) }, cappedToken);
  const k2 = await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "k2" }) }, cappedToken);
  const k3 = await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "k3" }) }, cappedToken);
  check("key 1 is created", k1.status === 201, `got ${k1.status}`);
  check("key 2 is created", k2.status === 201, `got ${k2.status}`);
  check("key 3 is refused at the cap (409)", k3.status === 409, `got ${k3.status}`);
  await settings.updateSetting("maxKeysPerUser", 0);
  const k4 = await portalReq("/keys", { method: "POST", body: JSON.stringify({ label: "k4" }) }, cappedToken);
  check("raising the cap to 0 (unlimited) lets key 4 through", k4.status === 201, `got ${k4.status}`);
  await settings.updateSetting("maxKeysPerUser", 5);
}

// ────────────────────────────────────────────────────────────────────────────────
// 4. Durable per-IP daily sign-up cap
// ────────────────────────────────────────────────────────────────────────────────

{
  await settings.updateSetting("maxSignupsPerIpPerDay", 3);
  const ip = "198.51.100.42";
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) {
    const r = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail(), password }) }, undefined, ip);
    statuses.push(r.status);
  }
  check("first 3 sign-ups from one IP succeed", statuses.slice(0, 3).every((s) => s === 201), statuses.join(","));
  check("the 4th sign-up from the same IP is capped (429)", statuses[3] === 429, `got ${statuses[3]}`);
  const otherIp = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail(), password }) }, undefined, "198.51.100.99");
  check("a different IP is still allowed", otherIp.status === 201, `got ${otherIp.status}`);
  await settings.updateSetting("maxSignupsPerIpPerDay", 0);
}

// ────────────────────────────────────────────────────────────────────────────────
// 5. Admin bulk + purge operations
// ────────────────────────────────────────────────────────────────────────────────

{
  // Seed three clean accounts to bulk-disable.
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await (await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail(), password }) }, undefined, `10.1.0.${i + 1}`)).json();
    ids.push(r.user.id);
  }
  const dis = await (await adminReq("/users/bulk-disable", { method: "POST", body: JSON.stringify({ ids }) })).json();
  check("bulk-disable disables all three", dis.disabled === 3, JSON.stringify(dis));
  check("disabled accounts show disabled=true", ids.every((id) => userRepos.getUserById(id)?.disabled));

  const del = await (await adminReq("/users/bulk-delete", { method: "POST", body: JSON.stringify({ ids }) })).json();
  check("bulk-delete removes all three", del.deleted === 3, JSON.stringify(del));
  check("deleted accounts are gone", ids.every((id) => userRepos.getUserById(id) === null));

  // Deletion must clear dependent rows too.
  const db = getDb();
  const leftoverKeys = db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE userId = ?").get(ids[0]) as any;
  const leftoverWallet = db.prepare("SELECT COUNT(*) AS n FROM wallets WHERE userId = ?").get(ids[0]) as any;
  check("a deleted account leaves no keys", leftoverKeys.n === 0);
  check("a deleted account leaves no wallet", leftoverWallet.n === 0);

  // The last admin can never be deleted. Seed one directly (start() is not run
  // here, so the bootstrap admin does not exist in this throwaway DB).
  const seededAdmin = userRepos.createUser({ email: `admin-${Date.now()}@example.com`, role: "admin", emailVerified: true });
  const adminId = seededAdmin.id;
  const delAdmin = await (await adminReq("/users/bulk-delete", { method: "POST", body: JSON.stringify({ ids: [adminId] }) })).json();
  check("bulk-delete refuses the last admin", delAdmin.deleted === 0 && delAdmin.skipped.includes(adminId), JSON.stringify(delAdmin));
  check("the admin still exists after the refused delete", userRepos.getUserById(adminId) !== null);

  // purge-spam: a disposable-email account seeded directly (register would refuse
  // it) is found by a dry run and deleted by a real run.
  const spam = userRepos.createUser({ email: `spam-${Date.now()}@guerrillamailblock.com`, emailVerified: false });
  const dry = await (await adminReq("/users/purge-spam?dryRun=1", { method: "POST" })).json();
  check("purge-spam dry run lists the disposable account", dry.count >= 1 && dry.users.some((u: any) => u.id === spam.id), JSON.stringify(dry.users?.length));
  check("purge-spam dry run does not delete", userRepos.getUserById(spam.id) !== null);
  const run = await (await adminReq("/users/purge-spam", { method: "POST" })).json();
  check("purge-spam deletes the disposable account", run.deleted >= 1 && userRepos.getUserById(spam.id) === null, JSON.stringify(run));

  // GET /users flags disposable addresses, so the Users tab can filter to them.
  const flagged = userRepos.createUser({ email: `flagged-${Date.now()}@mailinator.com`, emailVerified: false });
  const clean = userRepos.createUser({ email: `clean-${Date.now()}@example.com`, emailVerified: true });
  const list = await (await adminReq("/users")).json();
  check("GET /users flags a disposable address", list.find((u: any) => u.id === flagged.id)?.disposable === true);
  check("GET /users leaves a normal address unflagged", list.find((u: any) => u.id === clean.id)?.disposable === false);

  // A disabled account's keys must stop working — otherwise suspending a spam
  // account leaves every harvested key live. Operator keys (no userId) are
  // unaffected. Exercised directly against the gate, which is what /v1 calls.
  const owner = userRepos.createUser({ email: `owner-${Date.now()}@example.com`, emailVerified: true });
  const { key: userKey } = repos.createApiKey("owner-key", { userId: owner.id });
  check("a user-owned key is accepted while the account is active", repos.validateApiKey(userKey)?.rejection === null);
  userRepos.updateUser(owner.id, { disabled: true });
  const rejected = repos.validateApiKey(userKey);
  check("...and refused once the account is disabled (user_disabled)", rejected?.rejection === "user_disabled", String(rejected?.rejection));
  userRepos.updateUser(owner.id, { disabled: false });
  check("...and accepted again once re-enabled", repos.validateApiKey(userKey)?.rejection === null);

  const { key: operatorKey } = repos.createApiKey("operator-key"); // no userId
  check("an operator key (no userId) is never blocked by a user's state", repos.validateApiKey(operatorKey)?.rejection === null);
}

// ────────────────────────────────────────────────────────────────────────────────
// 6. Turnstile gate (Cloudflare stubbed — offline)
// ────────────────────────────────────────────────────────────────────────────────

{
  await settings.updateSetting("turnstileSiteKey", "test-site-key");
  await settings.updateSetting("turnstileSecretKey", "test-secret-key");

  const meta = await (await portalReq("/meta")).json();
  check("/meta exposes the Turnstile site key when configured", meta.turnstileSiteKey === "test-site-key", meta.turnstileSiteKey);

  // Stub fetch so siteverify answers without a network call.
  const realFetch = globalThis.fetch;
  let lastForm: URLSearchParams | null = null;
  (globalThis as any).fetch = async (url: any, init: any) => {
    if (String(url).includes("siteverify")) {
      lastForm = init?.body instanceof URLSearchParams ? init.body : null;
      const token = lastForm?.get("response") || "";
      const ok = token === "good-token";
      return new Response(JSON.stringify({ success: ok, "error-codes": ok ? [] : ["invalid-input-response"] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return realFetch(url, init);
  };

  try {
    const noToken = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail(), password }) });
    check("register without a Turnstile token is refused (400)", noToken.status === 400, `got ${noToken.status}`);
    const badToken = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail(), password, turnstileToken: "bad" }) });
    check("register with a rejected token is refused (400)", badToken.status === 400, `got ${badToken.status}`);
    const goodToken = await portalReq("/register", { method: "POST", body: JSON.stringify({ email: uniqEmail(), password, turnstileToken: "good-token" }) });
    check("register with a valid token succeeds (201)", goodToken.status === 201, `got ${goodToken.status}`);
    check("the secret key is sent to siteverify, never the browser", ((lastForm as unknown) as URLSearchParams | null)?.get("secret") === "test-secret-key");
  } finally {
    (globalThis as any).fetch = realFetch;
    await settings.updateSetting("turnstileSiteKey", "");
    await settings.updateSetting("turnstileSecretKey", "");
  }

  const metaOff = await (await portalReq("/meta")).json();
  check("/meta hides the Turnstile site key when off", !metaOff.turnstileSiteKey, metaOff.turnstileSiteKey);
}

// ────────────────────────────────────────────────────────────────────────────────
// 7. Suspension notice — disabling emails the account (fake SMTP, offline)
// ────────────────────────────────────────────────────────────────────────────────

{
  // A minimal SMTP sink that records what it received, like verify-smtp.ts.
  let received = "";
  let rcptTo = "";
  const smtpServer = createServer((socket) => {
    let inData = false;
    let authStep = 0; // 0 = expect username, 1 = expect password
    socket.write("220 fake-smtp ready\r\n");
    socket.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (inData) {
        received += text;
        if (received.includes("\r\n.\r\n")) {
          inData = false;
          socket.write("250 Ok: queued\r\n");
        }
        return;
      }
      for (const line of text.split(/\r\n/).filter(Boolean)) {
        const cmd = line.toUpperCase();
        if (cmd.startsWith("EHLO") || cmd.startsWith("HELO")) socket.write("250-fake\r\n250 AUTH LOGIN\r\n");
        else if (cmd.startsWith("AUTH LOGIN")) { authStep = 0; socket.write("334 VXNlcm5hbWU6\r\n"); }
        else if (cmd.startsWith("MAIL FROM")) socket.write("250 Ok\r\n");
        else if (cmd.startsWith("RCPT TO")) { rcptTo = line; socket.write("250 Ok\r\n"); }
        else if (cmd === "DATA") { inData = true; socket.write("354 Go ahead\r\n"); }
        else if (cmd === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
        else if (authStep === 0) { authStep = 1; socket.write("334 UGFzc3dvcmQ6\r\n"); }
        else socket.write("235 Authentication succeeded\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => smtpServer.listen(0, "127.0.0.1", resolve));
  const smtpPort = (smtpServer.address() as any).port;

  await settings.updateSetting("smtpHost", "127.0.0.1");
  await settings.updateSetting("smtpPort", smtpPort);
  await settings.updateSetting("smtpSecure", false);
  await settings.updateSetting("smtpUser", "apikey");
  await settings.updateSetting("smtpPass", "secret");
  await settings.updateSetting("smtpFrom", "no-reply@lbrouter.test");
  await settings.updateSetting("supportEmail", "admin@lbrouter.com");

  // A clean account to suspend.
  const victim = userRepos.createUser({ email: `victim-${Date.now()}@example.com`, emailVerified: true });
  const res = await (await adminReq("/users/bulk-disable", { method: "POST", body: JSON.stringify({ ids: [victim.id] }) })).json();
  check("bulk-disable reports one notice sent", res.disabled === 1 && res.notified === 1, JSON.stringify(res));
  check("the suspension email reached the account", rcptTo.includes(victim.email!), rcptTo);
  check("...it names the suspension", /suspend|khóa|停用/i.test(received), received.slice(0, 80));
  check("...and offers the appeal address", received.includes("admin@lbrouter.com"));

  // Re-disabling an already-suspended account must not email again.
  received = "";
  const again = await (await adminReq("/users/bulk-disable", { method: "POST", body: JSON.stringify({ ids: [victim.id] }) })).json();
  check("a re-disable is not announced again", again.notified === 0, JSON.stringify(again));
  check("...no mail was sent on the re-disable", received === "", received.slice(0, 40));

  // notify:false disables silently.
  const silent = userRepos.createUser({ email: `silent-${Date.now()}@example.com`, emailVerified: true });
  received = "";
  const quiet = await (await adminReq("/users/bulk-disable", { method: "POST", body: JSON.stringify({ ids: [silent.id], notify: false }) })).json();
  check("notify:false still disables the account", quiet.disabled === 1 && userRepos.getUserById(silent.id)?.disabled === true, JSON.stringify(quiet));
  check("notify:false sends no mail", quiet.notified === 0 && received === "");

  smtpServer.close();
  await settings.updateSetting("smtpHost", "");
}

console.log(`\n${pass} passed, ${fail} failed`);
try {
  closeDb();
} catch {
  /* ignore */
}
try {
  rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
} catch {
  /* the OS will reap the temp dir eventually */
}
if (fail > 0) process.exit(1);
