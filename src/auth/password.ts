/**
 * Password hashing for portal accounts, on Node builtins only.
 *
 * `crypto.scrypt` is a deliberately slow, memory-hard KDF — the right tool for a
 * password at rest, where the whole point is that a stolen hash is expensive to
 * brute-force. A random per-password salt means two users who pick the same
 * password get different hashes, so a precomputed table is useless. The verify
 * path is timing-safe so a wrong guess cannot be walked out byte by byte.
 *
 * Stored form is `salt:hash`, both hex — self-describing, so a future cost bump
 * can be detected and the record re-hashed on next login without a migration.
 */
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);

const SALT_BYTES = 16;
const KEY_BYTES = 64;

/** Hash a plaintext password. Returns the `salt:hash` string to store. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = (await scryptAsync(password, salt, KEY_BYTES)) as Buffer;
  return `${salt.toString("hex")}:${derived.toString("hex")}`;
}

/**
 * Check a plaintext password against a stored `salt:hash`.
 *
 * Returns false rather than throwing on a malformed stored value: a corrupt or
 * legacy record should read as "wrong password", never crash the login route.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return false;

  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(saltHex, "hex");
    expected = Buffer.from(hashHex, "hex");
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length !== KEY_BYTES) return false;

  const derived = (await scryptAsync(password, salt, KEY_BYTES)) as Buffer;
  return timingSafeEqual(derived, expected);
}
