/**
 * Prove the builtin SMTP client completes a full transaction against a real (if
 * minimal) SMTP server. Confirms it is not the client that silently drops mail,
 * so a "Sent" with nothing delivered is a provider-side config issue.
 */
import { createServer } from "node:net";
import { sendMail } from "../src/net/smtp.js";

let received = "";
let mailFrom = "";
let rcptTo = "";
let authUser = "";

const server = createServer((socket) => {
  let inData = false;
  socket.write("220 fake-smtp ready\r\n");
  socket.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    if (inData) {
      received += text;
      if (received.includes("\r\n.\r\n")) {
        inData = false;
        socket.write("250 Ok: queued as ABC123\r\n");
      }
      return;
    }
    for (const line of text.split(/\r\n/).filter(Boolean)) {
      const cmd = line.toUpperCase();
      if (cmd.startsWith("EHLO") || cmd.startsWith("HELO")) {
        socket.write("250-fake-smtp\r\n250 AUTH LOGIN\r\n");
      } else if (cmd.startsWith("AUTH LOGIN")) {
        socket.write("334 VXNlcm5hbWU6\r\n");
      } else if (cmd.startsWith("MAIL FROM")) {
        mailFrom = line;
        socket.write("250 Ok\r\n");
      } else if (cmd.startsWith("RCPT TO")) {
        rcptTo = line;
        socket.write("250 Ok\r\n");
      } else if (cmd === "DATA") {
        inData = true;
        socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
      } else if (cmd === "QUIT") {
        socket.write("221 Bye\r\n");
        socket.end();
      } else {
        // The two base64 AUTH lines (username, then password) land here.
        if (!authUser) {
          authUser = Buffer.from(line, "base64").toString("utf8");
          socket.write("334 UGFzc3dvcmQ6\r\n");
        } else {
          socket.write("235 Authentication succeeded\r\n");
        }
      }
    }
  });
});

let pass = 0;
let fail = 0;
const check = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`); }
};

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as any).port;

await sendMail(
  { host: "127.0.0.1", port, secure: false, user: "apikey", pass: "secret" },
  { from: "brouter <no-reply@example.com>", to: "someone@example.com", subject: "Hello ünïcode", text: "Body line\n.dotstuffed", html: "<b>Body</b>" }
);

check("authenticated with the supplied user", authUser === "apikey", authUser);
check("MAIL FROM used the bare address", mailFrom.includes("<no-reply@example.com>"), mailFrom);
check("RCPT TO used the recipient", rcptTo.includes("<someone@example.com>"), rcptTo);
check("message body was transmitted", received.includes("Body line"), received.slice(0, 60));
check("subject header present (RFC 2047 for unicode)", /Subject: =\?UTF-8\?B\?/.test(received));
check("multipart alternative built", received.includes("multipart/alternative"));
check("leading dot was stuffed", received.includes("..dotstuffed"));

server.close();
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
