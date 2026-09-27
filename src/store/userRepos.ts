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
 * same transaction — so the ledger is always the sum of truth and a payment
 * gateway added later only inserts a `topup` row.
 */
import { randomBytes } from "node:crypto";
import { getDb } from "./db.js";
import { getApiKeyById, setChargeUsageHook } from "./repos.js";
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

/** The stored `salt:hash`, or null for an OAuth-only account. Never leaves this layer. */
export function getPasswordHash(userId: string): string | null {
  const row = getDb().prepare("SELECT passwordHash FROM users WHERE id = ?").get(userId) as any;
  return row?.passwordHash ?? null;
}

export interface NewUser {
  email?: string | null;
  /** Pre-hashed `salt:hash` from `hashPassword`, or null for OAuth-only. */
  passwordHash?: string | null;
  displayName?: string;
  role?: UserRole;
  emailVerified?: boolean;
}

export function createUser(data: NewUser): User {
  const db = getDb();
  const now = new Date().toISOString();
  const id = randomBytes(8).toString("hex");
  const email = data.email ? data.email.trim().toLowerCase() : null;

  db.prepare(`
    INSERT INTO users (id, email, passwordHash, passwordSalt, displayName, role, emailVerified, disabled, createdAt, updatedAt)
    VALUES (?, ?, ?, NULL, ?, ?, ?, 0, ?, ?)
  `).run(
    id,
    email,
    data.passwordHash ?? null,
    data.displayName?.trim() || (email ? email.split("@")[0] : "User"),
    data.role === "admin" ? "admin" : "user",
    data.emailVerified ? 1 : 0,
    now,
    now
  );

  // Every user gets a wallet row up front, so a balance read never has to cope
  // with its absence.
  db.prepare("INSERT OR IGNORE INTO wallets (userId, balanceMicros, updatedAt) VALUES (?, 0, ?)").run(id, now);

  return getUserById(id)!;
}

export function updateUser(
  id: string,
  patch: Partial<{ displayName: string; role: UserRole; disabled: boolean; passwordHash: string | null; emailVerified: boolean }>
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

  if (sets.length === 0) return existing;
  sets.push("updatedAt = ?");
  vals.push(now, id);
  db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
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
// OAuth identities
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Find the user behind a social identity, or link/create one.
 *
 * Order matters: an existing link wins; otherwise, if the social email matches a
 * known account, link to it (so a user who signed up by email can also sign in
 * with Google on the same address); otherwise create a fresh account. The new
 * account is created email-verified — the provider already verified it.
 */
export function findOrCreateOAuthUser(
  provider: OAuthProviderId,
  providerUserId: string,
  email: string | null,
  displayName: string
): User {
  const db = getDb();
  const link = db
    .prepare("SELECT userId FROM user_oauth WHERE provider = ? AND providerUserId = ?")
    .get(provider, providerUserId) as any;
  if (link) {
    const user = getUserById(link.userId);
    if (user) return user;
  }

  let user = email ? getUserByEmail(email) : null;
  if (!user) {
    user = createUser({ email, displayName, emailVerified: true });
  }

  db.prepare(`
    INSERT OR IGNORE INTO user_oauth (provider, providerUserId, userId, email, createdAt)
    VALUES (?, ?, ?, ?, ?)
  `).run(provider, providerUserId, user.id, email ? email.trim().toLowerCase() : null, new Date().toISOString());

  return user;
}

// ────────────────────────────────────────────────────────────────────────────────
// Wallet + ledger
// ────────────────────────────────────────────────────────────────────────────────

export function getWallet(userId: string): Wallet {
  const db = getDb();
  const row = db.prepare("SELECT * FROM wallets WHERE userId = ?").get(userId) as any;
  if (row) return { userId: row.userId, balanceMicros: row.balanceMicros, updatedAt: row.updatedAt };
  // A user always has a wallet, but be defensive for a row that predates its creation.
  const now = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO wallets (userId, balanceMicros, updatedAt) VALUES (?, 0, ?)").run(userId, now);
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
    db.prepare("INSERT OR IGNORE INTO wallets (userId, balanceMicros, updatedAt) VALUES (?, 0, ?)").run(userId, now);
    const current = (db.prepare("SELECT balanceMicros FROM wallets WHERE userId = ?").get(userId) as any).balanceMicros as number;
    let next = current + Math.round(amountMicros);
    if (next < 0) next = 0;
    db.prepare("UPDATE wallets SET balanceMicros = ?, updatedAt = ? WHERE userId = ?").run(next, now, userId);
    db.prepare(`
      INSERT INTO credit_transactions (id, userId, amountMicros, type, ref, balanceAfterMicros, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(txId, userId, Math.round(amountMicros), type, ref, next, now);
    return next;
  });

  return run();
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

export interface CatalogInput {
  title?: string;
  description?: string;
  visibility?: CatalogVisibility;
  access?: CatalogAccess;
  priceInputPerMTokensMicros?: number;
  priceOutputPerMTokensMicros?: number;
  enabled?: boolean;
}

function clampMicros(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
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
    enabled: input.enabled ?? existing?.enabled ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  db.prepare(`
    INSERT INTO combo_catalog (
      comboName, title, description, visibility, access,
      priceInputPerMTokensMicros, priceOutputPerMTokensMicros, enabled, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(comboName) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      visibility = excluded.visibility,
      access = excluded.access,
      priceInputPerMTokensMicros = excluded.priceInputPerMTokensMicros,
      priceOutputPerMTokensMicros = excluded.priceOutputPerMTokensMicros,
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
    entry.enabled ? 1 : 0,
    entry.createdAt,
    entry.updatedAt
  );

  return entry;
}

export function deleteCatalogEntry(comboName: string): boolean {
  return getDb().prepare("DELETE FROM combo_catalog WHERE comboName = ?").run(comboName).changes > 0;
}

// ────────────────────────────────────────────────────────────────────────────────
// Pricing + billing hook
// ────────────────────────────────────────────────────────────────────────────────

/** Micro-USD cost of one call against a paid combo. Free/absent combos cost 0. */
export function costMicros(comboName: string, promptTokens: number, completionTokens: number): number {
  const entry = getCatalogEntry(comboName);
  if (!entry || entry.access !== "paid") return 0;
  const inCost = (Math.max(0, promptTokens) * entry.priceInputPerMTokensMicros) / TOKENS_PER_MILLION;
  const outCost = (Math.max(0, completionTokens) * entry.priceOutputPerMTokensMicros) / TOKENS_PER_MILLION;
  return Math.round(inCost + outCost);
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
  usageId: string
): void {
  const key = getApiKeyById(apiKeyId);
  if (!key || !key.userId) return; // operator key — no wallet
  const cost = costMicros(comboName, promptTokens, completionTokens);
  if (cost <= 0) return;
  adjustWallet(key.userId, -cost, "debit", `usage:${usageId}:${comboName}`);
}

/** Whether a user's wallet can still afford a paid request. */
export function hasCredit(userId: string): boolean {
  return getWallet(userId).balanceMicros > 0;
}

/** Register the billing hook into the usage-logging path. Called once at startup. */
export function installBilling(): void {
  setChargeUsageHook(chargeForUsage);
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
  /** Micro-USD spent on paid combos in the window. */
  spendMicros: number;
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
export function getUserUsage(userId: string, sinceHours = 24): UserUsage {
  const db = getDb();
  const hours = Number.isFinite(sinceHours) && sinceHours > 0 ? sinceHours : 24;
  const since = new Date(Date.now() - hours * 3600_000).toISOString();

  const row = db
    .prepare(`
      SELECT
        COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(u.promptTokens), 0) AS promptTokens,
        COALESCE(SUM(u.completionTokens), 0) AS completionTokens,
        COALESCE(SUM(
          CASE WHEN c.access = 'paid' THEN
            (u.promptTokens * COALESCE(c.priceInputPerMTokensMicros, 0)
             + u.completionTokens * COALESCE(c.priceOutputPerMTokensMicros, 0)) / 1000000.0
          ELSE 0 END
        ), 0) AS spendMicros
      FROM usage u
      JOIN api_keys k ON k.id = u.apiKeyId
      LEFT JOIN combo_catalog c ON c.comboName = u.combo
      WHERE k.userId = ? AND u.ts >= ?
    `)
    .get(userId, since) as any;

  return {
    requests: row?.requests ?? 0,
    failures: row?.failures ?? 0,
    promptTokens: row?.promptTokens ?? 0,
    completionTokens: row?.completionTokens ?? 0,
    spendMicros: Math.round(row?.spendMicros ?? 0),
  };
}

/** A user's recent usage rows, for the portal Usage tab. */
export function getUserUsageLogs(userId: string, limit = 100): any[] {
  const db = getDb();
  const safe = Number.isFinite(limit) && limit > 0 ? Math.min(1000, Math.floor(limit)) : 100;
  return db
    .prepare(`
      SELECT u.ts, u.combo, u.model, u.status, u.latencyMs, u.promptTokens, u.completionTokens, k.label AS keyLabel
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE k.userId = ?
      ORDER BY u.ts DESC LIMIT ?
    `)
    .all(userId, safe);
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
    db.prepare("DELETE FROM email_tokens WHERE userId = ? AND kind = ? AND usedAt IS NULL").run(userId, kind);
    db.prepare(`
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
  db.prepare("UPDATE email_tokens SET usedAt = ? WHERE id = ?").run(now, row.id);
  return row.userId;
}

/** Drop expired or used codes. Swept on the same timer as replay state. */
export function pruneEmailTokens(): number {
  const db = getDb();
  const now = Date.now();
  return db.prepare("DELETE FROM email_tokens WHERE expiresAt < ? OR usedAt IS NOT NULL").run(now).changes;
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
  db.prepare(`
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
    db.prepare("UPDATE topup_requests SET status = ?, adminNote = ?, resolvedAt = ? WHERE id = ?").run(
      approve ? "approved" : "rejected",
      adminNote.slice(0, 500),
      now,
      id
    );
    if (approve) {
      adjustWallet(existing.userId, existing.amountMicros, "topup", `request:${id}`);
    }
  });
  run();
  return getTopupRequest(id);
}
