/**
 * A minimal SMTP client on Node builtins — no mail dependency.
 *
 * The project keeps to the standard library (see the OAuth/session code), and a
 * transactional-email needs only a small slice of SMTP: connect, optional
 * STARTTLS, AUTH LOGIN, one MAIL FROM / RCPT TO / DATA. This implements exactly
 * that, enough to talk to Gmail, a provider relay (SendGrid/Mailgun/Postmark
 * SMTP), or a self-hosted server.
 *
 * Two modes: implicit TLS (port 465, `secure: true`) opens a TLS socket
 * directly; STARTTLS (port 587/25) opens plaintext then upgrades. Auth is
 * AUTH LOGIN, which every relay supports.
 */
import { createConnection, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

export interface SmtpConfig {
  host: string;
  port: number;
  /** true = implicit TLS (465); false = plaintext + STARTTLS (587/25). */
  secure: boolean;
  user: string;
  pass: string;
}

export interface Mail {
  from: string;
  to: string;
  subject: string;
  /** Plain-text body. An HTML alternative is sent alongside when `html` is set. */
  text: string;
  html?: string;
}

type AnySocket = Socket | TLSSocket;

/**
 * Read one SMTP reply (which may span several `250-...` lines ending in
 * `250 ...`), and check its code. Rejects on a code outside `expected`.
 */
function readReply(socket: AnySocket, expected: number[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      // A complete reply ends with "<code><space>...\r\n"; continuation lines
      // use "<code>-...". Wait until the last line has a space after the code.
      const lines = buffer.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1];
      if (!last || !/^\d{3}[ ]/.test(last)) return; // more to come
      cleanup();
      const code = Number(last.slice(0, 3));
      if (expected.includes(code)) resolve(buffer);
      else reject(new Error(`SMTP ${code}: ${last.slice(4).trim() || buffer.trim()}`));
    };
    const onError = (err: Error) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error("SMTP connection closed early")); };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function send(socket: AnySocket, line: string): void {
  socket.write(line + "\r\n");
}

function tlsUpgrade(socket: Socket, host: string): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = tlsConnect({ socket, servername: host }, () => resolve(secure));
    secure.once("error", reject);
  });
}

/**
 * Send one message. Resolves when the server has accepted it (250 after the
 * final `.`), rejects with the server's own error text otherwise.
 *
 * A single AbortSignal-style timeout is applied across the whole exchange, so a
 * relay that stops answering mid-conversation cannot hang the request forever.
 */
export async function sendMail(config: SmtpConfig, mail: Mail, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const withTimeout = <T>(p: Promise<T>): Promise<T> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new Error("SMTP timed out"));
    return Promise.race([
      p,
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error("SMTP timed out")), remaining)),
    ]);
  };

  let socket: AnySocket = await withTimeout(
    new Promise<AnySocket>((resolve, reject) => {
      const s = config.secure
        ? tlsConnect({ host: config.host, port: config.port, servername: config.host }, () => resolve(s))
        : createConnection({ host: config.host, port: config.port }, () => resolve(s));
      s.once("error", reject);
    })
  );

  try {
    await withTimeout(readReply(socket, [220]));

    const clientName = "brouter";
    send(socket, `EHLO ${clientName}`);
    const ehlo = await withTimeout(readReply(socket, [250]));

    // STARTTLS upgrade for a plaintext connection that advertises it.
    if (!config.secure && /STARTTLS/i.test(ehlo)) {
      send(socket, "STARTTLS");
      await withTimeout(readReply(socket, [220]));
      socket = await withTimeout(tlsUpgrade(socket as Socket, config.host));
      send(socket, `EHLO ${clientName}`);
      await withTimeout(readReply(socket, [250]));
    }

    // AUTH LOGIN: base64(user), then base64(pass). Skipped when no user is set
    // (a local relay that accepts unauthenticated mail).
    if (config.user) {
      send(socket, "AUTH LOGIN");
      await withTimeout(readReply(socket, [334]));
      send(socket, Buffer.from(config.user).toString("base64"));
      await withTimeout(readReply(socket, [334]));
      send(socket, Buffer.from(config.pass).toString("base64"));
      await withTimeout(readReply(socket, [235]));
    }

    const fromAddr = extractAddress(mail.from);
    send(socket, `MAIL FROM:<${fromAddr}>`);
    await withTimeout(readReply(socket, [250]));
    send(socket, `RCPT TO:<${extractAddress(mail.to)}>`);
    await withTimeout(readReply(socket, [250, 251]));
    send(socket, "DATA");
    await withTimeout(readReply(socket, [354]));

    socket.write(buildMessage(mail));
    await withTimeout(readReply(socket, [250]));

    send(socket, "QUIT");
    // A relay may close before we read the 221; that is fine, the mail is queued.
    await withTimeout(readReply(socket, [221])).catch(() => {});
  } finally {
    socket.end();
    socket.destroy();
  }
}

/** Pull the bare address out of a "Name <addr@host>" header value. */
function extractAddress(value: string): string {
  const match = value.match(/<([^>]+)>/);
  return (match ? match[1] : value).trim();
}

/** Build an RFC 5322 message, multipart/alternative when an HTML body is given. */
function buildMessage(mail: Mail): string {
  const date = new Date().toUTCString();
  const headers = [
    `From: ${encodeAddress(mail.from)}`,
    `To: ${encodeAddress(mail.to)}`,
    `Subject: ${encodeHeader(mail.subject)}`,
    `Date: ${date}`,
    "MIME-Version: 1.0",
  ];

  if (mail.html) {
    const boundary = `=_brouter_${Math.random().toString(36).slice(2)}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const body =
      `--${boundary}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Transfer-Encoding: 8bit\r\n\r\n` +
      `${dotStuff(mail.text)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: text/html; charset=utf-8\r\n` +
      `Content-Transfer-Encoding: 8bit\r\n\r\n` +
      `${dotStuff(mail.html)}\r\n` +
      `--${boundary}--\r\n`;
    return `${headers.join("\r\n")}\r\n\r\n${body}.\r\n`;
  }

  headers.push("Content-Type: text/plain; charset=utf-8");
  return `${headers.join("\r\n")}\r\n\r\n${dotStuff(mail.text)}\r\n.\r\n`;
}

/** RFC 5321 dot-stuffing: a line that is just "." would end DATA early. */
function dotStuff(body: string): string {
  return body.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
}

/**
 * Encode the display-name half of an address header as an RFC 2047 word when it
 * has non-ASCII characters. A brand name with accents or a CJK/Vietnamese name
 * in "From: Lbrouter <a@b>" must not go out as raw UTF-8 in a header: a strict
 * relay rejects it, and a lenient one garbles it. The address itself is always
 * ASCII and is left alone.
 */
function encodeAddress(value: string): string {
  const match = value.match(/^\s*"?([^"<]*?)"?\s*(<[^>]+>)\s*$/);
  if (!match) return value;
  const name = match[1];
  if (!name || /^[\x00-\x7F]*$/.test(name)) return value;
  return `${encodeHeader(name)} ${match[2]}`;
}

/** Encode a non-ASCII header value as an RFC 2047 word so accents survive. */
function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}
