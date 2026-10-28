import "dotenv/config";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";

function getEnv(key: string, fallback: string = ""): string {
  return process.env[key]?.trim() || fallback;
}

function getEnvInt(key: string, fallback: number): number {
  const val = process.env[key];
  if (!val) return fallback;
  const parsed = parseInt(val, 10);
  if (!Number.isFinite(parsed)) return fallback;
  // A port must be usable. Without this check a typo like PORT=-5 surfaces much
  // later as an opaque listen() failure.
  if (key === "PORT" && (parsed < 1 || parsed > 65535)) {
    console.warn(`[config] Ignoring out-of-range ${key}=${val}; using ${fallback}`);
    return fallback;
  }
  return parsed;
}

// Validate ADMIN_PASSWORD exists
const ADMIN_PASSWORD = getEnv("ADMIN_PASSWORD");
if (!ADMIN_PASSWORD) {
  console.error("FATAL: ADMIN_PASSWORD environment variable is required");
  console.error("Set it in .env or pass via environment");
  process.exit(1);
}

const DATA_DIR = getEnv("DATA_DIR", join(homedir(), ".brouter"));

/**
 * Load the credential encryption key, generating and persisting one on first run.
 *
 * A key that changes between restarts silently breaks every stored credential —
 * decryption fails and connections look corrupted. So the generated key is
 * written to disk (DATA_DIR/encryption.key, then .env as a convenience) instead
 * of only being logged.
 */
function loadEncryptionKey(): string {
  const fromEnv = getEnv("ENCRYPTION_KEY");
  if (fromEnv) return fromEnv;

  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const keyFile = join(DATA_DIR, "encryption.key");

  if (existsSync(keyFile)) {
    const stored = readFileSync(keyFile, "utf8").trim();
    if (/^[0-9a-f]{64}$/i.test(stored)) return stored;
    console.warn(`[config] Ignoring malformed key file: ${keyFile}`);
  }

  const generated = randomBytes(32).toString("hex");
  writeFileSync(keyFile, `${generated}\n`, { mode: 0o600 });
  try {
    chmodSync(keyFile, 0o600);
  } catch {
    /* best effort on platforms without POSIX modes */
  }

  // Mirror it into .env so `docker run --env-file` and manual inspection work.
  try {
    const envPath = join(process.cwd(), ".env");
    if (existsSync(envPath)) {
      const contents = readFileSync(envPath, "utf8");
      if (!/^ENCRYPTION_KEY=/m.test(contents)) {
        const prefix = contents.endsWith("\n") || contents.length === 0 ? "" : "\n";
        appendFileSync(envPath, `${prefix}ENCRYPTION_KEY=${generated}\n`);
      }
    }
  } catch (error: any) {
    console.warn(`[config] Could not write ENCRYPTION_KEY to .env: ${error.message}`);
  }

  console.log(`[config] Generated credential encryption key at ${keyFile}`);
  console.log("[config] Keep this file safe — losing it means re-entering every credential.");

  return generated;
}

const ENCRYPTION_KEY = loadEncryptionKey();

export const config = {
  // Server
  HOST: getEnv("HOST", "127.0.0.1"),
  PORT: getEnvInt("PORT", 20180),
  /**
   * Origin the browser reaches this server on, e.g. "https://router.example.com".
   * Only needed behind a reverse proxy or when HOST is a wildcard: it is what the
   * OAuth redirect URI is built from. Empty means "derive it from HOST and PORT".
   */
  PUBLIC_URL: getEnv("PUBLIC_URL"),

  // Security
  ADMIN_PASSWORD,
  ENCRYPTION_KEY,

  // Storage
  DATA_DIR,

  // Logging
  LOG_LEVEL: getEnv("LOG_LEVEL", "info") as "debug" | "info" | "warn" | "error",

  /**
   * Portal social sign-in. Empty when a provider is not configured, in which case
   * the portal simply hides that button — email/password still works. These are
   * public client ids and their paired secrets for an installed web app; the
   * redirect URI is derived from PUBLIC_URL/HOST at request time.
   */
  GOOGLE_CLIENT_ID: getEnv("GOOGLE_CLIENT_ID"),
  GOOGLE_CLIENT_SECRET: getEnv("GOOGLE_CLIENT_SECRET"),
  GITHUB_CLIENT_ID: getEnv("GITHUB_CLIENT_ID"),
  GITHUB_CLIENT_SECRET: getEnv("GITHUB_CLIENT_SECRET"),

  /**
   * Credit granted to a brand-new account, in USD. 0 means no signup bonus. Lets
   * an operator hand out a little free trial credit without a manual top-up.
   */
  SIGNUP_GRANT_USD: Number(getEnv("SIGNUP_GRANT_USD", "0")) || 0,

  // Memory limits
  PROXY_DISPATCHER_MAX: 50, // max cached proxy agents
  DNS_CACHE_TTL_MS: 300_000, // 5 minutes
  REFRESH_LOCK_TIMEOUT_MS: 30_000,
};

// Validate encryption key format
if (!/^[0-9a-f]{64}$/i.test(config.ENCRYPTION_KEY)) {
  console.error("FATAL: ENCRYPTION_KEY must be 64-char hex string (32 bytes)");
  process.exit(1);
}

/**
 * Whether to derive the client IP from `X-Forwarded-For`/`X-Real-IP`.
 *
 * Those headers are attacker-controlled: a client connecting straight to this
 * process can set them to any value. They are only trustworthy when a reverse
 * proxy you run sits in front and overwrites them. So they are honoured only when
 * TRUST_PROXY is on; otherwise the real socket address is used. Wrong trust here
 * is not cosmetic — the referral anti-abuse check de-duplicates on client IP, so a
 * forged header would let one person farm signup rewards.
 */
export function trustProxy(): boolean {
  const raw = process.env.TRUST_PROXY?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * The origin a browser or an API client can actually reach this server on.
 *
 * HOST is a *bind* address and is routinely a wildcard, so it cannot be pasted
 * into a URL: "http://0.0.0.0:20180/v1" is not an endpoint anyone can call, and
 * "http://[::]:20180" even less so. PUBLIC_URL wins when set, which is also what
 * makes this correct behind a reverse proxy on a different origin.
 */
export function publicBaseUrl(): string {
  const explicit = config.PUBLIC_URL.trim().replace(/\/+$/, "");
  if (explicit) return explicit;

  const host =
    config.HOST === "0.0.0.0" || config.HOST === "::" || config.HOST === ""
      ? "127.0.0.1"
      : config.HOST;
  // A bare IPv6 literal needs brackets inside a URL.
  const hostPart = host.includes(":") ? `[${host}]` : host;
  return `http://${hostPart}:${config.PORT}`;
}
