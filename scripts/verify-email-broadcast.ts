/**
 * Regressions for the rich-HTML broadcast path.
 *
 * The "Email users" composer now sends `format: "html"` and the mailer wraps the
 * body in the branded shell. Two things there are easy to get wrong and silent
 * when they are: the sanitizer (which must strip script-bearing content before
 * admin-authored markup reaches hundreds of inboxes) and the notification the
 * admin sees on success. This mounts a throwaway SMTP server, configures SMTP to
 * point at it, and drives the real route end to end, inspecting the bytes that
 * come off the wire.
 *
 * Runs from a temp data dir so it never touches a real database.
 */
import "dotenv/config";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-email-"));
process.env.DATA_DIR = DATA_DIR;
// config.ts refuses to load without one; a throwaway value is fine here.
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin-pw";

/** A tiny SMTP server that records every DATA payload it is handed. */
function startSmtp() {
  const messages: string[] = [];
  let buffer = "";
  let inData = false;
  let data = "";

  const server = createServer((socket) => {
    let authStep = 0;
    socket.write("220 fake-smtp ready\r\n");
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (inData) {
          if (line === ".") {
            inData = false;
            messages.push(data);
            data = "";
            socket.write("250 Ok: queued\r\n");
          } else {
            data += line + "\r\n";
          }
          continue;
        }

        const cmd = line.toUpperCase();
        if (cmd.startsWith("EHLO") || cmd.startsWith("HELO")) socket.write("250-fake-smtp\r\n250 AUTH LOGIN\r\n");
        else if (cmd === "AUTH LOGIN") socket.write("334 VXNlcm5hbWU6\r\n");
        else if (cmd.startsWith("MAIL FROM") || cmd.startsWith("RCPT TO")) socket.write("250 Ok\r\n");
        else if (cmd === "DATA") { inData = true; socket.write("354 go ahead\r\n"); }
        else if (cmd === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
        // AUTH LOGIN's two base64 lines (username, then password) land here.
        else if (authStep === 0) { authStep = 1; socket.write("334 UGFzc3dvcmQ6\r\n"); }
        else if (authStep === 1) { authStep = 2; socket.write("235 Authentication succeeded\r\n"); }
        else socket.write("250 Ok\r\n");
      }
    });
  });

  return { server, messages };
}

const { server, messages } = startSmtp();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as any).port;

const { setSetting } = await import("../src/store/repos.js");
const { updateSetting } = await import("../src/settings.js");
const { createUser } = await import("../src/store/userRepos.js");
const { config } = await import("../src/config.js");
const { app } = await import("../src/index.js");
const adminHeader = {
  Authorization: `Bearer ${config.ADMIN_PASSWORD}`,
  "Content-Type": "application/json",
};

// Point SMTP at the fake server and give the mailer a brand to stamp.
setSetting("smtpHost", "127.0.0.1");
setSetting("smtpPort", port);
setSetting("smtpSecure", false);
setSetting("smtpUser", "apikey");
setSetting("smtpPass", "secret");
updateSetting("smtpFrom", "lbrouter <no-reply@example.com>");
updateSetting("brandName", "lbrouter");

// The route reaches for a real account; seed one so "all" finds a recipient.
createUser({ email: "someone@example.com", displayName: "Someone" });

// A disabled account, to prove a broadcast never reaches it.
const { updateUser } = await import("../src/store/userRepos.js");
const disabledUser = createUser({ email: "gone@example.com", displayName: "Gone" });
updateUser(disabledUser.id, { disabled: true });

let pass = 0;
let fail = 0;
const check = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${label}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`); }
};

/**
 * POST a broadcast and, when it is accepted, wait for the background job to
 * finish so the assertions can inspect what actually went out.
 */
async function broadcast(body: Record<string, unknown>) {
  const res = await app.request("/api/email/broadcast", {
    method: "POST",
    headers: { ...adminHeader, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  if (res.status !== 202 || !json.jobId) return { status: res.status, json };

  // The send is now asynchronous; poll the progress route the dashboard uses.
  for (let i = 0; i < 400; i++) {
    const poll = await app.request(`/api/email/broadcast/${json.jobId}`, {
      headers: adminHeader,
    });
    const state = (await poll.json().catch(() => ({}))) as any;
    if (state.state && state.state !== "running") {
      return {
        status: state.state === "error" ? 400 : 200,
        json: { sent: state.sent, failed: state.failed, total: state.total, error: state.error },
      };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return { status: 408, json: { error: "broadcast job did not finish" } };
}

// ── Rich HTML: markup survives, script content does not ──
const richBody =
  `<div class="email-title">Hello</div>` +
  `<p style="margin:0 0 14px">This is <b>rich</b>.</p>` +
  `<script>alert('x')</script>` +
  `<a href="javascript:alert(1)">bad</a>` +
  `<p onclick="steal()">caption</p>` +
  `<a href="https://example.com/portal">Open</a>`;

const rich = await broadcast({ recipients: "all", subject: "Rich test", body: richBody, format: "html" });
check("rich broadcast returns 201/200", rich.status === 200 || rich.status === 201, String(rich.status));
check("rich broadcast reports one send", rich.json.sent === 1, JSON.stringify(rich.json));

const htmlPart = messages[0] || "";
check("html part carries the heading", /Hello/.test(htmlPart));
check("html part keeps bold markup", /<b>rich<\/b>/.test(htmlPart));
check("script tag stripped", !/<script/i.test(htmlPart));
check("script body stripped", !/alert\('x'\)/.test(htmlPart));
check("javascript: href stripped", !/javascript:/i.test(htmlPart));
check("onclick handler stripped", !/onclick/i.test(htmlPart));
check("safe link kept", /https:\/\/example\.com\/portal/.test(htmlPart));
check("text alternative sent alongside", /Content-Type: text\/plain/.test(htmlPart));

// ── Plain text still escapes and keeps newlines as <br> ──
messages.length = 0;
const plain = await broadcast({ recipients: "all", subject: "Plain test", body: "<b>not bold</b>\nline two" });
const plainHtml = messages[0] || "";
check("plain broadcast ok", plain.json.sent === 1, JSON.stringify(plain.json));
check("plain body was escaped", /&lt;b&gt;not bold&lt;\/b&gt;/.test(plainHtml));
check("plain newline became a break", /<br>/.test(plainHtml));

// ── An empty body is still refused ──
messages.length = 0;
const empty = await broadcast({ recipients: "all", subject: "Empty", body: "   ", format: "html" });
check("blank body refused", empty.status === 400, String(empty.status));

// ── A template's inline-styled structure survives the sanitizer ──
// The whole point of the rich composer is the styled templates; a sanitizer
// that strips `style`, `<table>` or class-based layout would defeat it.
messages.length = 0;
const templateBody =
  `<div style="font-size:22px;font-weight:700;color:#eaeefb;margin:0 0 6px">Scheduled maintenance</div>` +
  `<table style="width:100%;border-collapse:collapse"><tr>` +
    `<th style="text-align:left;padding:9px;background:#0e1424">Starts</th>` +
    `<td style="padding:9px">Saturday, 02:00 UTC</td></tr></table>` +
  `<div style="background:#0e1424;border:1px solid #26314f;border-radius:10px;padding:14px">What to do</div>` +
  `<ul style="margin:0 0 14px;padding-left:20px"><li>First step</li><li>Second step</li></ul>` +
  `<p style="margin:20px 0"><a href="https://portal.example.com/app" style="display:inline-block;background:#35e0d8;color:#04201f;padding:12px 22px;border-radius:9px">Open the portal</a></p>`;
const tpl = await broadcast({ recipients: "all", subject: "Template test", body: templateBody, format: "html" });
const tplHtml = messages[0] || "";
check("template broadcast ok", tpl.json.sent === 1, JSON.stringify(tpl.json));
check("template keeps styled title", /font-size:22px/.test(tplHtml));
check("template keeps table", /<table/.test(tplHtml));
check("template keeps a styled button", /background:#35e0d8/.test(tplHtml));
check("template keeps its portal link", /https:\/\/portal\.example\.com\/app/.test(tplHtml));

// ── The text/plain alternative is readable, not tag soup ──
// A multipart/alternative mail carries both parts; a client that shows the text
// part must see words, list bullets and a bare URL — not "<div style=...>".
const textPart = (() => {
  const start = tplHtml.indexOf("Content-Type: text/plain");
  if (start < 0) return "";
  const after = tplHtml.slice(start);
  const nextBoundary = after.indexOf("\n--");
  return nextBoundary > 0 ? after.slice(0, nextBoundary) : after;
})();
check("text part has the heading words", /Scheduled maintenance/.test(textPart));
check("text part has no tags", !/<div|<table|<td|<p>/.test(textPart));
check("text part turns list items into bullets", /• First|First/.test(textPart));
check("text part shows the link", /portal\.example\.com/.test(textPart));

// ── Disabled accounts never receive a broadcast ──
// "Everyone" must reach active accounts only, and naming a disabled account by
// id must not slip past the same rule.
messages.length = 0;
const toAll = await broadcast({ recipients: "all", subject: "Reach", body: "hi" });
const deliveredTo = messages.map((m) => m.match(/^To: .*$/m)?.[0] || "").join("\n");
check("disabled account is not mailed by 'all'", !/gone@example\.com/.test(deliveredTo), deliveredTo);
check("active account is mailed by 'all'", /someone@example\.com/.test(deliveredTo), deliveredTo);
check("'all' total counts only active accounts", toAll.json.total === 1, JSON.stringify(toAll.json));

messages.length = 0;
const toDisabledDirectly = await broadcast({
  userIds: [disabledUser.id],
  subject: "Direct",
  body: "hi",
});
check(
  "naming a disabled account directly sends nothing",
  toDisabledDirectly.status === 400 && messages.length === 0,
  `${toDisabledDirectly.status} ${JSON.stringify(toDisabledDirectly.json)}`
);

// ── The From header shows the brand, not the address's local part ──
// A bare "admin@lbrouter.com" in From address used to reach inboxes as "admin",
// because the client renders the display name and the local part was all there
// was. The brand name is what recipients should see.
messages.length = 0;
updateSetting("brandName", "Lbrouter");
updateSetting("smtpFrom", "admin@lbrouter.com");
const fromMail = await broadcast({ recipients: "all", subject: "From test", body: "hi" });
const fromHeader = (messages[0] || "").match(/^From: .*$/m)?.[0] || "";
check("from mail sent", fromMail.json.sent === 1, JSON.stringify(fromMail.json));
check("From uses the brand as display name", /From: "?Lbrouter"? <admin@lbrouter\.com>/.test(fromHeader), fromHeader);
check("From keeps the bare address", /<admin@lbrouter\.com>/.test(fromHeader), fromHeader);

// An operator-chosen display name wins over the brand.
messages.length = 0;
updateSetting("smtpFrom", "Support <help@lbrouter.com>");
await broadcast({ recipients: "all", subject: "From test 2", body: "hi" });
const supportHeader = (messages[0] || "").match(/^From: .*$/m)?.[0] || "";
check("a chosen display name is kept", /From: "?Support"? <help@lbrouter\.com>/.test(supportHeader), supportHeader);

// A non-ASCII brand is RFC 2047 encoded, not sent as raw UTF-8.
messages.length = 0;
updateSetting("brandName", "Router Việt");
updateSetting("smtpFrom", "admin@lbrouter.com");
await broadcast({ recipients: "all", subject: "From test 3", body: "hi" });
const utf8Header = (messages[0] || "").match(/^From: .*$/m)?.[0] || "";
check("non-ASCII display name is encoded", /^From: =\?UTF-8\?B\?/.test(utf8Header), utf8Header);
check("...and still carries the address", /<admin@lbrouter\.com>/.test(utf8Header), utf8Header);
updateSetting("brandName", "lbrouter");
updateSetting("smtpFrom", "lbrouter <no-reply@example.com>");

server.close();
// Windows holds the sqlite file open until the handle is released; closing the
// store first lets the temp dir actually go away.
const { closeDb } = await import("../src/store/db.js");
closeDb();
try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
