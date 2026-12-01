/**
 * Store layer for the multi-tenant portal: users, social identities, the credit
 * wallet + ledger, and the public combo catalogue.
 *
 * Kept apart from `repos.ts` so that file stays focused on the router's own
 * config (connections, combos, proxies, keys, usage). This module imports the
 * low-level bits it needs from `repos.ts`/`db.ts` and installs the billing hook
 * `logUsage` calls, but nothing in `repos.ts` imports back into here — the one
 * link is the runtime hook, registered by `installBilling()`.
 *
 * All money is micro-USD integers (1 USD = 1_000_000). Every balance change goes
 * through {@link adjustWallet}, which writes a `credit_transactions` row in the
 * same transaction — so the ledger is always the sum of truth, and the online
 * top-up path (`creditPaymentOrder`) is just another caller of it.
 */
import { randomBytes } from "node:crypto";
import { getDb } from "./db.js";
import { stmt } from "./stmtCache.js";
import { canonicalEmail, sameMailbox } from "../auth/emailCanonical.js";
import { getApiKeyById, setChargeUsageHook, addApiKeySpend } from "./repos.js";
import { RateLimiter } from "../net/rateLimiter.js";
import { resolvedReferral, getSettings } from "../settings.js";
import type {
  User,
  UserRole,
  OAuthProviderId,
  Wallet,
  CreditTransaction,
  CreditTxType,
  CatalogEntry,
  CatalogAccess,
  CatalogVisibility,
} from "../types.js";

const MICROS_PER_USD = 1_000_000;
const TOKENS_PER_MILLION = 1_000_000;

// ────────────────────────────────────────────────────────────────────────────────
// Users
// ────────────────────────────────────────────────────────────────────────────────

function rowToUser(row: any): User {
  return {
    id: row.id,
    email: row.email ?? null,
    displayName: row.displayName ?? "",
    role: row.role === "admin" ? "admin" : "user",
    emailVerified: row.emailVerified === 1,
    disabled: row.disabled === 1,
    hasPassword: Boolean(row.passwordHash),
    referralCode: row.referralCode ?? null,
    referredBy: row.referredBy ?? null,
    lowBalanceThresholdMicros: row.lowBalanceThresholdMicros ?? null,
    lowBalanceNotifiedAt: row.lowBalanceNotifiedAt ?? null,
    locale: row.locale ?? null,
    giftTokensGranted: row.giftTokensGranted ?? 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getUserById(id: string): User | null {
  const row = getDb().prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
  return row ? rowToUser(row) : null;
}

export function getUserByEmail(email: string): User | null {
  const row = getDb()
    .prepare("SELECT * FROM users WHERE email = ?")
    .get(email.trim().toLowerCase()) as any;
  return row ? rowToUser(row) : null;
}

/**
 * The account whose email is the *same mailbox* as `email` — matching `+tag`
 * sub-addresses and (for Gmail) dotted aliases to the account that already
 * holds the base address. Returns null when no account (or no account with an
 * email) matches.
 *
 * This is the duplicate check the register and social-signup paths use, so one
 * inbox cannot mint many accounts by varying a `+tag`. It prefers a row whose
 * canonical key is stored; a row created before migration 039 has a null key
 * until {@link backfillCanonicalEmails} has run, so a miss falls back to
 * comparing against every stored address (rare, and only for legacy rows).
 */
export function getUserByCanonicalEmail(email: string): User | null {
  const key = canonicalEmail(email);
  if (!key) return null;
  const direct = getDb()
    .prepare("SELECT * FROM users WHERE emailCanonical = ? LIMIT 1")
    .get(key) as any;
  if (direct) return rowToUser(direct);

  // Legacy rows predate the canonical column: compare in TS against the rest.
  for (const u of getAllUsers()) {
    if (u.email && sameMailbox(u.email, email)) return u;
  }
  return null;
}

/** The stored `salt:hash`, or null for an OAuth-only account. Never leaves this layer. */
export function getPasswordHash(userId: string): string | null {
  const row = getDb().prepare("SELECT passwordHash FROM users WHERE id = ?").get(userId) as any;
  return row?.passwordHash ?? null;
}

// ────────────────────────────────────────────────────────────────────────────────
// Referral codes + rewards
// ────────────────────────────────────────────────────────────────────────────────

/** Look a user up by their shareable referral code (case-insensitive). */
export function getUserByReferralCode(code: string): User | null {
  const trimmed = code.trim().toUpperCase();
  if (!trimmed) return null;
  const row = getDb().prepare("SELECT * FROM users WHERE referralCode = ?").get(trimmed) as any;
  return row ? rowToUser(row) : null;
}

/**
 * Record which account referred this one. Set once and never overwritten — the
 * relationship is immutable, so a second call (or a self-referral) is a no-op.
 */
export function setReferredBy(refereeId: string, referrerId: string): void {
  if (refereeId === referrerId) return;
  const referee = getUserById(refereeId);
  if (!referee || referee.referredBy) return;
  getDb()
    .prepare("UPDATE users SET referredBy = ?, updatedAt = ? WHERE id = ? AND referredBy IS NULL")
    .run(referrerId, new Date().toISOString(), refereeId);
}

/** A short, unambiguous code — no 0/O/1/I — random enough to be unguessable. */
function generateReferralCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  const bytes = randomBytes(8);
  for (let i = 0; i < 8; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

/**
 * Return a user's referral code, minting and persisting one on first need.
 *
 * Codes are assigned lazily rather than in `createUser`, so accounts that predate
 * the program get one the first time they open the Referrals view — no backfill
 * migration required. The unique index makes a rare collision a constraint error;
 * a handful of retries makes that effectively impossible.
 */
export function ensureReferralCode(userId: string): string {
  const existing = getUserById(userId);
  if (!existing) throw new Error("User not found");
  if (existing.referralCode) return existing.referralCode;

  const db = getDb();
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateReferralCode();
    try {
      stmt("UPDATE users SET referralCode = ?, updatedAt = ? WHERE id = ?").run(
        code,
        new Date().toISOString(),
        userId
      );
      return code;
    } catch {
      // Unique-index collision — try another code.
    }
  }
  throw new Error("Could not allocate a referral code");
}

export interface ReferralRow {
  id: string;
  referrerId: string;
  refereeId: string;
  referrerRewardMicros: number;
  refereeRewardMicros: number;
  /** False when the referral was recorded but paid nothing (a duplicate IP). */
  rewarded: boolean;
  createdAt: string;
}

/**
 * Record that `refereeId` was referred by `referrerId`, granting each side its
 * reward through the wallet ledger.
 *
 * Guards, in order: the program must be on; a referee is referred at most once
 * (the UNIQUE constraint on refereeId backs this, and it is checked first for a
 * clean no-op); and self-referral is impossible.
 *
 * **IP de-duplication (anti-abuse):** when a `signupIp` is known and this
 * referrer already has a referral recorded from the *same* IP, the new referral
 * is still recorded — so the referrer sees the attempt — but marked `rewarded=0`
 * and pays nothing to either side. This stops one person farming rewards by
 * signing up repeatedly from the same machine. An unknown IP (no forwarded
 * header) skips the check rather than blocking a genuine referral.
 *
 * Rewards are read from settings at grant time and frozen into the row, so a
 * later rate change does not rewrite history. Wrapped in a transaction so the
 * row and both credits commit together.
 */
export function recordReferral(
  referrerId: string,
  refereeId: string,
  signupIp?: string | null
): ReferralRow | null {
  if (!referrerId || !refereeId || referrerId === refereeId) return null;
  const referral = resolvedReferral();
  if (!referral.enabled) return null;

  const db = getDb();
  const already = stmt("SELECT 1 FROM referrals WHERE refereeId = ?").get(refereeId);
  if (already) return null;
  if (!getUserById(referrerId) || !getUserById(refereeId)) return null;

  const ip = typeof signupIp === "string" && signupIp.trim() ? signupIp.trim() : null;
  // A prior referral from this referrer at the same IP means "pay nothing".
  const duplicateIp = ip
    ? Boolean(stmt("SELECT 1 FROM referrals WHERE referrerId = ? AND signupIp = ?").get(referrerId, ip))
    : false;
  const rewarded = !duplicateIp;

  const referrerRewardMicros = rewarded ? usdToMicros(referral.referrerRewardUsd) : 0;
  const refereeRewardMicros = rewarded ? usdToMicros(referral.refereeRewardUsd) : 0;
  const id = randomBytes(8).toString("hex");
  const now = new Date().toISOString();

  const run = db.transaction(() => {
    stmt(`
      INSERT INTO referrals (id, referrerId, refereeId, referrerRewardMicros, refereeRewardMicros, signupIp, rewarded, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, referrerId, refereeId, referrerRewardMicros, refereeRewardMicros, ip, rewarded ? 1 : 0, now);
    if (referrerRewardMicros > 0) {
      adjustWallet(referrerId, referrerRewardMicros, "adjustment", `referral:${refereeId}`);
    }
    if (refereeRewardMicros > 0) {
      adjustWallet(refereeId, refereeRewardMicros, "adjustment", `referral-bonus:${referrerId}`);
    }
  });
  run();

  return {
    id, referrerId, refereeId, referrerRewardMicros, refereeRewardMicros, rewarded, createdAt: now,
  };
}

export interface ReferralStats {
  code: string;
  count: number;
  earnedMicros: number;
  invitees: Array<{ displayName: string; email: string | null; createdAt: string; rewardMicros: number; rewarded: boolean }>;
}

/** A user's referral summary: their code, how many they've referred, and earnings. */
export function getReferralStats(userId: string): ReferralStats {
  const code = ensureReferralCode(userId);
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT r.referrerRewardMicros AS rewardMicros, r.rewarded AS rewarded, r.createdAt AS createdAt,
             u.displayName AS displayName, u.email AS email
      FROM referrals r JOIN users u ON u.id = r.refereeId
      WHERE r.referrerId = ? ORDER BY r.createdAt DESC
    `)
    .all(userId) as any[];

  return {
    code,
    // Only rewarded referrals count toward the headline "friends joined" figure;
    // a duplicate-IP attempt is still listed but flagged, so the number matches
    // what was actually paid.
    count: rows.filter((r) => r.rewarded !== 0).length,
    earnedMicros: rows.reduce((s, r) => s + (r.rewardMicros || 0), 0),
    invitees: rows.map((r) => ({
      // Only a first name / masked email is shown, so a referrer cannot harvest
      // full addresses of people they referred.
      displayName: r.displayName || "New user",
      email: maskEmail(r.email),
      createdAt: r.createdAt,
      rewardMicros: r.rewardMicros || 0,
      rewarded: r.rewarded !== 0,
    })),
  };
}

/** "ada@example.com" → "ad•••@example.com". Enough to recognise, not to harvest. */
function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const [local, domain] = email.split("@");
  if (!domain) return null;
  const head = local.slice(0, 2);
  return `${head}${"•".repeat(Math.max(1, local.length - 2))}@${domain}`;
}

export interface NewUser {
  email?: string | null;
  /** Pre-hashed `salt:hash` from `hashPassword`, or null for OAuth-only. */
  passwordHash?: string | null;
  displayName?: string;
  role?: UserRole;
  emailVerified?: boolean;
  /** UI language ("en" | "zh"); null leaves it unchosen. */
  locale?: string | null;
}

export function createUser(data: NewUser): User {
  const db = getDb();
  const now = new Date().toISOString();
  const id = randomBytes(8).toString("hex");
  const email = data.email ? data.email.trim().toLowerCase() : null;

  stmt(`
    INSERT INTO users (id, email, emailCanonical, passwordHash, passwordSalt, displayName, role, emailVerified, disabled, locale, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 0, ?, ?, ?)
  `).run(
    id,
    email,
    canonicalEmail(email),
    data.passwordHash ?? null,
    data.displayName?.trim() || (email ? email.split("@")[0] : "User"),
    data.role === "admin" ? "admin" : "user",
    data.emailVerified ? 1 : 0,
    data.locale ?? null,
    now,
    now
  );

  // Every user gets a wallet row up front, so a balance read never has to cope
  // with its absence.
  stmt("INSERT OR IGNORE INTO wallets (userId, balanceMicros, updatedAt) VALUES (?, 0, ?)").run(id, now);

  return getUserById(id)!;
}

export function updateUser(
  id: string,
  patch: Partial<{
    displayName: string;
    role: UserRole;
    disabled: boolean;
    passwordHash: string | null;
    emailVerified: boolean;
    lowBalanceThresholdMicros: number | null;
    lowBalanceNotifiedAt: string | null;
    locale: string | null;
  }>
): User | null {
  const existing = getUserById(id);
  if (!existing) return null;
  const db = getDb();
  const now = new Date().toISOString();

  const sets: string[] = [];
  const vals: any[] = [];
  if (typeof patch.displayName === "string") { sets.push("displayName = ?"); vals.push(patch.displayName.trim()); }
  if (patch.role) { sets.push("role = ?"); vals.push(patch.role === "admin" ? "admin" : "user"); }
  if (typeof patch.disabled === "boolean") { sets.push("disabled = ?"); vals.push(patch.disabled ? 1 : 0); }
  if (patch.passwordHash !== undefined) { sets.push("passwordHash = ?"); vals.push(patch.passwordHash); }
  if (typeof patch.emailVerified === "boolean") { sets.push("emailVerified = ?"); vals.push(patch.emailVerified ? 1 : 0); }
  if ("lowBalanceThresholdMicros" in patch) { sets.push("lowBalanceThresholdMicros = ?"); vals.push(patch.lowBalanceThresholdMicros ?? null); }
  if ("lowBalanceNotifiedAt" in patch) { sets.push("lowBalanceNotifiedAt = ?"); vals.push(patch.lowBalanceNotifiedAt ?? null); }
  if ("locale" in patch) { sets.push("locale = ?"); vals.push(patch.locale ?? null); }

  if (sets.length === 0) return existing;
  sets.push("updatedAt = ?");
  vals.push(now, id);
  stmt(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  return getUserById(id);
}

export function getAllUsers(): User[] {
  const rows = getDb().prepare("SELECT * FROM users ORDER BY createdAt DESC").all() as any[];
  return rows.map(rowToUser);
}

/** How many admin accounts exist, so the last one cannot be demoted or disabled. */
export function countAdmins(): number {
  const row = getDb().prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0").get() as any;
  return row?.n ?? 0;
}

// ────────────────────────────────────────────────────────────────────────────────
// Sign-up IP tracking (the durable per-IP daily cap on registration)
// ────────────────────────────────────────────────────────────────────────────────

/** Record that `userId` signed up from `ip` at `at` (defaults to now). */
export function recordSignupIp(ip: string, userId: string, at: string = new Date().toISOString()): void {
  if (!ip) return;
  getDb()
    .prepare("INSERT INTO signup_ips (id, ip, userId, createdAt) VALUES (?, ?, ?, ?)")
    .run(randomBytes(8).toString("hex"), ip, userId, at);
}

/** How many accounts were created from `ip` at or after `sinceIso`. */
export function countSignupsFromIp(ip: string, sinceIso: string): number {
  if (!ip) return 0;
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM signup_ips WHERE ip = ? AND createdAt >= ?")
    .get(ip, sinceIso) as any;
  return row?.n ?? 0;
}

/**
 * Whether `ip` has already created `max` accounts in the last 24 hours. A null
 * `max` (the operator's "unlimited") always allows. An empty IP — a harness with
 * no socket — is never capped, matching the in-memory limiter's behaviour.
 */
export function signupIpBlocked(ip: string | null, max: number | null): boolean {
  if (!ip || max === null) return false;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  return countSignupsFromIp(ip, since) >= max;
}

/** Drop sign-up IP rows older than the rolling window, so the table stays small. */
export function pruneSignupIps(olderThanIso: string): void {
  getDb().prepare("DELETE FROM signup_ips WHERE createdAt < ?").run(olderThanIso);
}

/**
 * Fill `emailCanonical` for accounts that predate migration 039.
 *
 * The canonicaliser lives in TypeScript (see `auth/emailCanonical.ts`), so the
 * migration could not compute this in SQL without duplicating — and risking a
 * drift from — the rule. This runs once on open, touches only null-keyed rows,
 * and is a no-op after the first pass. Idempotent and cheap: a straight scan of
 * the users table, which is small next to usage.
 */
export function backfillCanonicalEmails(): void {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, email FROM users WHERE emailCanonical IS NULL AND email IS NOT NULL")
    .all() as Array<{ id: string; email: string }>;
  if (!rows.length) return;
  const upd = db.prepare("UPDATE users SET emailCanonical = ? WHERE id = ?");
  const tx = db.transaction(() => {
    for (const r of rows) upd.run(canonicalEmail(r.email), r.id);
  });
  tx();
}

/**
 * Delete an account and everything keyed to it, in one transaction.
 *
 * The schema has no foreign keys (see db.ts), so nothing cascades: every table
 * that carries a `userId` must be cleared by hand, or a later read joins a
 * ghost. `referrals` is the subtle one — it holds the user in *two* roles, as
 * the referrer and as the referee — so both columns are cleaned.
 *
 * Returns false when the id names no account. The last admin is protected: a
 * caller that would delete the only remaining administrator gets false, so a
 * bulk purge can never lock the operator out.
 */
export function deleteUserEverywhere(userId: string): boolean {
  const db = getDb();
  const user = getUserById(userId);
  if (!user) return false;
  if (user.role === "admin" && countAdmins() <= 1) return false;

  const tx = db.transaction(() => {
    // Every table with a `userId` column, cleared before the account itself.
    for (const table of [
      "api_keys",
      "credit_transactions",
      "user_oauth",
      "email_tokens",
      "payment_orders",
      "gift_redemptions",
      "reward_events",
      "topup_requests",
      "signup_ips",
    ]) {
      stmt(`DELETE FROM ${table} WHERE userId = ?`).run(userId);
    }
    stmt("DELETE FROM referrals WHERE refereeId = ? OR referrerId = ?").run(userId, userId);
    stmt("DELETE FROM wallets WHERE userId = ?").run(userId);
    stmt("DELETE FROM users WHERE id = ?").run(userId);
  });
  tx();
  return true;
}

// ────────────────────────────────────────────────────────────────────────────────
// OAuth identities
// ────────────────────────────────────────────────────────────────────────────────

/**
 * The account already linked to a social identity, or null.
 *
 * Used to tell an ordinary social *sign-in* from a *sign-up* — so a closed
 * registration can still let existing users back in.
 */
export function getUserByOAuth(provider: OAuthProviderId, providerUserId: string): User | null {
  const row = getDb()
    .prepare("SELECT userId FROM user_oauth WHERE provider = ? AND providerUserId = ?")
    .get(provider, providerUserId) as any;
  return row ? getUserById(row.userId) : null;
}

/**
 * Find the user behind a social identity, or link/create one.
 *
 * Order matters: an existing link wins; otherwise, if the social email matches a
 * known account, link to it (so a user who signed up by email can also sign in
 * with Google on the same address); otherwise create a fresh account. The new
 * account is created email-verified — the provider already verified it.
 */
/**
 * Resolve the account behind a social login, creating one if needed.
 *
 * The provider's email is trusted only when it is verified:
 *  - an unverified email never auto-links an OAuth identity to a *different*
 *    existing account (that would be an account-takeover: a provider letting a
 *    user set an arbitrary address could hijack the real owner's account), and
 *  - an unverified email is not stored on a new account (it would collide with —
 *    and reveal the existence of — a real account at that address), so the
 *    account is created with a null email.
 *
 * `created` is true only when this call made a brand-new account, so the caller
 * grants signup credit and referral rewards to fresh sign-ups alone.
 */
export function findOrCreateOAuthUser(
  provider: OAuthProviderId,
  providerUserId: string,
  email: string | null,
  displayName: string,
  emailVerified = true
): { user: User; created: boolean } {
  const db = getDb();
  const trustedEmail = emailVerified ? email : null;

  const link = db
    .prepare("SELECT userId FROM user_oauth WHERE provider = ? AND providerUserId = ?")
    .get(provider, providerUserId) as any;
  if (link) {
    const user = getUserById(link.userId);
    if (user) return { user, created: false };
  }

  let user = trustedEmail ? getUserByCanonicalEmail(trustedEmail) : null;
  const created = !user;
  if (!user) {
    user = createUser({ email: trustedEmail, displayName, emailVerified: true });
  }

  stmt(`
    INSERT OR IGNORE INTO user_oauth (provider, providerUserId, userId, email, createdAt)
    VALUES (?, ?, ?, ?, ?)
  `).run(provider, providerUserId, user.id, trustedEmail ? trustedEmail.trim().toLowerCase() : null, new Date().toISOString());

  return { user, created };
}

// ────────────────────────────────────────────────────────────────────────────────
// Wallet + ledger
// ────────────────────────────────────────────────────────────────────────────────

export interface CreditBreakdown {
  signupEverMicros: number;
  referralEverMicros: number;
  addFundsEverMicros: number;
  signupRemainingMicros: number;
  referralRemainingMicros: number;
  addFundsRemainingMicros: number;
}

/**
 * Where an account's credit came from, for the admin users list.
 *
 * Two honest measures, because one number cannot answer both questions a credit
 * column invites:
 *  - `*EverMicros`: everything each source has credited over the account's life
 *    (signup bonus, referral payouts, add-funds/admin top-ups). Stable and never
 *    negative — "how much has this source ever given them".
 *  - `*RemainingMicros`: each source's share of the *current* balance. Debits are
 *    spread across the sources holding credit in proportion to their balances at
 *    the time (money spent pooled), and the three shares are reconciled to sum to
 *    exactly the wallet balance — the one invariant an operator will check.
 *
 * A manual positive adjustment with a referral ref counts as referral; any other
 * positive non-signup credit (admin add-credit, gateway top-up) is "add funds".
 */
export function getCreditBreakdown(userId: string): CreditBreakdown {
  const rows = getDb()
    .prepare(
      "SELECT amountMicros, type, ref FROM credit_transactions WHERE userId = ? ORDER BY createdAt ASC, rowid ASC"
    )
    .all(userId) as Array<{ amountMicros: number; type: string; ref: string | null }>;

  const bucketOf = (type: string, ref: string | null): keyof CreditBuckets => {
    if (type === "signup_grant") return "signup";
    if ((ref || "").startsWith("referral")) return "referral";
    return "addFunds";
  };

  const ever: CreditBuckets = { signup: 0, referral: 0, addFunds: 0 };
  const pool: CreditBuckets = { signup: 0, referral: 0, addFunds: 0 };

  for (const r of rows) {
    const amt = r.amountMicros || 0;
    if (amt > 0) {
      const b = bucketOf(r.type, r.ref);
      ever[b] += amt;
      pool[b] += amt;
    } else if (amt < 0) {
      const total = pool.signup + pool.referral + pool.addFunds;
      if (total <= 0) continue;
      const take = Math.min(-amt, total);
      // Floor the two smaller shares, give the whole rounding remainder to the
      // add-funds bucket; with take <= total none of the shares overshoots.
      const s = Math.floor((take * pool.signup) / total);
      const rf = Math.floor((take * pool.referral) / total);
      const af = take - s - rf;
      pool.signup -= s;
      pool.referral -= rf;
      pool.addFunds -= af;
    }
  }

  pool.signup = Math.max(0, pool.signup);
  pool.referral = Math.max(0, pool.referral);
  pool.addFunds = Math.max(0, pool.addFunds);

  // Reconcile to the wallet's true balance — adjustWallet clamps a debit at zero,
  // so the ledger sum can differ from the balance by a hair, and this keeps the
  // three shares adding up to what the user actually has.
  const balance = getWallet(userId).balanceMicros;
  let diff = balance - (pool.signup + pool.referral + pool.addFunds);
  for (const k of ["addFunds", "referral", "signup"] as Array<keyof CreditBuckets>) {
    if (diff === 0) break;
    const adj = diff > 0 ? diff : Math.max(diff, -pool[k]);
    pool[k] += adj;
    diff -= adj;
  }

  return {
    signupEverMicros: ever.signup,
    referralEverMicros: ever.referral,
    addFundsEverMicros: ever.addFunds,
    signupRemainingMicros: pool.signup,
    referralRemainingMicros: pool.referral,
    addFundsRemainingMicros: pool.addFunds,
  };
}

interface CreditBuckets {
  signup: number;
  referral: number;
  addFunds: number;
}

export function getWallet(userId: string): Wallet {
  const db = getDb();
  const row = stmt("SELECT * FROM wallets WHERE userId = ?").get(userId) as any;
  if (row) return { userId: row.userId, balanceMicros: row.balanceMicros, updatedAt: row.updatedAt };
  // A user always has a wallet, but be defensive for a row that predates its creation.
  const now = new Date().toISOString();
  stmt("INSERT OR IGNORE INTO wallets (userId, balanceMicros, updatedAt) VALUES (?, 0, ?)").run(userId, now);
  return { userId, balanceMicros: 0, updatedAt: now };
}

/**
 * Apply a signed amount to a wallet and record the ledger row atomically.
 *
 * A debit clamps the balance at zero rather than going negative: a request that
 * overshoots the last of the credit costs what is left, and the next one is
 * refused by the gate. Returns the resulting balance. Wrapped in a transaction so
 * the balance and its ledger row can never disagree.
 */
export function adjustWallet(
  userId: string,
  amountMicros: number,
  type: CreditTxType,
  ref: string | null
): number {
  if (!Number.isFinite(amountMicros) || amountMicros === 0) {
    return getWallet(userId).balanceMicros;
  }
  const db = getDb();
  const now = new Date().toISOString();
  const txId = randomBytes(8).toString("hex");

  const run = db.transaction(() => {
    stmt("INSERT OR IGNORE INTO wallets (userId, balanceMicros, updatedAt) VALUES (?, 0, ?)").run(userId, now);
    const current = (stmt("SELECT balanceMicros FROM wallets WHERE userId = ?").get(userId) as any).balanceMicros as number;
    let next = current + Math.round(amountMicros);
    if (next < 0) next = 0;
    stmt("UPDATE wallets SET balanceMicros = ?, updatedAt = ? WHERE userId = ?").run(next, now, userId);
    stmt(`
      INSERT INTO credit_transactions (id, userId, amountMicros, type, ref, balanceAfterMicros, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(txId, userId, Math.round(amountMicros), type, ref, next, now);
    return next;
  });

  const balance = run();
  // After the balance is committed, reconcile the low-balance alert: fire one
  // when it drops below the user's threshold, clear the flag when a top-up lifts
  // it back above. Outside the transaction and best-effort — an email must never
  // roll back a wallet write.
  maybeLowBalanceAlert(userId, balance);
  return balance;
}

// ── Deposit bonus ───────────────────────────────────────────────────────────

/**
 * The operator's deposit-bonus rule, parsed from `paymentDepositBonus`
 * ("pay:bonus"); null when unset or malformed, so a typo simply switches
 * bonuses off rather than crediting a guess.
 */
export function depositBonusRule(): { payMicros: number; bonusMicros: number } | null {
  const m = /^\s*([\d.]+)\s*:\s*([\d.]+)\s*$/.exec(String(getSettings().paymentDepositBonus || ""));
  if (!m) return null;
  const pay = Number(m[1]);
  const bonus = Number(m[2]);
  if (!(pay > 0) || !(bonus > 0)) return null;
  return { payMicros: usdToMicros(pay), bonusMicros: usdToMicros(bonus) };
}

/** The bonus earned by a top-up of `amountMicros` under the rule, or 0 when none is configured. */
export function depositBonusFor(amountMicros: number): number {
  const rule = depositBonusRule();
  if (!rule || amountMicros <= 0) return 0;
  return Math.round((amountMicros * rule.bonusMicros) / rule.payMicros);
}

/**
 * Credit a top-up and any deposit bonus together.
 *
 * The bonus is a separate `bonus` ledger row so the books keep it distinct from
 * money actually paid, but it is offered only against real top-ups — the one
 * entry point every top-up path (paid checkout, approved request, admin credit
 * grant) calls — never against adjustments, refunds or sign-up credit.
 */
export function creditTopupWithBonus(userId: string, amountMicros: number, ref: string): number {
  let balance = adjustWallet(userId, amountMicros, "topup", ref);
  const bonus = depositBonusFor(amountMicros);
  if (bonus > 0) balance = adjustWallet(userId, bonus, "bonus", `bonus:${ref}`);
  return balance;
}

/**
 * Send (or reset) a user's low-balance alert based on their current balance.
 *
 * Fires at most one email per dip: once sent, `lowBalanceNotifiedAt` is stamped
 * and no further alert goes out until a top-up carries the balance back above the
 * threshold, which clears the stamp so a later dip can alert again. A null
 * threshold (opted out) or an unset email is a no-op. Fire-and-forget so a slow
 * relay never blocks the wallet write that triggered it.
 */
export function maybeLowBalanceAlert(userId: string, balanceMicros: number): void {
  const user = getUserById(userId);
  if (!user || !user.email) return;
  const threshold = user.lowBalanceThresholdMicros;
  if (threshold === null || threshold <= 0) return;

  const db = getDb();
  const now = new Date().toISOString();

  if (balanceMicros < threshold) {
    if (user.lowBalanceNotifiedAt) return; // already warned for this dip
    stmt("UPDATE users SET lowBalanceNotifiedAt = ? WHERE id = ?").run(now, userId);
    void lowBalanceMailHook?.(user.email, balanceMicros / MICROS_PER_USD, threshold / MICROS_PER_USD, user.locale);
  } else if (user.lowBalanceNotifiedAt) {
    // Back above the line — arm the alert again for next time.
    stmt("UPDATE users SET lowBalanceNotifiedAt = NULL WHERE id = ?").run(userId);
  }
}

/**
 * The low-balance mail sender, installed by the mailer at startup.
 *
 * A hook rather than a direct import so `userRepos` does not depend on the mailer
 * (which imports settings, which imports repos — keeping the graph acyclic). Null
 * until `installBilling`-style wiring runs; a build with no mailer simply stamps
 * the flag without sending, which is harmless.
 */
type LowBalanceMailHook = (to: string, balanceUsd: number, thresholdUsd: number, locale?: string | null) => Promise<unknown>;
let lowBalanceMailHook: LowBalanceMailHook | null = null;
export function setLowBalanceMailHook(hook: LowBalanceMailHook | null): void {
  lowBalanceMailHook = hook;
}

export function getTransactions(userId: string, limit = 50): CreditTransaction[] {
  const safe = Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.floor(limit)) : 50;
  const rows = getDb()
    .prepare("SELECT * FROM credit_transactions WHERE userId = ? ORDER BY createdAt DESC LIMIT ?")
    .all(userId, safe) as any[];
  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    amountMicros: r.amountMicros,
    type: r.type,
    ref: r.ref ?? null,
    balanceAfterMicros: r.balanceAfterMicros,
    createdAt: r.createdAt,
  }));
}

// ────────────────────────────────────────────────────────────────────────────────
// Combo catalogue
// ────────────────────────────────────────────────────────────────────────────────

function rowToCatalog(row: any): CatalogEntry {
  return {
    comboName: row.comboName,
    title: row.title ?? "",
    description: row.description ?? "",
    visibility: row.visibility === "hidden" ? "hidden" : "public",
    access: row.access === "paid" ? "paid" : "free",
    priceInputPerMTokensMicros: row.priceInputPerMTokensMicros ?? 0,
    priceOutputPerMTokensMicros: row.priceOutputPerMTokensMicros ?? 0,
    // Null, not 0: "unset" means the billing hook applies the upstream
    // convention, while 0 is a deliberate no-charge.
    priceCacheReadPerMTokensMicros:
      row.priceCacheReadPerMTokensMicros === null || row.priceCacheReadPerMTokensMicros === undefined
        ? null
        : row.priceCacheReadPerMTokensMicros,
    priceCacheWritePerMTokensMicros:
      row.priceCacheWritePerMTokensMicros === null || row.priceCacheWritePerMTokensMicros === undefined
        ? null
        : row.priceCacheWritePerMTokensMicros,
    timeBudgetSecs:
      row.timeBudgetSecs === null || row.timeBudgetSecs === undefined ? null : row.timeBudgetSecs,
    idleTimeoutSecs: row.idleTimeoutSecs ?? 60,
    activeTimeSecs: row.activeTimeSecs ?? 0,
    lastBudgetTickAt: row.lastBudgetTickAt ?? null,
    // 0 (the column default) is "no combo-specific limit": the platform default
    // applies. Never null — a missing ceiling is a number, not an absence.
    rpmLimit: Number(row.rpmLimit) || 0,
    tpmLimit: Number(row.tpmLimit) || 0,
    enabled: row.enabled === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getCatalogEntry(comboName: string): CatalogEntry | null {
  const row = getDb().prepare("SELECT * FROM combo_catalog WHERE comboName = ?").get(comboName) as any;
  return row ? rowToCatalog(row) : null;
}

export function getAllCatalog(): CatalogEntry[] {
  const rows = getDb().prepare("SELECT * FROM combo_catalog ORDER BY rowid ASC").all() as any[];
  return rows.map(rowToCatalog);
}

/** The entries a user may see and use: public and enabled. */
export function getPublishedCatalog(): CatalogEntry[] {
  return getAllCatalog().filter((e) => e.enabled && e.visibility === "public");
}

// ────────────────────────────────────────────────────────────────────────────────
// Per-combo rate ceilings
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Per-combo rate counters, fixed 60s windows.
 *
 * RPM is keyed by `<combo>|<apiKeyId>`: the ceiling protects the combo from one
 * app without letting that app's burst starve another, so each key gets its own
 * bucket within the combo. TPM is keyed by combo alone — tokens are the shared
 * upstream resource the limit exists to protect, so it is one budget for every
 * caller.
 *
 * Separate from a key's own RPM limiter so the two independent policies never
 * consume each other's budget.
 */
const comboRpmLimiter = new RateLimiter({ max: 1, windowMs: 60_000, enabled: true });
const comboTpmLimiter = new RateLimiter({ max: 1, windowMs: 60_000, enabled: true });

/**
 * Charge one request against a combo's ceilings, before it is sent upstream.
 *
 * Returns null to proceed, or a refusal the gateway turns into a 429. The combo's
 * own RPM wins; otherwise `rpmFallback` (the platform default a self-service key
 * is created with) applies, so a combo that sets 0 is still governed by the
 * default. TPM has no fallback — it is a per-combo opt-in.
 *
 * RPM is charged per request. TPM is charged with `estimatedTokens` (the request
 * body is the only size known before the response), which refuses a large prompt
 * early instead of after it has spent the upstream quota.
 */
export function checkComboLimits(
  combo: CatalogEntry,
  apiKeyId: string | null,
  estimatedTokens: number,
  rpmFallback: number | null
): { kind: "rpm" | "tpm"; message: string; retryAfter: number } | null {
  const rpm = combo.rpmLimit > 0 ? combo.rpmLimit : rpmFallback;
  if (rpm && rpm > 0) {
    const bucket = comboRpmLimiter.checkWithLimit(`${combo.comboName}|${apiKeyId ?? "anon"}`, rpm);
    if (!bucket.allowed) {
      return {
        kind: "rpm",
        message:
          `Too many requests to @${combo.comboName}: its limit is ${rpm}/min. ` +
          `Slow down and retry in ${bucket.retryAfter}s.`,
        retryAfter: bucket.retryAfter,
      };
    }
  }

  if (combo.tpmLimit > 0) {
    const bucket = comboTpmLimiter.checkWeighted(combo.comboName, combo.tpmLimit, Math.max(0, estimatedTokens));
    if (!bucket.allowed) {
      return {
        kind: "tpm",
        message:
          `Token rate limit reached for @${combo.comboName}: its limit is ` +
          `${combo.tpmLimit.toLocaleString()} tokens/min. Retry in ${bucket.retryAfter}s.`,
        retryAfter: bucket.retryAfter,
      };
    }
  }

  return null;
}

/** Reset every per-combo counter (tests only). */
export function resetComboLimitCounters(): void {
  comboRpmLimiter.reset();
  comboTpmLimiter.reset();
}

export interface CatalogInput {
  title?: string;
  description?: string;
  visibility?: CatalogVisibility;
  access?: CatalogAccess;
  priceInputPerMTokensMicros?: number;
  priceOutputPerMTokensMicros?: number;
  /** `null` clears a stored override back to the upstream convention. */
  priceCacheReadPerMTokensMicros?: number | null;
  priceCacheWritePerMTokensMicros?: number | null;
  /**
   * Active-serving budget in seconds. `undefined` keeps the stored value, a
   * number sets it, and `null` clears it back to unlimited.
   */
  timeBudgetSecs?: number | null;
  /** Idle-tail window per request, seconds. `undefined` keeps the stored value. */
  idleTimeoutSecs?: number;
  /**
   * Per-combo RPM / TPM ceilings. `undefined` keeps the stored value; 0 means
   * "use the platform default" (unlimited for TPM, the default key RPM for RPM).
   */
  rpmLimit?: number;
  tpmLimit?: number;
  enabled?: boolean;
}

function clampMicros(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
}

/**
 * A per-combo rate ceiling: a whole non-negative number, where 0 means "no
 * combo-specific limit" (the platform default applies). Anything unparseable or
 * negative collapses to 0 rather than to a limit that would block everything.
 */
function rateCeiling(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

/**
 * Resolve one cache price for storage: undefined keeps the stored value, null
 * clears the override, a number sets it.
 */
function cachePrice(input: number | null | undefined, stored: number | null): number | null {
  if (input === undefined) return stored;
  if (input === null) return null;
  return clampMicros(input);
}

/** Create or replace a catalogue entry for a combo (admin action). */
export function upsertCatalogEntry(comboName: string, input: CatalogInput): CatalogEntry {
  const db = getDb();
  const now = new Date().toISOString();
  const existing = getCatalogEntry(comboName);

  const entry: CatalogEntry = {
    comboName,
    title: input.title ?? existing?.title ?? comboName,
    description: input.description ?? existing?.description ?? "",
    visibility: input.visibility ?? existing?.visibility ?? "public",
    access: input.access ?? existing?.access ?? "free",
    priceInputPerMTokensMicros:
      input.priceInputPerMTokensMicros !== undefined
        ? clampMicros(input.priceInputPerMTokensMicros)
        : existing?.priceInputPerMTokensMicros ?? 0,
    priceOutputPerMTokensMicros:
      input.priceOutputPerMTokensMicros !== undefined
        ? clampMicros(input.priceOutputPerMTokensMicros)
        : existing?.priceOutputPerMTokensMicros ?? 0,
    // `undefined` keeps whatever is stored; an explicit `null` clears the
    // override back to the upstream convention, and a number sets it. Stored as
    // NULL when unset, which is what makes "convention" distinguishable from a
    // deliberate 0.
    priceCacheReadPerMTokensMicros: cachePrice(input.priceCacheReadPerMTokensMicros, existing?.priceCacheReadPerMTokensMicros ?? null),
    priceCacheWritePerMTokensMicros: cachePrice(input.priceCacheWritePerMTokensMicros, existing?.priceCacheWritePerMTokensMicros ?? null),
    // `undefined` keeps whatever is stored; `null` clears back to unlimited; a
    // number sets it. 0 is normalised to NULL — "no budget", never "instantly
    // exhausted".
    timeBudgetSecs:
      input.timeBudgetSecs === undefined
        ? existing?.timeBudgetSecs ?? null
        : input.timeBudgetSecs === null || input.timeBudgetSecs <= 0
          ? null
          : Math.round(input.timeBudgetSecs),
    idleTimeoutSecs:
      input.idleTimeoutSecs !== undefined && Number.isFinite(input.idleTimeoutSecs)
        ? Math.max(1, Math.round(input.idleTimeoutSecs))
        : existing?.idleTimeoutSecs ?? 60,
    // The accumulator and its tick marker are not editable through the publish
    // form — they only move through tickTimeBudget/resetTimeBudget — so they are
    // carried over untouched.
    activeTimeSecs: existing?.activeTimeSecs ?? 0,
    lastBudgetTickAt: existing?.lastBudgetTickAt ?? null,
    // A rate ceiling is a whole positive count; 0 or a non-number falls back to
    // "no combo-specific limit" rather than a limit of zero (which would block
    // every request).
    rpmLimit: rateCeiling(input.rpmLimit ?? existing?.rpmLimit ?? 0),
    tpmLimit: rateCeiling(input.tpmLimit ?? existing?.tpmLimit ?? 0),
    enabled: input.enabled ?? existing?.enabled ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  stmt(`
    INSERT INTO combo_catalog (
      comboName, title, description, visibility, access,
      priceInputPerMTokensMicros, priceOutputPerMTokensMicros,
      priceCacheReadPerMTokensMicros, priceCacheWritePerMTokensMicros,
      timeBudgetSecs, idleTimeoutSecs, activeTimeSecs, lastBudgetTickAt,
      rpmLimit, tpmLimit,
      enabled, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(comboName) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      visibility = excluded.visibility,
      access = excluded.access,
      priceInputPerMTokensMicros = excluded.priceInputPerMTokensMicros,
      priceOutputPerMTokensMicros = excluded.priceOutputPerMTokensMicros,
      priceCacheReadPerMTokensMicros = excluded.priceCacheReadPerMTokensMicros,
      priceCacheWritePerMTokensMicros = excluded.priceCacheWritePerMTokensMicros,
      timeBudgetSecs = excluded.timeBudgetSecs,
      idleTimeoutSecs = excluded.idleTimeoutSecs,
      activeTimeSecs = excluded.activeTimeSecs,
      lastBudgetTickAt = excluded.lastBudgetTickAt,
      rpmLimit = excluded.rpmLimit,
      tpmLimit = excluded.tpmLimit,
      enabled = excluded.enabled,
      updatedAt = excluded.updatedAt
  `).run(
    entry.comboName,
    entry.title,
    entry.description,
    entry.visibility,
    entry.access,
    entry.priceInputPerMTokensMicros,
    entry.priceOutputPerMTokensMicros,
    entry.priceCacheReadPerMTokensMicros,
    entry.priceCacheWritePerMTokensMicros,
    entry.timeBudgetSecs,
    entry.idleTimeoutSecs,
    entry.activeTimeSecs,
    entry.lastBudgetTickAt,
    entry.rpmLimit,
    entry.tpmLimit,
    entry.enabled ? 1 : 0,
    entry.createdAt,
    entry.updatedAt
  );

  return entry;
}

export function deleteCatalogEntry(comboName: string): boolean {
  return getDb().prepare("DELETE FROM combo_catalog WHERE comboName = ?").run(comboName).changes > 0;
}

/**
 * Accrue active-serving time for a combo and, if its budget is now spent,
 * auto-hide it from the storefront.
 *
 * Called once per *client* request to a published combo, after the response has
 * gone out (see the V1 gateway's `finishCombo`). The increment is the time
 * elapsed since the previous tick, capped at `idleTimeoutSecs`: two requests a
 * second apart add one second; two requests two hours apart add only the idle
 * window, so a quiet combo is charged for the window it stayed warm, not for
 * the silence in between. The first-ever tick adds one whole idle window, which
 * represents the request that opened it.
 *
 * The row read-modify-write runs inside a single transaction so concurrent
 * requests to the same combo cannot both apply the same elapsed span; SQLite's
 * writer lock serialises them and the second sees the first's tick marker.
 *
 * No budget (NULL or 0) is a fast no-op that touches nothing. Returns whether
 * the budget is exhausted after this tick, so a caller may log it — but the
 * enforcement itself is the auto-hide this function performs.
 */
export function tickTimeBudget(comboName: string): { exhausted: boolean; activeTimeSecs: number } {
  const db = getDb();
  const row = db
    .prepare("SELECT timeBudgetSecs, idleTimeoutSecs, activeTimeSecs, lastBudgetTickAt FROM combo_catalog WHERE comboName = ?")
    .get(comboName) as
    | { timeBudgetSecs: number | null; idleTimeoutSecs: number | null; activeTimeSecs: number | null; lastBudgetTickAt: string | null }
    | undefined;

  // No catalogue row, or no budget set: nothing to accrue.
  if (!row || !row.timeBudgetSecs || row.timeBudgetSecs <= 0) {
    return { exhausted: false, activeTimeSecs: row?.activeTimeSecs ?? 0 };
  }

  const idle = Math.max(1, row.idleTimeoutSecs ?? 60);
  const now = Date.now();
  const last = row.lastBudgetTickAt ? Date.parse(row.lastBudgetTickAt) : NaN;
  // First tick, or an unparseable marker: charge one idle window. Otherwise the
  // elapsed span, floored at 0 and capped at the idle window.
  const deltaSecs = Number.isFinite(last) ? Math.min(Math.max((now - last) / 1000, 0), idle) : idle;

  const active = (row.activeTimeSecs ?? 0) + deltaSecs;
  const exhausted = active >= row.timeBudgetSecs;

  const write = db.transaction(() => {
    if (exhausted) {
      // Auto-hide: hidden and disabled, but the row (and its history) stays so
      // the admin can reset the counter or raise the budget to restore it.
      stmt(
        "UPDATE combo_catalog SET activeTimeSecs = ?, lastBudgetTickAt = ?, visibility = 'hidden', enabled = 0, updatedAt = ? WHERE comboName = ?"
      ).run(Math.round(active), new Date(now).toISOString(), new Date(now).toISOString(), comboName);
    } else {
      stmt(
        "UPDATE combo_catalog SET activeTimeSecs = ?, lastBudgetTickAt = ?, updatedAt = ? WHERE comboName = ?"
      ).run(Math.round(active), new Date(now).toISOString(), new Date(now).toISOString(), comboName);
    }
  });
  write();

  return { exhausted, activeTimeSecs: Math.round(active) };
}

/**
 * Zero a combo's active-time accumulator so a spent budget starts fresh. Does
 * not change the budget itself, the idle window, or visibility — the admin
 * re-publishes the entry to bring it back once the counter is reset.
 */
export function resetTimeBudget(comboName: string): boolean {
  return (
    getDb()
      .prepare("UPDATE combo_catalog SET activeTimeSecs = 0, lastBudgetTickAt = NULL, updatedAt = ? WHERE comboName = ?")
      .run(new Date().toISOString(), comboName).changes > 0
  );
}

// ────────────────────────────────────────────────────────────────────────────────
// Pricing + billing hook
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Micro-USD cost of one call against a paid combo. Free/absent combos cost 0.
 *
 * Cache tokens are priced on their own, because the two provider families
 * report the prompt count in opposite ways — see `migration019`. `promptTokens`
 * is fresh input only (every parser normalises to that), so nothing is counted
 * twice.
 *
 * An override the operator set wins. Otherwise the upstream convention applies:
 * a cache READ is a tenth of the input price, and a cache WRITE a quarter more
 * than it. Those are the ratios Anthropic (0.1x / 1.25x) and OpenAI (0.1x, no
 * write charge) both sit on; OpenAI-shaped rows carry no write count, so the
 * write term is zero there whatever the price. A product that passes the saving
 * on in full sets the read price to 0 explicitly.
 */
export function costMicros(
  comboName: string,
  promptTokens: number,
  completionTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  cacheWrite1hTokens = 0
): number {
  const entry = getCatalogEntry(comboName);
  if (!entry || entry.access !== "paid") return 0;
  const inputPrice = entry.priceInputPerMTokensMicros;
  const readPrice = entry.priceCacheReadPerMTokensMicros ?? Math.round(inputPrice / 10);
  const writePrice =
    entry.priceCacheWritePerMTokensMicros ?? Math.round((inputPrice * 5) / 4);
  /**
   * A one-hour write is billed at 2x input on Anthropic, not 1.25x. `hour` of
   * the total is priced there and the rest at the five-minute rate; an operator
   * override for the five-minute write price still applies to that remainder.
   */
  const hour = Math.min(Math.max(0, cacheWrite1hTokens), Math.max(0, cacheWriteTokens));
  const shortWrite = Math.max(0, cacheWriteTokens) - hour;
  const hourPrice = Math.round(inputPrice * 2);
  const perMillion =
    Math.max(0, promptTokens) * inputPrice +
    Math.max(0, cacheReadTokens) * readPrice +
    shortWrite * writePrice +
    hour * hourPrice +
    Math.max(0, completionTokens) * entry.priceOutputPerMTokensMicros;
  return Math.round(perMillion / TOKENS_PER_MILLION);
}

/**
 * How much of the operator's base free-token allowance this account has left in
 * the current window, before the call being logged.
 *
 * Read through the deferred settings registry because settings.ts imports this
 * module — a static import would be a cycle. Returns null when the operator set
 * no cap, in which case there is no base to absorb anything and every free token
 * comes out of earned tokens.
 */
function baseAllowanceBeforeThisCall(userId: string): { limit: number; alreadyUsed: number } | null {
  const budget = deferredFreeTokenBudget();
  if (!budget) return null;
  return { limit: budget.limit, alreadyUsed: getUserFreeTokensUsed(userId, budget.windowStart) };
}

/**
 * Debit the owning user for one upstream call, if the key belongs to a user and
 * the combo is paid. Called from `logUsage` through the installed hook.
 */
export function chargeForUsage(
  apiKeyId: string,
  comboName: string,
  promptTokens: number,
  completionTokens: number,
  usageId: string,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  cacheWrite1hTokens = 0
): { cost: number; uncachedCost: number } {
  const key = getApiKeyById(apiKeyId);
  if (!key || !key.userId) return { cost: 0, uncachedCost: 0 }; // operator key — no wallet

  // Free-model traffic is not billed, but it *spends* the account's earned
  // tokens. `spendEarnedTokens` is told how much of the operator's base
  // allowance this account still had before the call, so the base absorbs the
  // spend first and only the excess draws on earned tokens.
  const tokensUsed = promptTokens + completionTokens + cacheReadTokens + cacheWriteTokens;
  if (tokensUsed > 0 && (getCatalogEntry(comboName)?.access ?? "free") === "free") {
    spendEarnedTokens(key.userId, tokensUsed, new Date(), baseAllowanceBeforeThisCall(key.userId));
  }

  const cost = costMicros(comboName, promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens, cacheWrite1hTokens);
  // The same traffic billed as all-fresh input, for the "cache saved" figure.
  const uncachedCost = costMicros(comboName, promptTokens + cacheReadTokens + cacheWriteTokens, completionTokens, 0, 0);
  if (cost <= 0) return { cost: 0, uncachedCost: 0 };
  adjustWallet(key.userId, -cost, "debit", `usage:${usageId}:${comboName}`);
  // Track spend against the key itself for its optional per-key budget, which is
  // independent of the wallet balance the debit above draws down.
  addApiKeySpend(apiKeyId, cost);
  // Returned so the usage row records exactly what was charged; every spend read
  // then sums a settled figure that a later price change cannot rewrite.
  return { cost, uncachedCost };
}

/** Whether a user's wallet can still afford a paid request. */
export function hasCredit(userId: string): boolean {
  return getWallet(userId).balanceMicros > 0;
}

/**
 * The operator's free-token cap and window, registered at startup.
 *
 * A function rather than an import because settings.ts imports this module; the
 * wiring lives in index.ts, which may import both.
 */
let freeTokenBudgetReader: (() => { limit: number; windowStart: string | null } | null) | null = null;

/** The cap and window, or null when no cap is set or the gateway never registered one. */
function deferredFreeTokenBudget(): { limit: number; windowStart: string | null } | null {
  return freeTokenBudgetReader ? freeTokenBudgetReader() : null;
}

/** Register the billing hooks into the usage-logging path. Called once at startup. */
export function installBilling(opts: { freeTokenBudget?: () => { limit: number; windowStart: string | null } | null } = {}): void {
  setChargeUsageHook(chargeForUsage);
  freeTokenBudgetReader = opts.freeTokenBudget ?? null;
}

// Convenience for the API layer.
export function usdToMicros(usd: number): number {
  return Math.round(usd * MICROS_PER_USD);
}
export function microsToUsd(micros: number): number {
  return micros / MICROS_PER_USD;
}

// ────────────────────────────────────────────────────────────────────────────────
// Per-user usage (scoped to the user's own API keys)
// ────────────────────────────────────────────────────────────────────────────────

export interface UserUsage {
  requests: number;
  failures: number;
  promptTokens: number;
  completionTokens: number;
  /**
   * Prompt tokens the upstream served from (and wrote to) its prompt cache.
   *
   * Reported apart from `promptTokens` because they are billed at their own
   * rates, and because the saving is the point: a cached turn costs a fraction
   * of a fresh one, and a total that folded them together would hide that. On
   * OpenAI-shaped rows the write count is always zero, which is correct — that
   * API has no separate cache write.
   */
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Micro-USD spent on paid combos in the window. */
  spendMicros: number;
  /**
   * Micro-USD the same traffic would have cost with no prompt cache, and the
   * difference — the saving. `uncachedCostMicros` bills the whole prompt at the
   * fresh input rate; `cacheSavedMicros = uncachedCostMicros - spendMicros`.
   *
   * Zero (both) when no paid combos were used, or when nothing was cached —
   * there is no saving to report either way.
   */
  uncachedCostMicros: number;
  cacheSavedMicros: number;
}

/**
 * Fold a user's own usage over a time window, joining each row's combo to its
 * catalogue price so the spend figure matches what was actually debited.
 *
 * Scoped by the user's key ids, computed in SQL so the portal Overview is one
 * query rather than a scan in JS. `spendMicros` recomputes cost from the priced
 * rows rather than summing ledger debits, so it stays correct even for a window
 * that predates a price change.
 */
export function getUserUsage(userId: string, sinceHours = 24, filter: UsageLogFilter = {}): UserUsage {
  const db = getDb();
  const hours = Number.isFinite(sinceHours) && sinceHours > 0 ? sinceHours : 24;
  const since = new Date(Date.now() - hours * 3600_000).toISOString();

  /**
   * The same predicate the request log uses, so a filtered page's headline
   * figures describe the rows the table below them is showing.
   *
   * They were computed from the window alone, which meant selecting "Key:
   * Staging" narrowed the table while the totals above it silently kept counting
   * every key — a subtler version of the same defect this redesign set out to
   * fix, and one that is worse because the numbers look authoritative.
   */
  const { sql, params } = usageLogWhere(userId, { ...filter, from: filter.from ?? since });

  const row = db
    .prepare(`
      SELECT
        COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(u.promptTokens), 0) AS promptTokens,
        COALESCE(SUM(u.completionTokens), 0) AS completionTokens,
        COALESCE(SUM(u.cacheReadTokens), 0) AS cacheReadTokens,
        COALESCE(SUM(u.cacheWriteTokens), 0) AS cacheWriteTokens,
        -- What was actually charged (frozen per row), so the headline matches the
        -- ledger it drew down regardless of later price edits.
        COALESCE(SUM(u.costMicros), 0) AS spendMicros,
        -- The same rows as if every prompt token were billed fresh, frozen at
        -- charge time too, so the saving does not drift when prices are edited.
        COALESCE(SUM(u.uncachedCostMicros), 0) AS uncachedCostMicros
      FROM usage u
      JOIN api_keys k ON k.id = u.apiKeyId
      WHERE ${sql}
    `)
    .get(...params) as any;

  const spendMicros = Math.round(row?.spendMicros ?? 0);
  const uncachedCostMicros = Math.round(row?.uncachedCostMicros ?? 0);
  return {
    requests: row?.requests ?? 0,
    failures: row?.failures ?? 0,
    promptTokens: row?.promptTokens ?? 0,
    completionTokens: row?.completionTokens ?? 0,
    cacheReadTokens: row?.cacheReadTokens ?? 0,
    cacheWriteTokens: row?.cacheWriteTokens ?? 0,
    spendMicros,
    uncachedCostMicros,
    cacheSavedMicros: Math.max(0, uncachedCostMicros - spendMicros),
  };
}

/**
 * Tokens a user has spent on FREE combos in the usage log, optionally since a
 * lower bound. Backs the per-account free-token budget; `since` narrows it to
 * the current window (a day, a month, or — when null/omitted — all time).
 *
 * Only rows whose combo is published as `free` count — a paid combo's tokens
 * are billed, not budgeted — and all kinds are summed (prompt, completion, and
 * both cache sides) so the budget measures the real work the upstream did.
 * `getCatalogEntry`'s access is mirrored by the LEFT JOIN: a combo since
 * unpublished counts as free when it was never marked paid.
 */
export function getUserFreeTokensUsed(userId: string, since: string | null = null): number {
  const db = getDb();
  const row = db
    .prepare(`
      SELECT COALESCE(SUM(
        u.promptTokens + u.completionTokens + u.cacheReadTokens + u.cacheWriteTokens
      ), 0) AS tokens
      FROM usage u
      JOIN api_keys k ON k.id = u.apiKeyId
      LEFT JOIN combo_catalog c ON c.comboName = u.combo
      WHERE k.userId = ? AND u.combo IS NOT NULL AND COALESCE(c.access, 'free') = 'free'
        AND (? IS NULL OR u.ts >= ?)
    `)
    .get(userId, since, since) as any;
  return Number(row?.tokens ?? 0);
}

/**
 * Free-model tokens an account has been granted through gift codes.
 *
 * Added to the operator's free-token allowance when the gateway checks the
 * budget, so a gift code extends how much free traffic one account may make.
 * Read straight off `users.giftTokensGranted` (kept in step by
 * {@link redeemGiftCode}); 0 for an account that has redeemed none.
 */
export function getUserGiftTokens(userId: string): number {
  const row = getDb()
    .prepare("SELECT giftTokensGranted FROM users WHERE id = ?")
    .get(userId) as any;
  return Number(row?.giftTokensGranted ?? 0);
}

// ── Earned free-model tokens as dated grants ────────────────────────────────
//
// Each earning (a gift code or a completed task) is its own row with an amount,
// how much is left, and when it expires. The daily allowance a user gets is the
// operator's base plus the sum of unspent, unexpired grants — so an earned token
// raises the ceiling while it lasts and stops raising it once spent or expired,
// instead of adding to a lifetime counter that never comes down.
//
// Spending draws oldest-first (the ones expiring soonest first), which is the
// only fair order: a newer grant should not be consumed while an older one
// about to expire sits unused.

/** How many unexpired earned tokens this account still has (not yet spent). */
export function getEarnedTokenBalance(userId: string, at: Date = new Date()): number {
  const row = getDb()
    .prepare(`
      SELECT COALESCE(SUM(remaining), 0) AS n
        FROM reward_token_grants
       WHERE userId = ? AND remaining > 0
         AND (expiresAt IS NULL OR expiresAt > ?)
    `)
    .get(userId, at.toISOString()) as any;
  return Number(row?.n ?? 0);
}

/** Whether this source+ref was already granted — the idempotency guard. */
export function hasTokenGrant(userId: string, source: string, ref: string): boolean {
  return !!getDb()
    .prepare("SELECT 1 FROM reward_token_grants WHERE userId = ? AND source = ? AND ref = ? LIMIT 1")
    .get(userId, source, ref);
}

/**
 * Record a newly earned block of free-model tokens.
 *
 * `ttlDays` 0 (or null) means the grant never expires. `source` + `ref` is the
 * idempotency key — a redelivered callback finds its row and grants nothing new.
 */
export function addTokenGrant(input: {
  userId: string;
  source: string;
  ref?: string | null;
  amount: number;
  ttlDays: number;
}): { id: string; created: boolean } {
  const amount = Math.max(0, Math.round(input.amount));
  if (amount === 0) return { id: "", created: false };
  const db = getDb();
  const ref = input.ref ?? null;
  const existing = ref
    ? db
        .prepare("SELECT id FROM reward_token_grants WHERE userId = ? AND source = ? AND ref = ? LIMIT 1")
        .get(input.userId, input.source, ref) as any
    : null;
  if (existing) return { id: existing.id, created: false };

  const id = randomBytes(8).toString("hex");
  const now = new Date();
  const expiresAt =
    input.ttlDays > 0 ? new Date(now.getTime() + input.ttlDays * 86_400_000).toISOString() : null;
  stmt(`
    INSERT INTO reward_token_grants (id, userId, source, ref, amount, remaining, expiresAt, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, input.userId, input.source, ref, amount, amount, expiresAt, now.toISOString());
  return { id, created: true };
}

/**
 * Spend `tokens` from the account's unexpired earnings, oldest first.
 *
 * Called when free-model usage is recorded. Grants are drawn down so the daily
 * ceiling reflects what is actually left: a user with 5M of allowance plus 1M
 * earned who uses 5.5M has 0.5M left, not 1M. Older grants are consumed first
 * because they expire sooner — spending the newest first would throw away the
 * ones about to lapse.
 *
 * Returns how much was actually drawn (less than `tokens` when the balance ran
 * out mid-way), so nothing silently over-deducts.
 */
/**
 * USAGE → the granted-token draw-down done on every free request.
 *
 * The operator's chosen model: the base allowance is spent first, and earned
 * tokens only fund what goes beyond it. So earning 1M and using 5.5M of a 6M day
 * leaves 0.5M (not 1M, not 0), and tomorrow's ceiling is the base plus that 0.5M.
 * That is why `baseAllowance` is passed in — the draw-down cannot know how much
 * of this request the operator's own allowance already covered.
 */
export function spendEarnedTokens(
  userId: string,
  tokens: number,
  at: Date = new Date(),
  baseAllowance?: { limit: number; alreadyUsed: number } | null
): number {
  const db = getDb();
  let toSpend = Math.max(0, Math.round(tokens));
  if (toSpend === 0) return 0;

  // How much of this request the operator's own allowance still covers: whatever
  // is left of the base cap in the current window. Only the excess draws down
  // earned tokens, so a user on base-only never touches their earned balance.
  if (baseAllowance) {
    const baseLeft = Math.max(0, baseAllowance.limit - baseAllowance.alreadyUsed);
    toSpend = Math.max(0, toSpend - baseLeft);
    if (toSpend === 0) return 0;
  }

  let remainingToSpend = toSpend;
  let drawn = 0;
  db.transaction(() => {
    const grants = db
      .prepare(`
        SELECT id, remaining FROM reward_token_grants
         WHERE userId = ? AND remaining > 0
           AND (expiresAt IS NULL OR expiresAt > ?)
         ORDER BY COALESCE(expiresAt, '9999') ASC, createdAt ASC
      `)
      .all(userId, at.toISOString()) as any[];
    for (const g of grants) {
      if (remainingToSpend <= 0) break;
      const take = Math.min(g.remaining, remainingToSpend);
      stmt("UPDATE reward_token_grants SET remaining = remaining - ? WHERE id = ?").run(take, g.id);
      remainingToSpend -= take;
      drawn += take;
    }
  })();
  return drawn;
}

/**
 * Take tokens back from a grant that is being reversed.
 *
 * Only what the grant still holds is debited — the rest was already spent and
 * is not recoverable from this grant — and the caller reports the real figure.
 */
export function revokeTokenGrant(userId: string, source: string, ref: string, tokens: number): number {
  const db = getDb();
  const row = db
    .prepare("SELECT id, remaining FROM reward_token_grants WHERE userId = ? AND source = ? AND ref = ? LIMIT 1")
    .get(userId, source, ref) as any;
  if (!row) return 0;
  const take = Math.min(Number(row.remaining ?? 0), Math.max(0, Math.round(tokens)));
  if (take <= 0) return 0;
  stmt("UPDATE reward_token_grants SET remaining = remaining - ? WHERE id = ?").run(take, row.id);
  return take;
}

/** A user's recent usage rows, for the portal Usage tab. */
export function getUserUsageLogs(userId: string, limit = 100): any[] {
  const db = getDb();
  const safe = Number.isFinite(limit) && limit > 0 ? Math.min(1000, Math.floor(limit)) : 100;
  return db
    .prepare(`
      SELECT u.ts, u.combo, u.model, u.status, u.latencyMs, u.promptTokens, u.completionTokens, u.cacheReadTokens, u.cacheWriteTokens, k.label AS keyLabel
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE k.userId = ?
      ORDER BY u.ts DESC LIMIT ?
    `)
    .all(userId, safe);
}

/** What the portal's request log can be narrowed by. Every field is optional. */
export interface UsageLogFilter {
  /** Inclusive lower bound, ISO. */
  from?: string;
  /** Exclusive upper bound, ISO. */
  to?: string;
  combo?: string;
  keyId?: string;
  /** "ok" for 2xx, "error" for everything else. */
  status?: "ok" | "error";
  limit?: number;
  offset?: number;
}

/**
 * Build the WHERE fragment shared by the log query and the CSV export.
 *
 * Both must agree on what "the current filter" means, or the downloaded file
 * would not match the table it was exported from — so the predicate is built in
 * one place and used by both rather than written twice.
 *
 * The user's id is always the first parameter and always comes from the session,
 * never from the query string; every other clause is an optional narrowing the
 * caller may ask for, and none of them can widen the result beyond this user.
 */
function usageLogWhere(userId: string, filter: UsageLogFilter): { sql: string; params: any[] } {
  const clauses = ["k.userId = ?"];
  const params: any[] = [userId];

  if (filter.from) {
    clauses.push("u.ts >= ?");
    params.push(filter.from);
  }
  if (filter.to) {
    clauses.push("u.ts < ?");
    params.push(filter.to);
  }
  if (filter.combo) {
    clauses.push("u.combo = ?");
    params.push(filter.combo);
  }
  if (filter.keyId) {
    clauses.push("u.apiKeyId = ?");
    params.push(filter.keyId);
  }
  if (filter.status === "ok") clauses.push("u.status BETWEEN 200 AND 299");
  else if (filter.status === "error") clauses.push("(u.status < 200 OR u.status > 299)");

  return { sql: clauses.join(" AND "), params };
}

/**
 * A page of a user's request log, plus the total the filter matches.
 *
 * `total` is returned rather than inferred from the page length because the
 * portal shows "1–50 of 18,420": a page that happens to be full cannot be told
 * from the last one otherwise. Both queries run against the same predicate, so
 * the count and the rows can never describe different sets.
 */
export function getUserUsageLogsPaged(
  userId: string,
  filter: UsageLogFilter = {}
): { rows: any[]; total: number } {
  const db = getDb();
  const { sql, params } = usageLogWhere(userId, filter);
  // Clamped: a negative LIMIT means *unlimited* in SQLite, so an unclamped
  // caller would load the whole table.
  const limit = Number.isFinite(filter.limit) && (filter.limit as number) > 0
    ? Math.min(500, Math.floor(filter.limit as number))
    : 50;
  const offset = Number.isFinite(filter.offset) && (filter.offset as number) > 0
    ? Math.floor(filter.offset as number)
    : 0;

  const total = (db
    .prepare(`SELECT COUNT(*) AS n FROM usage u JOIN api_keys k ON k.id = u.apiKeyId WHERE ${sql}`)
    .get(...params) as any)?.n ?? 0;

  const rows = db
    .prepare(`
      SELECT u.ts, u.combo, u.model, u.status, u.latencyMs, u.promptTokens, u.completionTokens,
             u.cacheReadTokens, u.cacheWriteTokens,
             u.apiKeyId, k.label AS keyLabel
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE ${sql}
      ORDER BY u.ts DESC LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);

  return { rows, total };
}

/**
 * Every row a filter matches, for the CSV export — no paging.
 *
 * Capped, because an unbounded export of a large account's whole history is a
 * memory spike on the server and a file the user did not intend to ask for.
 * `truncated` says whether the cap was hit so the caller can report it instead
 * of silently handing back a partial file that looks complete.
 */
export function getUserUsageRowsForExport(
  userId: string,
  filter: UsageLogFilter = {},
  cap = 50_000
): { rows: any[]; truncated: boolean } {
  const db = getDb();
  const { sql, params } = usageLogWhere(userId, filter);
  const rows = db
    .prepare(`
      SELECT u.ts, u.combo, u.model, u.status, u.latencyMs, u.promptTokens, u.completionTokens,
             u.cacheReadTokens, u.cacheWriteTokens,
             k.label AS keyLabel,
             u.costMicros AS spendMicros
      FROM usage u
      JOIN api_keys k ON k.id = u.apiKeyId
      WHERE ${sql}
      ORDER BY u.ts DESC LIMIT ?
    `)
    .all(...params, cap + 1);

  const truncated = rows.length > cap;
  return { rows: truncated ? rows.slice(0, cap) : rows, truncated };
}

/**
 * A user's usage grouped four ways over one window, for the Usage tab.
 *
 * Scoped by the `api_keys` join, exactly like {@link getUserUsage}, so the
 * totals here and the headline figures elsewhere are computed from the same
 * rows by the same price formula — the portal used to show a lifetime total on
 * Overview and a 7-day total on Usage with neither labelled, which reads as two
 * different answers to the same question.
 */
export function getUserUsageBreakdown(userId: string, sinceHours = 24 * 7, filter: UsageLogFilter = {}): {
  allTime: { requests: number };
  byCombo: any[];
  byKey: any[];
  byModel: any[];
  daily: any[];
} {
  const db = getDb();
  const { from } = usageWindow(sinceHours);
  // Grouped through the same predicate as the log and the headline, so all
  // three describe one set of rows.
  const { sql, params } = usageLogWhere(userId, { ...filter, from: filter.from ?? from });

  const spend = `COALESCE(SUM(u.costMicros), 0) AS spendMicros`;

  const byCombo = db
    .prepare(`
      SELECT u.combo AS name, COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(AVG(u.latencyMs), 0) AS avgLatencyMs, ${spend}
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE ${sql}
      GROUP BY u.combo ORDER BY spendMicros DESC, requests DESC
    `)
    .all(...params) as any[];

  const byKey = db
    .prepare(`
      SELECT u.apiKeyId AS id, COALESCE(k.label, '(deleted key)') AS name, COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(AVG(u.latencyMs), 0) AS avgLatencyMs, ${spend}
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE ${sql}
      GROUP BY u.apiKeyId ORDER BY spendMicros DESC, requests DESC
    `)
    .all(...params) as any[];

  /**
   * Grouped by the combo a request entered through, not by the upstream model
   * id it landed on.
   *
   * The stored `model` is the provider-qualified id (`workbuddyai/deepseek-…`),
   * which names the operator's infrastructure — which provider serves a combo,
   * and how the routing was wired. A portal user calls combos; the provider
   * behind one is not theirs to see, and grouping on it also split a single
   * combo across several rows as its routing moved.
   *
   * A direct (non-combo) call has no combo, and there the model id *is* the
   * thing the user named, so it is the honest label.
   */
  const byModel = db
    .prepare(`
      SELECT COALESCE(NULLIF(u.combo, ''), u.model) AS name,
        COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(AVG(u.latencyMs), 0) AS avgLatencyMs, ${spend}
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE ${sql}
      GROUP BY COALESCE(NULLIF(u.combo, ''), u.model)
      ORDER BY spendMicros DESC, requests DESC LIMIT 20
    `)
    .all(...params) as any[];

  const daily = db
    .prepare(`
      SELECT substr(u.ts, 1, 10) AS day, COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures, ${spend}
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE ${sql}
      GROUP BY day ORDER BY day ASC
    `)
    .all(...params) as any[];

  // Lifetime requests, so a page can say how much history exists beyond the
  // window it is showing without a second round trip.
  const allTime = (db
    .prepare("SELECT COUNT(*) AS n FROM usage u JOIN api_keys k ON k.id = u.apiKeyId WHERE k.userId = ?")
    .get(userId) as any)?.n ?? 0;

  const round = (rows: any[]) =>
    rows.map((r) => ({ ...r, spendMicros: Math.round(r.spendMicros ?? 0), avgLatencyMs: Math.round(r.avgLatencyMs ?? 0) }));

  return { allTime: { requests: allTime }, byCombo: round(byCombo), byKey: round(byKey), byModel: round(byModel), daily: round(daily) };
}

/**
 * One point per day for the last `days`, **including days with no traffic**.
 *
 * SQL `GROUP BY` omits an empty day, which would silently compress the axis:
 * a quiet weekend would be drawn as though it never happened, and a sparkline
 * is read as a shape over time. Filling the gaps here means the client can plot
 * the series straight through without knowing which days were missing.
 *
 * The window is aligned to whole days *ending now* rather than midnight, so the
 * last point is always "today so far" and the series is never a day short.
 */
export function getUserSpendSeries(userId: string, days = 14): Array<{ day: string; requests: number; failures: number; spendMicros: number }> {
  const db = getDb();
  const span = Number.isFinite(days) && days > 0 ? Math.min(90, Math.floor(days)) : 14;
  const start = new Date(Date.now() - (span - 1) * 86400_000);
  start.setHours(0, 0, 0, 0);

  const rows = db
    .prepare(`
      SELECT substr(u.ts, 1, 10) AS day, COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(u.costMicros), 0) AS spendMicros
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE k.userId = ? AND u.ts >= ?
      GROUP BY day
    `)
    .all(userId, start.toISOString()) as any[];

  const found = new Map(rows.map((r) => [r.day, r]));
  const series: Array<{ day: string; requests: number; failures: number; spendMicros: number }> = [];
  for (let i = 0; i < span; i++) {
    // Local date parts, not toISOString: the SQL groups on the UTC date prefix
    // stored in `ts`, and mixing the two would shift every point by a day for
    // anyone east or west of UTC.
    const d = new Date(start.getTime() + i * 86400_000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const row = found.get(key);
    series.push({
      day: key,
      requests: row?.requests ?? 0,
      failures: row?.failures ?? 0,
      spendMicros: Math.round(row?.spendMicros ?? 0),
    });
  }
  return series;
}

/**
 * The window a `sinceHours` value describes, as ISO bounds.
 *
 * Returned alongside the data so the API can state the period it answered for
 * instead of leaving the client to reconstruct it from a query string — the
 * portal's headline figures disagreeing across tabs came from exactly that.
 */
export function usageWindow(sinceHours: number, now = Date.now()): { from: string; to: string; hours: number } {
  const hours = Number.isFinite(sinceHours) && sinceHours > 0 ? sinceHours : 24;
  return {
    from: new Date(now - hours * 3600_000).toISOString(),
    to: new Date(now).toISOString(),
    hours,
  };
}

/**
 * The wallet side of the billing picture: burn rate, runway, and the ledger's
 * own totals, so the Wallet tab can answer "how long will this last" rather
 * than only "what is left".
 *
 * Burn is averaged over a 30-day window, falling back to however old the
 * account is — a two-day-old account has no 30-day average, and reporting one
 * would divide by a month of zeros and understate the rate.
 *
 * `debitedMicros` comes from the ledger rather than from "top-ups + grants −
 * balance". That identity only holds when every movement is recorded as one of
 * those types, so it misreports on any account carrying an adjustment — and it
 * would contradict the usage-derived spend shown on the same page, which is the
 * exact class of disagreement this redesign exists to remove. The ledger is the
 * authority on money that moved.
 */
export function getUserWalletSummary(userId: string): {
  balanceMicros: number;
  spend7Micros: number;
  spend30Micros: number;
  dailyBurnMicros: number;
  runwayDays: number | null;
  toppedUpMicros: number;
  grantMicros: number;
  debitedMicros: number;
  refundedMicros: number;
} {
  const db = getDb();
  const wallet = getWallet(userId);
  const spend7 = getUserUsage(userId, 24 * 7).spendMicros;
  const accountAgeDays = (Date.now() - new Date(
    (stmt("SELECT createdAt FROM users WHERE id = ?").get(userId) as any)?.createdAt ?? Date.now()
  ).getTime()) / 86400_000;
  // Average over the window the account can actually fill.
  const windowDays = accountAgeDays < 30 ? Math.max(1, Math.ceil(accountAgeDays)) : 30;
  const spendWindow = getUserUsage(userId, windowDays * 24).spendMicros;
  const dailyBurnMicros = Math.round(spendWindow / windowDays);

  const totals = db
    .prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN type = 'topup' THEN amountMicros ELSE 0 END), 0) AS toppedUpMicros,
        COALESCE(SUM(CASE WHEN type = 'signup_grant' THEN amountMicros ELSE 0 END), 0) AS grantMicros,
        -- Debits are stored negative; reported as a positive magnitude.
        COALESCE(-SUM(CASE WHEN type = 'debit' THEN amountMicros ELSE 0 END), 0) AS debitedMicros,
        COALESCE(SUM(CASE WHEN type = 'adjustment' AND amountMicros > 0 THEN amountMicros ELSE 0 END), 0) AS refundedMicros
      FROM credit_transactions WHERE userId = ?
    `)
    .get(userId) as any;

  return {
    balanceMicros: wallet.balanceMicros,
    spend7Micros: spend7,
    spend30Micros: spendWindow,
    dailyBurnMicros,
    // Null rather than a large number when nothing is being spent: an account
    // that has never paid for a call has no meaningful runway, and "∞ days"
    // would read as an estimate.
    runwayDays: dailyBurnMicros > 0 ? Math.floor(wallet.balanceMicros / dailyBurnMicros) : null,
    toppedUpMicros: Math.round(totals?.toppedUpMicros ?? 0),
    grantMicros: Math.round(totals?.grantMicros ?? 0),
    debitedMicros: Math.round(totals?.debitedMicros ?? 0),
    refundedMicros: Math.round(totals?.refundedMicros ?? 0),
  };
}

/**
 * Per-key rollup for the portal's API-key detail view: for every key the user
 * owns, how much it has been used and when it was last active.
 *
 * Scoped by the join on `k.userId`, so a user can only ever see their own keys —
 * the key id alone is never trusted as the caller's authority. Spend follows the
 * same catalog-price formula as {@link getUserUsage}. Keys with no usage still
 * appear (LEFT JOIN), so the list matches the API-keys tab.
 */
export function getUsageByKey(userId: string, sinceHours = 24 * 30): any[] {
  const db = getDb();
  const hours = Number.isFinite(sinceHours) && sinceHours > 0 ? sinceHours : 24 * 30;
  const since = new Date(Date.now() - hours * 3600_000).toISOString();
  return db
    .prepare(`
      SELECT
        k.id,
        k.label,
        k.keyPreview,
        k.enabled,
        k.requestCount,
        k.lastUsedAt,
        COUNT(u.id) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(u.promptTokens), 0) AS promptTokens,
        COALESCE(SUM(u.completionTokens), 0) AS completionTokens,
        COALESCE(SUM(u.cacheReadTokens), 0) AS cacheReadTokens,
        COALESCE(SUM(u.cacheWriteTokens), 0) AS cacheWriteTokens,
        -- The money actually charged per row (frozen at write time), not a
        -- re-pricing against today's catalog — so a key's spend stays put when a
        -- model is discounted or corrected.
        COALESCE(SUM(u.costMicros), 0) AS spendMicros
      FROM api_keys k
      LEFT JOIN usage u ON u.apiKeyId = k.id AND u.ts >= ?
      WHERE k.userId = ?
      GROUP BY k.id
      ORDER BY COALESCE(k.lastUsedAt, k.createdAt) DESC
    `)
    .all(since, userId)
    .map((r: any) => ({ ...r, spendMicros: Math.round(r.spendMicros ?? 0) }));
}

/**
 * One key's usage detail, for the API-key detail view. Returns null when the key
 * does not exist *or* belongs to a different user — the two are deliberately
 * indistinguishable so the endpoint cannot be used to probe for other users' key
 * ids.
 */
export function getKeyUsageDetail(userId: string, keyId: string, limit = 100): any | null {
  const db = getDb();
  const key = db
    .prepare("SELECT id, label, keyPreview, enabled, requestCount, lastUsedAt, createdAt FROM api_keys WHERE id = ? AND userId = ?")
    .get(keyId, userId) as any;
  if (!key) return null;

  const safe = Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.floor(limit)) : 100;
  const totals = db
    .prepare(`
      SELECT
        COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(u.promptTokens), 0) AS promptTokens,
        COALESCE(SUM(u.completionTokens), 0) AS completionTokens,
        COALESCE(SUM(u.cacheReadTokens), 0) AS cacheReadTokens,
        COALESCE(SUM(u.cacheWriteTokens), 0) AS cacheWriteTokens,
        COALESCE(SUM(u.costMicros), 0) AS spendMicros
      FROM usage u
      WHERE u.apiKeyId = ?
    `)
    .get(keyId) as any;

  const logs = db
    .prepare(`
      SELECT ts, combo, model, status, latencyMs, promptTokens, completionTokens,
             cacheReadTokens, cacheWriteTokens, error
      FROM usage WHERE apiKeyId = ? ORDER BY ts DESC LIMIT ?
    `)
    .all(keyId, safe);

  return {
    key,
    totals: {
      requests: totals?.requests ?? 0,
      failures: totals?.failures ?? 0,
      promptTokens: totals?.promptTokens ?? 0,
      completionTokens: totals?.completionTokens ?? 0,
      cacheReadTokens: totals?.cacheReadTokens ?? 0,
      cacheWriteTokens: totals?.cacheWriteTokens ?? 0,
      spendMicros: Math.round(totals?.spendMicros ?? 0),
    },
    logs,
  };
}

// ────────────────────────────────────────────────────────────────────────────────
// Email tokens (verification codes, password-reset tokens)
// ────────────────────────────────────────────────────────────────────────────────

export type EmailTokenKind = "verify" | "reset";

/** How long each kind of code stays valid. */
const TOKEN_TTL_MS: Record<EmailTokenKind, number> = {
  verify: 15 * 60 * 1000,
  reset: 30 * 60 * 1000,
};

/** A short numeric code for a verification email — easy to type from a phone. */
function sixDigitCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

/**
 * Issue a fresh code for a user+kind, invalidating any earlier unused one so a
 * second request cannot leave two live codes. Returns the plaintext code to email
 * — only its row is kept, and single-use.
 */
export function issueEmailToken(userId: string, email: string, kind: EmailTokenKind): string {
  const db = getDb();
  const now = Date.now();
  // Reset codes are long+random (they can arrive as a clickable link); verify
  // codes are short (typed by hand).
  const code = kind === "reset" ? randomBytes(24).toString("base64url") : sixDigitCode();
  const id = randomBytes(8).toString("hex");

  const run = db.transaction(() => {
    stmt("DELETE FROM email_tokens WHERE userId = ? AND kind = ? AND usedAt IS NULL").run(userId, kind);
    stmt(`
      INSERT INTO email_tokens (id, userId, email, kind, code, expiresAt, usedAt, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(id, userId, email.toLowerCase(), kind, code, now + TOKEN_TTL_MS[kind], now);
  });
  run();
  return code;
}

/**
 * Consume a code: returns the owning userId if it is valid, unused and unexpired,
 * marking it used in the same step. Null otherwise. The lookup is by (kind, code)
 * so a verify code and a reset code never collide.
 */
export function consumeEmailToken(kind: EmailTokenKind, code: string): string | null {
  const db = getDb();
  const now = Date.now();
  const row = db
    .prepare("SELECT * FROM email_tokens WHERE kind = ? AND code = ?")
    .get(kind, code.trim()) as any;
  if (!row || row.usedAt || row.expiresAt < now) return null;
  stmt("UPDATE email_tokens SET usedAt = ? WHERE id = ?").run(now, row.id);
  return row.userId;
}

/** Drop expired or used codes. Swept on the same timer as replay state. */
export function pruneEmailTokens(): number {
  const db = getDb();
  const now = Date.now();
  return stmt("DELETE FROM email_tokens WHERE expiresAt < ? OR usedAt IS NOT NULL").run(now).changes;
}

// ────────────────────────────────────────────────────────────────────────────────
// Top-up requests (the "contact us for credit" queue)
// ────────────────────────────────────────────────────────────────────────────────

export type TopupStatus = "pending" | "approved" | "rejected";

export interface TopupRequest {
  id: string;
  userId: string;
  amountMicros: number;
  message: string;
  status: TopupStatus;
  adminNote: string;
  createdAt: string;
  resolvedAt: string | null;
}

function rowToTopup(row: any): TopupRequest {
  return {
    id: row.id,
    userId: row.userId,
    amountMicros: row.amountMicros,
    message: row.message ?? "",
    status: row.status,
    adminNote: row.adminNote ?? "",
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt ?? null,
  };
}

export function createTopupRequest(userId: string, amountMicros: number, message: string): TopupRequest {
  const db = getDb();
  const id = randomBytes(8).toString("hex");
  const now = new Date().toISOString();
  stmt(`
    INSERT INTO topup_requests (id, userId, amountMicros, message, status, adminNote, createdAt, resolvedAt)
    VALUES (?, ?, ?, ?, 'pending', '', ?, NULL)
  `).run(id, userId, Math.round(amountMicros), message.slice(0, 1000), now);
  return getTopupRequest(id)!;
}

export function getTopupRequest(id: string): TopupRequest | null {
  const row = getDb().prepare("SELECT * FROM topup_requests WHERE id = ?").get(id) as any;
  return row ? rowToTopup(row) : null;
}

export function getTopupRequestsByUser(userId: string): TopupRequest[] {
  const rows = getDb()
    .prepare("SELECT * FROM topup_requests WHERE userId = ? ORDER BY createdAt DESC LIMIT 50")
    .all(userId) as any[];
  return rows.map(rowToTopup);
}

/** All requests, or only pending ones, for the admin queue. */
export function getAllTopupRequests(onlyPending = false): TopupRequest[] {
  const sql = onlyPending
    ? "SELECT * FROM topup_requests WHERE status = 'pending' ORDER BY createdAt ASC"
    : "SELECT * FROM topup_requests ORDER BY createdAt DESC LIMIT 200";
  return (getDb().prepare(sql).all() as any[]).map(rowToTopup);
}

export function countPendingTopups(): number {
  const row = getDb().prepare("SELECT COUNT(*) AS n FROM topup_requests WHERE status = 'pending'").get() as any;
  return row?.n ?? 0;
}

/**
 * Resolve a pending request. On approval the wallet is credited through the same
 * ledger as a manual top-up (so the money trail is identical); a resolved request
 * cannot be resolved again. Returns the updated request, or null if not found /
 * already resolved.
 */
export function resolveTopupRequest(
  id: string,
  approve: boolean,
  adminNote: string
): TopupRequest | null {
  const db = getDb();
  const existing = getTopupRequest(id);
  if (!existing || existing.status !== "pending") return null;

  const now = new Date().toISOString();
  const run = db.transaction(() => {
    stmt("UPDATE topup_requests SET status = ?, adminNote = ?, resolvedAt = ? WHERE id = ?").run(
      approve ? "approved" : "rejected",
      adminNote.slice(0, 500),
      now,
      id
    );
    if (approve) {
      creditTopupWithBonus(existing.userId, existing.amountMicros, `request:${id}`);
    }
  });
  run();
  return getTopupRequest(id);
}

// ────────────────────────────────────────────────────────────────────────────────
// Online top-ups (payment provider checkouts)
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Where a checkout stands. `created` → `pending` once the provider handed back a
 * checkout URL; then `paid` (credited), `failed`/`canceled` (no money moved), or
 * `refunded` (credited, then some or all of it taken back — `refundedMicros`
 * says how much).
 */
export type PaymentStatus = "created" | "pending" | "paid" | "failed" | "canceled" | "refunded";

export interface PaymentOrder {
  id: string;
  userId: string;
  provider: string;
  mode: "test" | "live";
  /** Credit the buyer was promised at checkout, micro-USD. */
  amountMicros: number;
  currency: string;
  status: PaymentStatus;
  /** What the provider says was charged, in `chargedCurrency` (×1e6). Tax may make it exceed the credit. */
  chargedMicros: number;
  chargedCurrency: string | null;
  /** Credit that reached the wallet. */
  creditedMicros: number;
  /** Credit taken back by refunds and reversals so far. */
  refundedMicros: number;
  sessionId: string | null;
  checkoutUrl: string | null;
  /** The provider's id for the payment: Stripe PaymentIntent, PayPal capture, Waffo order. */
  extOrderId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  paidAt: string | null;
}

function rowToPaymentOrder(row: any): PaymentOrder {
  return {
    id: row.id,
    userId: row.userId,
    provider: row.provider,
    mode: row.mode === "test" ? "test" : "live",
    amountMicros: row.amountMicros,
    currency: row.currency,
    status: row.status,
    chargedMicros: row.chargedMicros ?? 0,
    chargedCurrency: row.chargedCurrency ?? null,
    creditedMicros: row.creditedMicros ?? 0,
    refundedMicros: row.refundedMicros ?? 0,
    sessionId: row.sessionId ?? null,
    checkoutUrl: row.checkoutUrl ?? null,
    extOrderId: row.extOrderId ?? null,
    error: row.error ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    paidAt: row.paidAt ?? null,
  };
}

/**
 * Record a checkout before the provider is called.
 *
 * The row exists first so that whatever comes back — a checkout URL, an error,
 * or a webhook that arrives faster than the HTTPS response — has something to
 * attach to. A failure marks it `failed` with the reason rather than deleting
 * it, because "we asked and it broke" is exactly what someone reconciling a
 * payment wants to see.
 */
export function createPaymentOrder(input: {
  userId: string;
  provider: string;
  mode: "test" | "live";
  amountMicros: number;
  currency: string;
}): PaymentOrder {
  const id = randomBytes(10).toString("hex");
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      INSERT INTO payment_orders (id, userId, provider, mode, amountMicros, currency, status, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, 'created', ?, ?)
    `)
    .run(id, input.userId, input.provider, input.mode, Math.round(input.amountMicros), input.currency, now, now);
  return getPaymentOrder(id)!;
}

export function getPaymentOrder(id: string): PaymentOrder | null {
  const row = getDb().prepare("SELECT * FROM payment_orders WHERE id = ?").get(id);
  return row ? rowToPaymentOrder(row) : null;
}

/**
 * The order a provider-side reference points at: its checkout session id, or
 * its payment id (`extOrderId`). Refund events in particular often name only
 * the payment, never anything of ours.
 */
export function findPaymentOrderByProviderRef(provider: string, ref: string): PaymentOrder | null {
  const row = getDb()
    .prepare(`
      SELECT * FROM payment_orders
       WHERE provider = ? AND (extOrderId = ? OR sessionId = ?)
       ORDER BY createdAt DESC LIMIT 1
    `)
    .get(provider, ref, ref);
  return row ? rowToPaymentOrder(row) : null;
}

export function getPaymentOrdersByUser(userId: string, limit = 50): PaymentOrder[] {
  return (
    getDb()
      .prepare("SELECT * FROM payment_orders WHERE userId = ? ORDER BY createdAt DESC LIMIT ?")
      .all(userId, limit) as any[]
  ).map(rowToPaymentOrder);
}

/** Every order, newest first, for the admin payments view. */
export function getAllPaymentOrders(limit = 200): PaymentOrder[] {
  return (
    getDb().prepare("SELECT * FROM payment_orders ORDER BY createdAt DESC LIMIT ?").all(limit) as any[]
  ).map(rowToPaymentOrder);
}

/** How many checkouts a user has opened since a moment — the checkout rate limit reads it. */
export function countPaymentOrdersSince(userId: string, sinceIso: string): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM payment_orders WHERE userId = ? AND createdAt >= ?")
    .get(userId, sinceIso) as any;
  return row?.n ?? 0;
}

/** Attach the provider's checkout session to a row, or record why opening one failed. */
export function markPaymentOrderSession(
  id: string,
  session: { sessionId: string; checkoutUrl: string; extOrderId?: string | null } | { error: string }
): void {
  const now = new Date().toISOString();
  const db = getDb();
  if ("error" in session) {
    stmt(
      "UPDATE payment_orders SET status = 'failed', error = ?, updatedAt = ? WHERE id = ? AND status = 'created'"
    ).run(session.error.slice(0, 500), now, id);
    return;
  }
  stmt(`
    UPDATE payment_orders
       SET sessionId = ?, checkoutUrl = ?, extOrderId = COALESCE(?, extOrderId), status = 'pending', updatedAt = ?
     WHERE id = ? AND status = 'created'
  `).run(session.sessionId, session.checkoutUrl, session.extOrderId ?? null, now, id);
}

/**
 * Run `fn` in one SQLite transaction.
 *
 * Webhook handling records the delivery and applies it together: if applying
 * throws, the record rolls back with it, so the provider's retry is processed
 * rather than dropped as a duplicate.
 */
export function runInTransaction<T>(fn: () => T): T {
  return getDb().transaction(fn)();
}

/**
 * Remember one webhook delivery, once.
 *
 * Returns false when this `(provider, eventId)` was already stored — the caller
 * then answers 200 without reprocessing, which is what makes provider retries
 * harmless.
 */
export function recordPaymentEvent(
  provider: string,
  eventId: string,
  eventType: string,
  mode: string,
  payload: string
): boolean {
  const changes = getDb()
    .prepare(`
      INSERT INTO payment_events (provider, eventId, eventType, mode, payload, receivedAt)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (provider, eventId) DO NOTHING
    `)
    .run(provider, eventId, eventType, mode, payload.slice(0, 20_000), new Date().toISOString()).changes;
  return changes === 1;
}

/** Note what a recorded delivery did, for the admin's view of webhook traffic. */
export function setPaymentEventOutcome(provider: string, eventId: string, orderId: string | null, outcome: string): void {
  getDb()
    .prepare("UPDATE payment_events SET orderId = ?, outcome = ? WHERE provider = ? AND eventId = ?")
    .run(orderId, outcome.slice(0, 300), provider, eventId);
}

export interface PaymentEventSummary {
  provider: string;
  eventId: string;
  eventType: string;
  mode: string;
  orderId: string | null;
  outcome: string | null;
  receivedAt: string;
}

/** Recent deliveries, newest first (payloads omitted — the admin view does not need them). */
export function getRecentPaymentEvents(limit = 50): PaymentEventSummary[] {
  return getDb()
    .prepare(`
      SELECT provider, eventId, eventType, mode, orderId, outcome, receivedAt
        FROM payment_events ORDER BY receivedAt DESC LIMIT ?
    `)
    .all(limit) as PaymentEventSummary[];
}

/**
 * Credit a payment exactly once.
 *
 * The state transition is an UPDATE whose `changes` count says whether *this*
 * call won, and the wallet write happens in the same transaction only when it
 * did — so two different confirmations of one payment (PayPal's capture
 * response and its webhook; Stripe's intent and session events) credit once.
 * `failed`/`canceled` may still turn into `paid`: a provider can confirm a
 * payment after an earlier event made it look abandoned, and real money must
 * not be ignored because of the order the events arrived in.
 */
export function creditPaymentOrder(
  orderId: string,
  payment: {
    creditMicros: number;
    chargedMicros: number;
    chargedCurrency: string;
    extOrderId: string | null;
    paidAt: string;
  }
): boolean {
  const db = getDb();
  return db.transaction(() => {
    const order = getPaymentOrder(orderId);
    // Zero is allowed: a payment the operator discounted to nothing at the
    // provider is still a completed payment, just one that buys no credit.
    if (!order || payment.creditMicros < 0) return false;
    const changed = db
      .prepare(`
        UPDATE payment_orders
           SET status = 'paid', paidAt = ?, extOrderId = COALESCE(?, extOrderId),
               creditedMicros = ?, chargedMicros = ?, chargedCurrency = ?, error = NULL, updatedAt = ?
         WHERE id = ? AND status IN ('created', 'pending', 'failed', 'canceled')
      `)
      .run(
        payment.paidAt,
        payment.extOrderId,
        Math.round(payment.creditMicros),
        Math.round(payment.chargedMicros),
        payment.chargedCurrency,
        new Date().toISOString(),
        orderId
      ).changes;
    if (changed !== 1) return false;
    creditTopupWithBonus(order.userId, Math.round(payment.creditMicros), `payment:${order.provider}:${order.id}`);
    return true;
  })();
}

/**
 * A checkout that ended without money moving. Only an open checkout can end
 * this way; a provider repeating it about a paid order changes nothing.
 */
export function markPaymentOrderFailed(orderId: string, status: "failed" | "canceled", reason: string): boolean {
  return (
    getDb()
      .prepare(`
        UPDATE payment_orders SET status = ?, error = ?, updatedAt = ?
         WHERE id = ? AND status IN ('created', 'pending')
      `)
      .run(status, reason.slice(0, 500), new Date().toISOString(), orderId).changes === 1
  );
}

/**
 * Take refunded credit back out of the wallet, up to a running total.
 *
 * `targetRefundedMicros` is how much of this order's credit should have been
 * reversed *in total* once this refund is applied; only the difference from
 * what was already reversed is debited, so a provider that reports refunds
 * cumulatively (Stripe) and one that reports each refund (PayPal, Waffo) both
 * reduce to the same call. Returns the micro-USD actually debited.
 *
 * The debit clamps at zero like every other one: credit the user already spent
 * cannot be recovered from the wallet, and the ledger row names the refund so
 * the shortfall is visible in the books rather than silently absorbed.
 */
export function refundPaymentOrder(orderId: string, targetRefundedMicros: number, ref: string): number {
  const db = getDb();
  return db.transaction(() => {
    const order = getPaymentOrder(orderId);
    if (!order || (order.status !== "paid" && order.status !== "refunded")) return 0;
    const target = Math.min(Math.round(targetRefundedMicros), order.creditedMicros);
    const delta = target - order.refundedMicros;
    if (delta <= 0) return 0;
    stmt(
      "UPDATE payment_orders SET status = 'refunded', refundedMicros = ?, updatedAt = ? WHERE id = ?"
    ).run(target, new Date().toISOString(), orderId);
    adjustWallet(order.userId, -delta, "adjustment", ref);
    return delta;
  })();
}

// ────────────────────────────────────────────────────────────────────────────────
// Gift codes (redeemable credit or free-model tokens)
// ────────────────────────────────────────────────────────────────────────────────

export type GiftKind = "credit" | "tokens";

export interface GiftCode {
  code: string;
  kind: GiftKind;
  /** Wallet credit the code grants (micro-USD). 0 for a `tokens` code. */
  creditMicros: number;
  /** Free-model tokens the code grants. 0 for a `credit` code. */
  tokens: number;
  /** Operator note: who this code is for, why it exists. */
  note: string;
  /** How many accounts may redeem it; 0 = unlimited. */
  maxRedemptions: number;
  redeemedCount: number;
  enabled: boolean;
  /** ISO instant after which the code stops redeeming; null = never expires. */
  expiresAt: string | null;
  createdAt: string;
  createdBy: string | null;
}

export interface GiftRedemption {
  id: string;
  code: string;
  userId: string;
  userEmail: string | null;
  kind: GiftKind;
  creditMicros: number;
  tokens: number;
  redeemedAt: string;
}

/** Unambiguous alphabet — no 0/O/1/I — matching the referral codes. */
const GIFT_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * A readable, unguessable code, grouped `XXXX-XXXX-XXXX` so it survives being
 * read aloud or typed off a screen. 12 chars from a 32-symbol alphabet is ~60
 * bits, far past brute force for a limited-quantity giveaway.
 */
function generateGiftCode(): string {
  const bytes = randomBytes(12);
  let out = "";
  for (let i = 0; i < 12; i++) out += GIFT_ALPHABET[bytes[i] % GIFT_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}`;
}

/** Upper-case and re-insert the dashes, so a code typed without them still works. */
export function normaliseGiftCode(raw: string): string {
  const bare = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (bare.length !== 12) return bare; // leave a malformed entry as-is; lookup will miss
  return `${bare.slice(0, 4)}-${bare.slice(4, 8)}-${bare.slice(8, 12)}`;
}

function rowToGiftCode(row: any): GiftCode {
  return {
    code: row.code,
    kind: row.kind === "tokens" ? "tokens" : "credit",
    creditMicros: row.creditMicros ?? 0,
    tokens: row.tokens ?? 0,
    note: row.note ?? "",
    maxRedemptions: row.maxRedemptions ?? 0,
    redeemedCount: row.redeemedCount ?? 0,
    enabled: row.enabled === 1,
    expiresAt: row.expiresAt ?? null,
    createdAt: row.createdAt,
    createdBy: row.createdBy ?? null,
  };
}

export interface GiftCodeInput {
  kind: GiftKind;
  /** USD for a `credit` code (converted to micros); ignored for `tokens`. */
  creditUsd?: number;
  /** Token count for a `tokens` code; ignored for `credit`. */
  tokens?: number;
  note?: string;
  maxRedemptions?: number;
  expiresAt?: string | null;
}

/**
 * Mint a gift code. `kind` decides which value is used: a `credit` code takes
 * `creditUsd` (converted to micros) and ignores `tokens`; a `tokens` code takes
 * `tokens` and ignores `creditUsd`. The other value is stored as 0 so the row
 * says plainly what it is worth.
 */
export function createGiftCode(input: GiftCodeInput, createdBy: string | null): GiftCode {
  const db = getDb();
  const now = new Date().toISOString();
  const kind: GiftKind = input.kind === "tokens" ? "tokens" : "credit";
  const creditMicros = kind === "credit" ? Math.max(0, Math.round(usdToMicros(Number(input.creditUsd) || 0))) : 0;
  const tokens = kind === "tokens" ? Math.max(0, Math.floor(Number(input.tokens) || 0)) : 0;
  const maxRedemptions = Math.max(0, Math.floor(Number(input.maxRedemptions) || 0));
  const expiresAt = input.expiresAt ? String(input.expiresAt) : null;

  // Retry on the (astronomically unlikely) code collision rather than trusting
  // the first draw; a duplicate primary key would make the insert throw.
  let code = generateGiftCode();
  for (let attempt = 0; attempt < 5; attempt++) {
    const exists = stmt("SELECT 1 FROM gift_codes WHERE code = ?").get(code);
    if (!exists) break;
    code = generateGiftCode();
  }

  stmt(`
    INSERT INTO gift_codes
      (code, kind, creditMicros, tokens, note, maxRedemptions, redeemedCount, enabled, expiresAt, createdAt, createdBy)
    VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)
  `).run(
    code,
    kind,
    creditMicros,
    tokens,
    String(input.note ?? "").slice(0, 500),
    maxRedemptions,
    expiresAt,
    now,
    createdBy
  );

  return getGiftCode(code)!;
}

export function getGiftCode(code: string): GiftCode | null {
  const row = getDb()
    .prepare("SELECT * FROM gift_codes WHERE code = ?")
    .get(normaliseGiftCode(code)) as any;
  return row ? rowToGiftCode(row) : null;
}

/** Every code the operator has minted, newest first, for the dashboard list. */
export function getAllGiftCodes(limit = 200): GiftCode[] {
  const safe = Number.isFinite(limit) && limit > 0 ? Math.min(1000, Math.floor(limit)) : 200;
  return (getDb()
    .prepare("SELECT * FROM gift_codes ORDER BY createdAt DESC LIMIT ?")
    .all(safe) as any[]).map(rowToGiftCode);
}

/** Switch a code on or off without touching its redemption history. */
export function setGiftCodeEnabled(code: string, enabled: boolean): GiftCode | null {
  getDb()
    .prepare("UPDATE gift_codes SET enabled = ? WHERE code = ?")
    .run(enabled ? 1 : 0, normaliseGiftCode(code));
  return getGiftCode(code);
}

/**
 * The redemptions of one code, with the redeemer's email, for the dashboard's
 * per-code detail. Newest first.
 */
export function getGiftRedemptions(code: string, limit = 200): GiftRedemption[] {
  const safe = Number.isFinite(limit) && limit > 0 ? Math.min(1000, Math.floor(limit)) : 200;
  const rows = getDb()
    .prepare(`
      SELECT r.*, u.email AS userEmail
      FROM gift_redemptions r LEFT JOIN users u ON u.id = r.userId
      WHERE r.code = ? ORDER BY r.redeemedAt DESC LIMIT ?
    `)
    .all(normaliseGiftCode(code), safe) as any[];
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    userId: r.userId,
    userEmail: r.userEmail ?? null,
    kind: r.kind === "tokens" ? "tokens" : "credit",
    creditMicros: r.creditMicros ?? 0,
    tokens: r.tokens ?? 0,
    redeemedAt: r.redeemedAt,
  }));
}

/** A user's own redemptions, newest first, for the portal. */
export function getUserGiftRedemptions(userId: string, limit = 50): GiftRedemption[] {
  const safe = Number.isFinite(limit) && limit > 0 ? Math.min(200, Math.floor(limit)) : 50;
  const rows = getDb()
    .prepare("SELECT * FROM gift_redemptions WHERE userId = ? ORDER BY redeemedAt DESC LIMIT ?")
    .all(userId, safe) as any[];
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    userId: r.userId,
    userEmail: null,
    kind: r.kind === "tokens" ? "tokens" : "credit",
    creditMicros: r.creditMicros ?? 0,
    tokens: r.tokens ?? 0,
    redeemedAt: r.redeemedAt,
  }));
}

/** Why a redemption was refused, or null when it may proceed. */
export type GiftRedeemError =
  | "not_found"
  | "disabled"
  | "expired"
  | "exhausted"
  | "already_redeemed";

export type GiftRedeemResult =
  | { ok: true; kind: GiftKind; creditMicros: number; tokens: number; code: GiftCode }
  | { ok: false; error: GiftRedeemError };

/**
 * Redeem a code for a user, atomically.
 *
 * Everything that can refuse happens inside one transaction so two concurrent
 * redemptions cannot both claim the last slot of a `maxRedemptions` code, and a
 * `(code, userId)` pair can only ever land once. On success the reward is
 * delivered: a `credit` code credits the wallet through the ordinary ledger
 * (type `topup`, ref naming the code, so it reads as real, spendable money); a
 * `tokens` code bumps the account's running `giftTokensGranted` and writes no
 * ledger row — these are free-model tokens, not dollars.
 *
 * Returns the reason a refusal happened, so the portal can say `not_found` vs
 * `already_redeemed` vs `exhausted` rather than one vague failure.
 */
export function redeemGiftCode(rawCode: string, userId: string): GiftRedeemResult {
  const db = getDb();
  const code = normaliseGiftCode(rawCode);

  const run = db.transaction((): GiftRedeemResult => {
    const row = stmt("SELECT * FROM gift_codes WHERE code = ?").get(code) as any;
    if (!row) return { ok: false, error: "not_found" };
    const gift = rowToGiftCode(row);

    if (!gift.enabled) return { ok: false, error: "disabled" };
    if (gift.expiresAt && Date.parse(gift.expiresAt) <= Date.now()) {
      return { ok: false, error: "expired" };
    }
    /**
     * Checked before the redemption cap: a user who already claimed this code
     * should be told exactly that, not "fully redeemed" — the latter reads as
     * though someone *else* took the last slot, which for a one-per-account code
     * is the same person and a misleading message.
     */
    const already = db
      .prepare("SELECT 1 FROM gift_redemptions WHERE code = ? AND userId = ?")
      .get(code, userId);
    if (already) return { ok: false, error: "already_redeemed" };
    if (gift.maxRedemptions > 0 && gift.redeemedCount >= gift.maxRedemptions) {
      return { ok: false, error: "exhausted" };
    }

    if (!getUserById(userId)) return { ok: false, error: "not_found" };

    const now = new Date().toISOString();
    stmt(`
      INSERT INTO gift_redemptions (id, code, userId, kind, creditMicros, tokens, redeemedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(randomBytes(8).toString("hex"), code, userId, gift.kind, gift.creditMicros, gift.tokens, now);
    stmt("UPDATE gift_codes SET redeemedCount = redeemedCount + 1 WHERE code = ?").run(code);

    if (gift.kind === "credit" && gift.creditMicros > 0) {
      // Spendable wallet credit: the same ledger a top-up writes, ref naming the
      // gift code so the trail shows where it came from.
      adjustWallet(userId, gift.creditMicros, "topup", `giftcode:${code}`);
    } else if (gift.kind === "tokens" && gift.tokens > 0) {
      // Free-model tokens: a dated grant that raises the allowance while unspent.
      // A redeemed code is a deliberate gift, so it does not expire on the survey
      // TTL — only earned tasks carry one.
      addTokenGrant({ userId, source: "giftcode", ref: code, amount: gift.tokens, ttlDays: 0 });
      stmt("UPDATE users SET giftTokensGranted = COALESCE(giftTokensGranted, 0) + ?, updatedAt = ? WHERE id = ?")
        .run(gift.tokens, now, userId);
    }

    return {
      ok: true,
      kind: gift.kind,
      creditMicros: gift.creditMicros,
      tokens: gift.tokens,
      code: getGiftCode(code)!,
    };
  });

  return run();
}

// ────────────────────────────────────────────────────────────────────────────────
// End gift codes
// ────────────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────────────
// Earn-free-tokens rewards (survey/offer network callbacks)
// ────────────────────────────────────────────────────────────────────────────────

export interface RewardEvent {
  id: string;
  userId: string;
  provider: string;
  sessionId: string | null;
  txId: string | null;
  /** Units granted: tokens, or micro-USD when the operator rewards credit. */
  rewardUnits: number;
  currencyUsd: number;
  /**
   * `pending` — the wall was opened and no callback has arrived; `expired` — it
   * has gone past the session window without a callback (the user closed the
   * wall or was screened out, which the network does not report); `credited`,
   * `screened`, `reversed` — answered by a callback.
   */
  status: "pending" | "expired" | "credited" | "reversed" | "screened";
  detail: string;
  createdAt: string;
  rewardedAt: string | null;
}

/**
 * How long an unanswered wall session stays "in progress" before it reads as
 * expired. Survey tasks are short; past this the user has moved on, and the
 * network will not call back about an abandoned or screened-out session — so a
 * row that lingers `pending` forever is just noise. A late callback still
 * credits an expired row (its `txId` is still null), so nothing is lost.
 */
const REWARD_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

function rowToRewardEvent(row: any): RewardEvent {
  const status = row.status;
  const createdAt = row.createdAt;
  // Derive expiry at read time — no background job, and a callback that then
  // arrives flips the same row to credited.
  const expired =
    status === "pending" && Date.now() - new Date(createdAt).getTime() > REWARD_SESSION_TTL_MS;
  return {
    id: row.id,
    userId: row.userId,
    provider: row.provider,
    sessionId: row.sessionId ?? null,
    txId: row.txId ?? null,
    rewardUnits: row.rewardUnits ?? 0,
    currencyUsd: row.currencyUsd ?? 0,
    status: expired ? "expired" : status,
    detail: row.detail ?? "",
    createdAt,
    rewardedAt: row.rewardedAt ?? null,
  };
}

/**
 * Open a reward session and hand back its id, before the survey wall is shown.
 *
 * The id is what the network echoes as `transaction_id`, and the callback finds
 * the session by it. Writing it first means a reward that races the browser
 * redirect still has a row to land on, and the portal can show "you have a task
 * open" without waiting.
 */
export function createRewardSession(provider: string, userId: string): { id: string; sessionId: string } {
  const id = randomBytes(8).toString("hex");
  const sessionId = randomBytes(12).toString("hex");
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      INSERT INTO reward_events (id, userId, provider, sessionId, status, createdAt)
      VALUES (?, ?, ?, ?, 'pending', ?)
    `)
    .run(id, userId, provider, sessionId, now);
  return { id, sessionId };
}

/**
 * A template placeholder that a network failed to expand, e.g. the literal
 * `{sub_id}` when a postback URL names the wrong placeholder. It is not a
 * session id and must never be treated as one: every such callback would share
 * the same string, so the first would create a row under it and every later
 * user's reward would be attributed to that first account.
 */
function isUnusableSessionId(id: string | null | undefined): boolean {
  return !id || id.includes("{") || id.includes("}");
}

/** The user a reward session belongs to, by the `transaction_id` the network echoes back. */
export function getRewardSessionUserId(provider: string, sessionId: string): string | null {
  if (isUnusableSessionId(sessionId)) return null;
  const row = getDb()
    .prepare("SELECT userId FROM reward_events WHERE provider = ? AND sessionId = ? LIMIT 1")
    .get(provider, sessionId) as any;
  return row?.userId ?? null;
}

/** Units already granted to a user from tasks since a moment — backs the daily cap. */
export function getRewardEarnedSince(userId: string, sinceIso: string): number {
  const row = getDb()
    .prepare(`
      SELECT COALESCE(SUM(rewardUnits), 0) AS units
        FROM reward_events
       WHERE userId = ? AND status = 'credited' AND rewardedAt >= ?
    `)
    .get(userId, sinceIso) as any;
  return Number(row?.units ?? 0);
}

export interface RewardCreditInput {
  provider: string;
  /** The `transaction_id` the callback carried; finds the session. */
  sessionId: string | null;
  /**
   * Our user id as the network echoed it back, used only when `sessionId` finds
   * no open session — a postback template that echoes the wrong placeholder
   * would otherwise drop a real reward. Checked against a real account first.
   */
  fallbackUserId?: string | null;
  /** The network's own transaction id — the dedup key. */
  txId: string;
  /** Units to grant (tokens, or micro-USD for credit) after the operator's rate. */
  rewardUnits: number;
  currencyUsd: number;
  kind: "tokens" | "credit";
  /** Days an earned token grant lasts; 0/undefined = never expires. */
  tokenTtlDays?: number;
  /** A partial reward (screened out of a survey) is recorded but flagged. */
  screened?: boolean;
  detail?: string;
}

/** Grant a completed task's reward exactly once, or reverse one already granted. */
export type RewardOutcome =
  | { ok: true; credited: boolean; duplicate: boolean; userId: string; rewardUnits: number }
  | { ok: false; error: "no_session" | "reversal_no_credit" };

/**
 * Credit a task reward once, keyed by the network's `txId`.
 *
 * One `reward_events` row per task, created when the session opened (`pending`,
 * `txId` NULL). This fills that row in place: the UNIQUE(provider, txId) index
 * makes a retried callback a no-op rather than a second grant, and a callback
 * that names no open session is refused. A reversal flips the credited row and
 * takes its units back; reversing something never credited is a harmless no-op.
 */
export function creditReward(input: RewardCreditInput): RewardOutcome {
  const db = getDb();
  return db.transaction(() => {
    let userId = input.sessionId ? getRewardSessionUserId(input.provider, input.sessionId) : null;
    // Fallback: a postback template that echoed the wrong placeholder leaves the
    // session unfindable, but the id the network has for our user is our own id,
    // so a reward still lands rather than vanishing. Confirmed against a real
    // account — a stray or spoofed value attributes nothing.
    if (!userId && input.fallbackUserId && getUserById(input.fallbackUserId)) {
      userId = input.fallbackUserId;
    }
    if (!userId) return { ok: false as const, error: "no_session" as const };

    // Already handled this exact transaction? (Another callback, or a retry.)
    const dup = db
      .prepare("SELECT * FROM reward_events WHERE provider = ? AND txId = ? LIMIT 1")
      .get(input.provider, input.txId) as any;
    if (dup) {
      const ev = rowToRewardEvent(dup);
      return { ok: true as const, credited: false, duplicate: true, userId: ev.userId, rewardUnits: ev.rewardUnits };
    }

    const now = new Date().toISOString();
    const units = Math.max(0, Math.round(input.rewardUnits));
    const status = input.screened ? "screened" : "credited";
    const detail = (input.detail ?? "").slice(0, 300);

    // The open session row for this provider+session, not yet rewarded. A
    // placeholder that never expanded names no session, so it is skipped here
    // rather than matched — see isUnusableSessionId.
    const sessionRow = isUnusableSessionId(input.sessionId)
      ? null
      : db
          .prepare("SELECT id FROM reward_events WHERE provider = ? AND sessionId = ? AND txId IS NULL LIMIT 1")
          .get(input.provider, input.sessionId) as any;

    if (sessionRow) {
      stmt(`
        UPDATE reward_events SET txId = ?, rewardUnits = ?, currencyUsd = ?, status = ?, detail = ?, rewardedAt = ?
         WHERE id = ?
      `).run(input.txId, units, input.currencyUsd, status, detail, now, sessionRow.id);
    } else {
      // No open session (e.g. a reward the user earned before we tracked the
      // session); record it against the user so the books and cap still see it.
      stmt(`
        INSERT INTO reward_events (id, userId, provider, sessionId, txId, rewardUnits, currencyUsd, status, detail, createdAt, rewardedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(randomBytes(8).toString("hex"), userId, input.provider, input.sessionId, input.txId, units, input.currencyUsd, status, detail, now, now);
    }

    if (units > 0 && !input.screened) {
      if (input.kind === "credit") {
        adjustWallet(userId, units, "topup", `reward:${input.provider}:${input.txId}`);
      } else {
        // A dated grant, not the lifetime counter: what is earned raises the
        // daily allowance only while unspent and unexpired, and is drawn down as
        // the user spends. See the grants block above.
        addTokenGrant({
          userId,
          source: `reward:${input.provider}`,
          ref: input.txId,
          amount: units,
          ttlDays: input.tokenTtlDays ?? 0,
        });
        stmt("UPDATE users SET giftTokensGranted = COALESCE(giftTokensGranted, 0) + ?, updatedAt = ? WHERE id = ?")
          .run(units, now, userId);
      }
    }
    return { ok: true as const, credited: units > 0 && !input.screened, duplicate: false, userId, rewardUnits: units };
  })();
}

/** Take back a task reward the network reversed. Returns the units debited (0 if none stood). */
export function reverseReward(provider: string, txId: string, reason: string): { ok: boolean; userId: string | null; debited: number } {
  const db = getDb();
  return db.transaction(() => {
    const row = db
      .prepare("SELECT * FROM reward_events WHERE provider = ? AND txId = ? LIMIT 1")
      .get(provider, txId) as any;
    if (!row) return { ok: false, userId: null, debited: 0 };
    const ev = rowToRewardEvent(row);
    if (ev.status !== "credited") return { ok: true, userId: ev.userId, debited: 0 };

    const now = new Date().toISOString();
    stmt("UPDATE reward_events SET status = 'reversed', detail = ? WHERE id = ?")
      .run(reason.slice(0, 300), ev.id);
    const units = ev.rewardUnits;

    // Take back from the grant this completion created, and only what it still
    // holds — the part already spent is gone and must not be clawed back twice.
    // `giftTokensGranted` tracks the same figure so the two never drift.
    const revoked = revokeTokenGrant(ev.userId, `reward:${provider}`, txId, units);
    if (revoked > 0) {
      stmt("UPDATE users SET giftTokensGranted = MAX(0, COALESCE(giftTokensGranted,0) - ?), updatedAt = ? WHERE id = ?")
        .run(revoked, now, ev.userId);
    }
    // A credit-kind reward topped up the wallet, which is separate money with its
    // own ledger row; the token grant above is a no-op for it.
    adjustWallet(ev.userId, -units, "adjustment", `reward-reversal:${provider}:${txId}`);
    return { ok: true, userId: ev.userId, debited: units };
  })();
}

/** A user's own task history, newest first, for the portal. */
export function getRewardEvents(userId: string, limit = 30): RewardEvent[] {
  const safe = Number.isFinite(limit) && limit > 0 ? Math.min(200, Math.floor(limit)) : 30;
  return (
    getDb()
      .prepare("SELECT * FROM reward_events WHERE userId = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?")
      .all(userId, safe) as any[]
  ).map(rowToRewardEvent);
}

/** Every task outcome across the install, newest first, for the admin view. */
export function getAllRewardEvents(limit = 200): RewardEvent[] {
  return (
    getDb()
      .prepare("SELECT * FROM reward_events ORDER BY createdAt DESC, rowid DESC LIMIT ?")
      .all(limit) as any[]
  ).map(rowToRewardEvent);
}

/**
 * One row per account that has ever opened a task, for the admin's "Survey
 * earnings" view: what they earned, in both currencies, and how often they
 * actually finished.
 *
 * `credited` and `earnedUnits` count only rows the network paid for. `attempts`
 * is every session opened, so `attempts - credited` is the abandoned/screened
 * gap — the figure that shows whether the panel is worth anything to this
 * audience, which a pure "total earned" list hides.
 *
 * A reversed row still counts in `attempts` but not `credited`, because what it
 * paid was taken back.
 */
export interface RewardEarner {
  userId: string;
  email: string | null;
  displayName: string | null;
  /** Every session this account opened, any status. */
  attempts: number;
  /** Sessions the network paid for and were not reversed. */
  credited: number;
  /** Sessions the user was screened out of. */
  screened: number;
  /** Sessions opened and abandoned, read as expired at query time. */
  expired: number;
  /** Units credited, after any reversal subtraction. */
  earnedUnits: number;
  /**
   * What the networks reported as revenue, in **micro-USD** (a whole dollar is
   * 1,000,000) — the unit `reward_events.currencyUsd` stores. Named for that so
   * a caller cannot mistake it for dollars and print a number a million times
   * too large; divide by 1e6 for display.
   */
  earnedUsdMicros: number;
  /** Per-network breakdown, so the operator can see which one pays. */
  byProvider: { provider: string; credited: number; units: number; usdMicros: number }[];
  lastActivityAt: string;
}

export function getRewardEarners(): RewardEarner[] {
  const db = getDb();
  const now = Date.now();
  const rows = db
    .prepare(`
      SELECT e.userId, e.provider, e.status, e.rewardUnits, e.currencyUsd, e.createdAt,
             u.email, u.displayName
        FROM reward_events e
        LEFT JOIN users u ON u.id = e.userId
       ORDER BY e.createdAt DESC, e.rowid DESC
    `)
    .all() as any[];

  const byUser = new Map<string, RewardEarner>();
  for (const r of rows) {
    let agg = byUser.get(r.userId);
    if (!agg) {
      agg = {
        userId: r.userId,
        email: r.email ?? null,
        displayName: r.displayName ?? null,
        attempts: 0, credited: 0, screened: 0, expired: 0,
        earnedUnits: 0, earnedUsdMicros: 0, byProvider: [], lastActivityAt: r.createdAt,
      };
      byUser.set(r.userId, agg);
    }
    // Expiry is derived at read time here for the same reason rowToRewardEvent
    // does it: no background job, and a late callback still flips the row.
    const expired =
      r.status === "pending" && now - new Date(r.createdAt).getTime() > REWARD_SESSION_TTL_MS;
    const status = expired ? "expired" : r.status;

    agg.attempts++;
    if (status === "screened") agg.screened++;
    if (status === "expired") agg.expired++;
    if (status === "credited" || status === "reversed") {
      const sign = status === "reversed" ? -1 : 1;
      const units = Number(r.rewardUnits ?? 0) * sign;
      const usdMicros = Number(r.currencyUsd ?? 0) * sign;
      agg.earnedUnits += units;
      agg.earnedUsdMicros += usdMicros;
      if (status === "credited") agg.credited++;
      let p = agg.byProvider.find((x) => x.provider === r.provider);
      if (!p) {
        p = { provider: r.provider, credited: 0, units: 0, usdMicros: 0 };
        agg.byProvider.push(p);
      }
      p.units += units;
      p.usdMicros += usdMicros;
      if (status === "credited") p.credited++;
    }
  }
  return [...byUser.values()].sort((a, b) => b.earnedUnits - a.earnedUnits || b.attempts - a.attempts);
}
