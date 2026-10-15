/**
 * Stateless session tokens for the portal, on Node builtins only — a small JWT.
 *
 * Format is the JWT-compatible `base64url(header).base64url(payload).base64url(sig)`,
 * with `sig = HMAC-SHA256(header.payload, secret)`. Stateless on purpose: the
 * portal has no session table to consult on every request, and a token carries
 * its own `userId`, `role` and expiry. That is the right trade for an API
 * backend — the cost is that a token cannot be revoked before it expires, which
 * is why the lifetime is short and a `ver` claim is included so a future
 * "sign out everywhere" can invalidate a whole user's tokens by bumping a stored
 * version. (Not enforced in v1; the claim is reserved so adding it needs no token
 * format change.)
 *
 * The signing secret is derived from `config.ENCRYPTION_KEY` (or an explicit
 * `PORTAL_JWT_SECRET`) so there is no new key to manage or lose: the same
 * one-file backup that protects stored credentials protects sessions.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import type { User, UserRole } from "../types.js";

/** Session lifetime. Short because the token cannot be revoked before it lapses. */
const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

/**
 * Derived from ENCRYPTION_KEY rather than being its own secret, but namespaced
 * through a distinct HMAC so a portal token can never be confused with any other
 * use of the key. An explicit PORTAL_JWT_SECRET wins when set.
 */
const SIGNING_SECRET = (() => {
  const explicit = process.env.PORTAL_JWT_SECRET?.trim();
  if (explicit) return explicit;
  return createHmac("sha256", config.ENCRYPTION_KEY).update("brouter:portal:jwt:v1").digest("hex");
})();

interface TokenPayload {
  /** Subject: the user id. */
  sub: string;
  role: UserRole;
  /** Token version, reserved for a future revoke-all. */
  ver: number;
  /** Issued-at and expiry, seconds since epoch. */
  iat: number;
  exp: number;
}

function b64urlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function sign(data: string): string {
  return createHmac("sha256", SIGNING_SECRET).update(data).digest("base64url");
}

const HEADER = b64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));

/** Mint a signed session token for a user. */
export function issueToken(user: Pick<User, "id" | "role">): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: TokenPayload = {
    sub: user.id,
    role: user.role,
    ver: 1,
    iat: now,
    exp: now + TOKEN_TTL_SECONDS,
  };
  const body = `${HEADER}.${b64urlEncode(JSON.stringify(payload))}`;
  return `${body}.${sign(body)}`;
}

export interface VerifiedSession {
  userId: string;
  role: UserRole;
}

/** How long a download link stays good. Long enough to click, short enough to forget. */
const DOWNLOAD_TTL_SECONDS = 120;

/**
 * A one-shot token for a file download.
 *
 * A CSV export is triggered by a plain browser navigation, so the client cannot
 * set an `Authorization` header — and putting the *session* token in a query
 * string would leak a seven-day credential into browser history, the address
 * bar, and any proxy log along the way. This mints a separate credential that
 * is valid for two minutes and only opens the download route, so an intercepted
 * URL is worth far less.
 *
 * The `typ` claim keeps the two token kinds from being interchangeable: a
 * download token presented as a session (or the reverse) fails verification,
 * with no shared-secret juggling.
 */
export function issueDownloadToken(user: Pick<User, "id">): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: user.id, typ: "download", iat: now, exp: now + DOWNLOAD_TTL_SECONDS };
  const body = `${HEADER}.${b64urlEncode(JSON.stringify(payload))}`;
  return `${body}.${sign(body)}`;
}

/** Verify a download token. Null for anything wrong, including a session token. */
export function verifyDownloadToken(token: string): { userId: string } | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [header, payload, signature] = parts;
  const expected = sign(`${header}.${payload}`);
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return null;

  let parsed: { sub?: unknown; typ?: unknown; exp?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (parsed.typ !== "download") return null;
  if (typeof parsed.sub !== "string" || !parsed.sub) return null;
  if (typeof parsed.exp !== "number" || parsed.exp <= Math.floor(Date.now() / 1000)) return null;
  return { userId: parsed.sub };
}

/**
 * Verify a token's signature and expiry.
 *
 * Returns the session, or null for anything wrong — a bad shape, a signature
 * that does not match, or an expired token. The signature is compared
 * timing-safely, and only after that is the payload trusted enough to parse.
 */
export function verifyToken(token: string): VerifiedSession | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [header, payload, signature] = parts;
  const expected = sign(`${header}.${payload}`);

  // timingSafeEqual throws on a length mismatch, so guard it.
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return null;

  let parsed: TokenPayload;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (typeof parsed.sub !== "string" || !parsed.sub) return null;
  if (typeof parsed.exp !== "number" || parsed.exp <= Math.floor(Date.now() / 1000)) return null;

  const role: UserRole = parsed.role === "admin" ? "admin" : "user";
  return { userId: parsed.sub, role };
}
