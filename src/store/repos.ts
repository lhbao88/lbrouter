import { getDb } from "./db.js";
import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import { config } from "../config.js";
import { DEFAULT_CONNECTION_STATS } from "../types.js";
import type {
  Connection,
  ConnectionStats,
  Proxy,
  Combo,
  ApiKey,
  UsageLog,
  ModelInfo,
} from "../types.js";

// ────────────────────────────────────────────────────────────────────────────────
// Encryption helpers
// ────────────────────────────────────────────────────────────────────────────────

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function encrypt(text: string): string {
  const iv = randomBytes(IV_LENGTH);
  const key = Buffer.from(config.ENCRYPTION_KEY, "hex");
  const cipher = createCipheriv(ALGORITHM, key, iv);

  let encrypted = cipher.update(text, "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag();

  return iv.toString("hex") + authTag.toString("hex") + encrypted;
}

function decrypt(encrypted: string): string {
  const iv = Buffer.from(encrypted.slice(0, IV_LENGTH * 2), "hex");
  const authTag = Buffer.from(
    encrypted.slice(IV_LENGTH * 2, IV_LENGTH * 2 + AUTH_TAG_LENGTH * 2),
    "hex"
  );
  const ciphertext = encrypted.slice(IV_LENGTH * 2 + AUTH_TAG_LENGTH * 2);

  const key = Buffer.from(config.ENCRYPTION_KEY, "hex");
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(ciphertext, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Rows encrypted with a previous ENCRYPTION_KEY cannot be decrypted. Returning a
 * marker instead of throwing keeps one unreadable row from breaking every list
 * endpoint — the row shows up as needing re-authentication.
 */
function safeDecryptJson<T>(value: string, fallback: T): { data: T; corrupt: boolean } {
  try {
    return { data: JSON.parse(decrypt(value)) as T, corrupt: false };
  } catch {
    return { data: fallback, corrupt: true };
  }
}

function safeParseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

// ────────────────────────────────────────────────────────────────────────────────
// Proxies
// ────────────────────────────────────────────────────────────────────────────────

function rowToProxy(row: any): Proxy {
  let url = "";
  let corrupt = false;
  try {
    url = decrypt(row.url);
  } catch {
    // Same situation as a connection's credentials: readable again once the
    // original ENCRYPTION_KEY is restored, so say so instead of showing a proxy
    // with a mysteriously empty URL.
    corrupt = true;
  }
  return {
    ...row,
    url,
    isActive: row.isActive === 1,
    strictProxy: row.strictProxy === 1,
    lastError: corrupt
      ? "Proxy URL unreadable (ENCRYPTION_KEY changed) — please re-enter it"
      : row.lastError,
  };
}

export function getAllProxies(): Proxy[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM proxies ORDER BY updatedAt DESC").all();
  return rows.map(rowToProxy);
}

export function getProxyById(id: string): Proxy | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM proxies WHERE id = ?").get(id) as any;
  if (!row) return null;
  return rowToProxy(row);
}

/**
 * Everything a proxy needs, minus the fields that have a sensible default.
 * Without this the caller had to spell out `noProxy`, `isActive` and friends or
 * hit a NOT NULL constraint at runtime.
 */
export type NewProxy = Omit<
  Proxy,
  | "id"
  | "createdAt"
  | "updatedAt"
  | "noProxy"
  | "isActive"
  | "strictProxy"
  | "testStatus"
  | "lastTestedAt"
  | "lastEgressIp"
  | "lastError"
> &
  Partial<
    Pick<
      Proxy,
      | "noProxy"
      | "isActive"
      | "strictProxy"
      | "testStatus"
      | "lastTestedAt"
      | "lastEgressIp"
      | "lastError"
    >
  >;

export function createProxy(data: NewProxy): Proxy {
  const db = getDb();
  const now = new Date().toISOString();
  const id = randomBytes(8).toString("hex");

  const proxy: Proxy = {
    id,
    ...data,
    // These columns are NOT NULL: an omitted field used to throw a constraint
    // error rather than fall back to the schema default.
    noProxy: data.noProxy ?? "",
    isActive: data.isActive ?? true,
    strictProxy: data.strictProxy ?? true,
    testStatus: data.testStatus ?? "unknown",
    lastTestedAt: data.lastTestedAt ?? null,
    lastEgressIp: data.lastEgressIp ?? null,
    lastError: data.lastError ?? null,
    createdAt: now,
    updatedAt: now,
  };

  db.prepare(`
    INSERT INTO proxies (
      id, name, url, type, noProxy, isActive, strictProxy,
      testStatus, lastTestedAt, lastEgressIp, lastError, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    proxy.name,
    encrypt(proxy.url),
    proxy.type,
    proxy.noProxy,
    proxy.isActive ? 1 : 0,
    proxy.strictProxy ? 1 : 0,
    proxy.testStatus,
    proxy.lastTestedAt,
    proxy.lastEgressIp,
    proxy.lastError,
    now,
    now
  );

  return proxy;
}

export function updateProxy(id: string, data: Partial<Proxy>): Proxy | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM proxies WHERE id = ?").get(id) as any;
  if (!row) return null;
  const existing = rowToProxy(row);

  const now = new Date().toISOString();
  const updated: Proxy = { ...existing, ...data, updatedAt: now };

  /**
   * Same rule as connections: an unreadable URL must survive an unrelated edit.
   *
   * rowToProxy reports "" when the ciphertext will not decrypt, and encrypting
   * that back over the row turned "cannot read this yet" into a permanently
   * blank proxy — which then also fails URL parsing everywhere downstream.
   */
  const url = data.url !== undefined ? encrypt(updated.url) : row.url;

  // Synthesized above for a corrupt row, so it must not be written back.
  const lastError = data.lastError !== undefined ? updated.lastError : row.lastError;

  db.prepare(`
    UPDATE proxies SET
      name = ?, url = ?, type = ?, noProxy = ?, isActive = ?, strictProxy = ?,
      testStatus = ?, lastTestedAt = ?, lastEgressIp = ?, lastError = ?, updatedAt = ?
    WHERE id = ?
  `).run(
    updated.name,
    url,
    updated.type,
    updated.noProxy,
    updated.isActive ? 1 : 0,
    updated.strictProxy ? 1 : 0,
    updated.testStatus,
    updated.lastTestedAt,
    updated.lastEgressIp,
    lastError,
    now,
    id
  );

  return { ...updated, lastError };
}

export function deleteProxy(id: string): boolean {
  const db = getDb();

  // Check if any connection references this proxy
  const connections = getAllConnections();
  const referenced = connections.filter((c) => (c.proxyIds || []).includes(id));

  if (referenced.length > 0) {
    throw new Error(
      `Cannot delete proxy: used by ${referenced.length} connection(s): ${referenced.map((c) => c.label).join(", ")}`
    );
  }

  const result = db.prepare("DELETE FROM proxies WHERE id = ?").run(id);
  return result.changes > 0;
}

// ────────────────────────────────────────────────────────────────────────────────
// Connections
// ────────────────────────────────────────────────────────────────────────────────

function rowToConnection(row: any): Connection {
  const { data: credentials, corrupt } = safeDecryptJson(row.credentials, {} as any);

  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    authType: row.authType,
    credentials,
    // Older rows predate the column, hence the fallback rather than a bare read.
    baseUrl: row.baseUrl ?? "",
    proxyIds: safeParseJson<string[]>(row.proxyIds, []),
    proxyStrategy: row.proxyStrategy,
    enabled: row.enabled === 1,
    cooldownUntil: row.cooldownUntil,
    lastError: corrupt
      ? "Credentials unreadable (ENCRYPTION_KEY changed) — please re-enter them"
      : row.lastError,
    weight: typeof row.weight === "number" ? row.weight : 1,
    priority: typeof row.priority === "number" ? row.priority : 0,
    models: safeParseJson<ModelInfo[]>(row.models, []),
    stats: { ...DEFAULT_CONNECTION_STATS, ...safeParseJson(row.stats, {}) },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getAllConnections(): Connection[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM connections ORDER BY priority ASC, updatedAt DESC")
    .all();
  return rows.map(rowToConnection);
}

export function getConnectionById(id: string): Connection | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as any;
  if (!row) return null;
  return rowToConnection(row);
}

export function getConnectionsByProvider(provider: string): Connection[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT * FROM connections WHERE provider = ? AND enabled = 1 ORDER BY priority ASC"
    )
    .all(provider);
  return rows.map(rowToConnection);
}

export type NewConnection = Omit<
  Connection,
  | "id"
  | "createdAt"
  | "updatedAt"
  | "stats"
  | "enabled"
  | "proxyIds"
  | "proxyStrategy"
  | "cooldownUntil"
  | "lastError"
  | "weight"
  | "priority"
  | "models"
  | "baseUrl"
> &
  Partial<
    Pick<
      Connection,
      | "stats"
      | "enabled"
      | "proxyIds"
      | "proxyStrategy"
      | "cooldownUntil"
      | "lastError"
      | "weight"
      | "priority"
      | "models"
      | "baseUrl"
    >
  >;

export function createConnection(data: NewConnection): Connection {
  const db = getDb();
  const now = new Date().toISOString();
  const id = randomBytes(8).toString("hex");

  const conn: Connection = {
    id,
    ...data,
    // A new connection defaults to usable — omitting this used to store it as
    // disabled, which silently hid it from every routing query.
    enabled: data.enabled ?? true,
    baseUrl: data.baseUrl ?? "",
    proxyIds: data.proxyIds ?? [],
    proxyStrategy: data.proxyStrategy ?? "none",
    cooldownUntil: data.cooldownUntil ?? null,
    lastError: data.lastError ?? null,
    weight: data.weight ?? 1,
    priority: data.priority ?? 0,
    models: data.models ?? [],
    stats: data.stats ?? { ...DEFAULT_CONNECTION_STATS },
    createdAt: now,
    updatedAt: now,
  };

  db.prepare(`
    INSERT INTO connections (
      id, provider, label, authType, credentials, baseUrl, proxyIds, proxyStrategy,
      enabled, cooldownUntil, lastError, weight, priority, models, stats, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    conn.provider,
    conn.label,
    conn.authType,
    encrypt(JSON.stringify(conn.credentials)),
    conn.baseUrl,
    JSON.stringify(conn.proxyIds || []),
    conn.proxyStrategy || "none",
    conn.enabled ? 1 : 0,
    conn.cooldownUntil,
    conn.lastError,
    conn.weight,
    conn.priority,
    JSON.stringify(conn.models),
    JSON.stringify(conn.stats),
    now,
    now
  );

  return conn;
}

export function updateConnection(id: string, data: Partial<Connection>): Connection | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as any;
  if (!row) return null;
  const existing = rowToConnection(row);

  const now = new Date().toISOString();
  const updated: Connection = { ...existing, ...data, updatedAt: now };

  /**
   * Never re-encrypt credentials the caller did not supply.
   *
   * When the stored ciphertext cannot be decrypted — an ENCRYPTION_KEY that
   * changed, a restored .env — rowToConnection reports `{}` so one bad row does
   * not break every list endpoint. Feeding that back through here on an unrelated
   * update (a rename, an enable toggle, a stats reset) encrypted `{}` over the
   * original ciphertext and destroyed a credential that was merely unreadable:
   * putting the right key back could no longer recover it.
   *
   * Reusing the stored column verbatim also avoids re-encrypting a working
   * credential on every single update, which is pointless churn.
   */
  const credentials =
    data.credentials !== undefined
      ? encrypt(JSON.stringify(updated.credentials))
      : row.credentials;

  /**
   * lastError is synthesized for a corrupt row, so it must not be written back
   * either — otherwise the "please re-enter them" marker becomes the permanent
   * stored error even after the key is restored.
   */
  const lastError = data.lastError !== undefined ? updated.lastError : row.lastError;

  db.prepare(`
    UPDATE connections SET
      provider = ?, label = ?, authType = ?, credentials = ?, baseUrl = ?, proxyIds = ?, proxyStrategy = ?,
      enabled = ?, cooldownUntil = ?, lastError = ?, weight = ?, priority = ?, models = ?,
      stats = ?, updatedAt = ?
    WHERE id = ?
  `).run(
    updated.provider,
    updated.label,
    updated.authType,
    credentials,
    updated.baseUrl ?? "",
    JSON.stringify(updated.proxyIds || []),
    updated.proxyStrategy,
    updated.enabled ? 1 : 0,
    updated.cooldownUntil,
    lastError,
    updated.weight ?? 1,
    updated.priority ?? 0,
    JSON.stringify(updated.models ?? []),
    JSON.stringify(updated.stats ?? DEFAULT_CONNECTION_STATS),
    now,
    id
  );

  return { ...updated, lastError };
}

/**
 * Fold one request's outcome into the connection's rolling stats.
 * Kept separate from updateConnection so hot-path writes stay small.
 */
export function recordConnectionResult(
  id: string,
  outcome: { ok: boolean; latencyMs: number }
): void {
  const existing = getConnectionById(id);
  if (!existing) return;

  const prev = existing.stats;
  // EMA with alpha=0.3 — recent requests dominate without erasing history.
  const avgLatencyMs = prev.avgLatencyMs
    ? Math.round(prev.avgLatencyMs * 0.7 + outcome.latencyMs * 0.3)
    : outcome.latencyMs;

  const stats: ConnectionStats = {
    totalRequests: prev.totalRequests + 1,
    totalFailures: prev.totalFailures + (outcome.ok ? 0 : 1),
    avgLatencyMs,
    lastUsedAt: new Date().toISOString(),
    consecutiveFailures: outcome.ok ? 0 : prev.consecutiveFailures + 1,
  };

  const db = getDb();
  db.prepare("UPDATE connections SET stats = ? WHERE id = ?").run(
    JSON.stringify(stats),
    id
  );
}

export function deleteConnection(id: string): boolean {
  const db = getDb();
  const result = db.prepare("DELETE FROM connections WHERE id = ?").run(id);
  return result.changes > 0;
}

// ────────────────────────────────────────────────────────────────────────────────
// Combos
// ────────────────────────────────────────────────────────────────────────────────

function rowToCombo(row: any): Combo {
  return {
    name: row.name,
    strategy: row.strategy,
    models: safeParseJson<string[]>(row.models, []),
    judgeModel: row.judgeModel ?? undefined,
    stickyLimit: row.stickyLimit ?? 1,
    tuning: row.tuning ? safeParseJson(row.tuning, undefined) : undefined,
    weights: row.weights ? safeParseJson<number[]>(row.weights, []) : undefined,
    description: row.description ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getAllCombos(): Combo[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM combos ORDER BY updatedAt DESC").all();
  return rows.map(rowToCombo);
}

export function getComboByName(name: string): Combo | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM combos WHERE name = ?").get(name) as any;
  if (!row) return null;
  return rowToCombo(row);
}

export function createCombo(data: Omit<Combo, "createdAt" | "updatedAt">): Combo {
  const db = getDb();
  const now = new Date().toISOString();

  const combo: Combo = {
    ...data,
    createdAt: now,
    updatedAt: now,
  };

  db.prepare(`
    INSERT INTO combos (name, strategy, models, judgeModel, stickyLimit, tuning, weights, description, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.name,
    data.strategy,
    JSON.stringify(data.models),
    data.judgeModel || null,
    data.stickyLimit || 1,
    data.tuning ? JSON.stringify(data.tuning) : null,
    data.weights ? JSON.stringify(data.weights) : null,
    data.description || null,
    now,
    now
  );

  return combo;
}

export function updateCombo(name: string, data: Partial<Combo>): Combo | null {
  const db = getDb();
  const existing = getComboByName(name);
  if (!existing) return null;

  const now = new Date().toISOString();
  const nextName = typeof data.name === "string" && data.name.trim() ? data.name.trim() : existing.name;
  const updated: Combo = { ...existing, ...data, name: nextName, updatedAt: now };

  /**
   * `name` is the primary key, so a rename has to be written explicitly.
   *
   * The UPDATE used to leave the column out while this function still returned
   * the new name: a rename reported success, changed nothing in the database,
   * and the caller then held a Combo whose name matched no row at all.
   */
  if (nextName !== existing.name && getComboByName(nextName)) {
    throw new Error(`A combo named '${nextName}' already exists`);
  }

  db.prepare(`
    UPDATE combos SET
      name = ?, strategy = ?, models = ?, judgeModel = ?, stickyLimit = ?, tuning = ?,
      weights = ?, description = ?, updatedAt = ?
    WHERE name = ?
  `).run(
    nextName,
    updated.strategy,
    JSON.stringify(updated.models),
    updated.judgeModel || null,
    updated.stickyLimit || 1,
    updated.tuning ? JSON.stringify(updated.tuning) : null,
    updated.weights ? JSON.stringify(updated.weights) : null,
    updated.description || null,
    now,
    name
  );

  return updated;
}

export function deleteCombo(name: string): boolean {
  const db = getDb();
  const result = db.prepare("DELETE FROM combos WHERE name = ?").run(name);
  return result.changes > 0;
}

// ────────────────────────────────────────────────────────────────────────────────
// API Keys
// ────────────────────────────────────────────────────────────────────────────────

function rowToApiKey(row: any): ApiKey {
  return {
    id: row.id,
    keyHash: row.keyHash,
    label: row.label,
    keyPreview: row.keyPreview || "",
    lastUsedAt: row.lastUsedAt ?? null,
    requestCount: row.requestCount ?? 0,
    enabled: row.enabled === undefined ? true : row.enabled === 1,
    createdAt: row.createdAt,
  };
}

export function createApiKey(label: string): { key: string; apiKey: ApiKey } {
  const db = getDb();
  const key = `br_${randomBytes(24).toString("hex")}`;
  const keyHash = sha256(key);
  const keyPreview = `${key.slice(0, 11)}…${key.slice(-4)}`;
  const id = randomBytes(8).toString("hex");
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO api_keys (id, keyHash, label, keyPreview, lastUsedAt, requestCount, enabled, createdAt)
    VALUES (?, ?, ?, ?, NULL, 0, 1, ?)
  `).run(id, keyHash, label, keyPreview, now);

  return {
    key,
    apiKey: {
      id,
      keyHash,
      label,
      keyPreview,
      lastUsedAt: null,
      requestCount: 0,
      enabled: true,
      createdAt: now,
    },
  };
}

export function validateApiKey(key: string): ApiKey | null {
  const db = getDb();
  const keyHash = sha256(key);
  const row = db.prepare("SELECT * FROM api_keys WHERE keyHash = ?").get(keyHash) as any;
  if (!row) return null;

  const apiKey = rowToApiKey(row);
  if (!apiKey.enabled) return null;

  // Track usage (best effort — never block the request on this)
  try {
    db.prepare(
      "UPDATE api_keys SET lastUsedAt = ?, requestCount = requestCount + 1 WHERE id = ?"
    ).run(new Date().toISOString(), apiKey.id);
  } catch {
    /* ignore */
  }

  return apiKey;
}

export function getAllApiKeys(): ApiKey[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM api_keys ORDER BY createdAt DESC").all();
  return rows.map(rowToApiKey);
}

export function updateApiKey(id: string, data: Partial<ApiKey>): ApiKey | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id) as any;
  if (!row) return null;

  const updated = { ...rowToApiKey(row), ...data };
  db.prepare("UPDATE api_keys SET label = ?, enabled = ? WHERE id = ?").run(
    updated.label,
    updated.enabled ? 1 : 0,
    id
  );
  return updated;
}

export function deleteApiKey(id: string): boolean {
  const db = getDb();
  const result = db.prepare("DELETE FROM api_keys WHERE id = ?").run(id);
  return result.changes > 0;
}

// ────────────────────────────────────────────────────────────────────────────────
// Usage logs
// ────────────────────────────────────────────────────────────────────────────────

export function logUsage(data: Omit<UsageLog, "id">): void {
  const db = getDb();
  const id = randomBytes(8).toString("hex");

  db.prepare(`
    INSERT INTO usage (
      id, ts, combo, model, provider, connectionId, proxyId,
      status, latencyMs, promptTokens, completionTokens, error, apiKeyId
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    data.ts,
    data.combo,
    data.model,
    data.provider,
    data.connectionId,
    data.proxyId,
    data.status,
    data.latencyMs,
    data.promptTokens,
    data.completionTokens,
    data.error ?? null,
    data.apiKeyId ?? null
  );
}

/** A usage row plus the label of the key that made the request, for display. */
export type UsageLogView = UsageLog & { keyLabel: string | null };

export function getUsageLogs(limit = 100): UsageLogView[] {
  const db = getDb();
  // Clamped here as well as at the route: a negative LIMIT means *unlimited* in
  // SQLite, so an unclamped caller anywhere would load the whole table.
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100;
  return db
    .prepare(`
      SELECT u.*, k.label AS keyLabel
      FROM usage u LEFT JOIN api_keys k ON k.id = u.apiKeyId
      ORDER BY u.ts DESC LIMIT ?
    `)
    .all(safeLimit) as UsageLogView[];
}

export interface UsageSummary {
  totals: {
    requests: number;
    successes: number;
    failures: number;
    promptTokens: number;
    completionTokens: number;
    avgLatencyMs: number;
  };
  byProvider: Array<{
    provider: string;
    requests: number;
    failures: number;
    promptTokens: number;
    completionTokens: number;
    avgLatencyMs: number;
  }>;
  byModel: Array<{ model: string; requests: number; failures: number }>;
  /** Spend per client key, so a runaway app can be identified from the log. */
  byKey: Array<{
    apiKeyId: string | null;
    keyLabel: string | null;
    requests: number;
    failures: number;
    promptTokens: number;
    completionTokens: number;
  }>;
  daily: Array<{ day: string; requests: number; failures: number }>;
}

export function getUsageSummary(sinceHours = 24 * 7): UsageSummary {
  const db = getDb();
  // new Date(NaN).toISOString() throws, which would surface as a bare 500.
  const hours = Number.isFinite(sinceHours) && sinceHours > 0 ? sinceHours : 24 * 7;
  const since = new Date(Date.now() - hours * 3600_000).toISOString();

  const totals = db
    .prepare(`
      SELECT
        COUNT(*) AS requests,
        SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 1 ELSE 0 END) AS successes,
        SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(promptTokens), 0) AS promptTokens,
        COALESCE(SUM(completionTokens), 0) AS completionTokens,
        COALESCE(AVG(latencyMs), 0) AS avgLatencyMs
      FROM usage WHERE ts >= ?
    `)
    .get(since) as any;

  const byProvider = db
    .prepare(`
      SELECT provider,
        COUNT(*) AS requests,
        SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(promptTokens), 0) AS promptTokens,
        COALESCE(SUM(completionTokens), 0) AS completionTokens,
        COALESCE(AVG(latencyMs), 0) AS avgLatencyMs
      FROM usage WHERE ts >= ?
      GROUP BY provider ORDER BY requests DESC
    `)
    .all(since) as any[];

  const byModel = db
    .prepare(`
      SELECT model,
        COUNT(*) AS requests,
        SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures
      FROM usage WHERE ts >= ?
      GROUP BY model ORDER BY requests DESC LIMIT 20
    `)
    .all(since) as any[];

  const byKey = db
    .prepare(`
      SELECT u.apiKeyId AS apiKeyId, k.label AS keyLabel,
        COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(u.promptTokens), 0) AS promptTokens,
        COALESCE(SUM(u.completionTokens), 0) AS completionTokens
      FROM usage u LEFT JOIN api_keys k ON k.id = u.apiKeyId
      WHERE u.ts >= ?
      GROUP BY u.apiKeyId ORDER BY requests DESC LIMIT 20
    `)
    .all(since) as any[];

  const daily = db
    .prepare(`
      SELECT substr(ts, 1, 10) AS day,
        COUNT(*) AS requests,
        SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures
      FROM usage WHERE ts >= ?
      GROUP BY day ORDER BY day ASC
    `)
    .all(since) as any[];

  return {
    totals: {
      requests: totals?.requests ?? 0,
      successes: totals?.successes ?? 0,
      failures: totals?.failures ?? 0,
      promptTokens: totals?.promptTokens ?? 0,
      completionTokens: totals?.completionTokens ?? 0,
      avgLatencyMs: Math.round(totals?.avgLatencyMs ?? 0),
    },
    byProvider: byProvider.map((r) => ({ ...r, avgLatencyMs: Math.round(r.avgLatencyMs) })),
    byModel,
    byKey,
    daily,
  };
}

export function clearUsageLogs(): number {
  const db = getDb();
  return db.prepare("DELETE FROM usage").run().changes;
}

/**
 * Drop usage rows older than `days`.
 *
 * The table is append-only on every request and had no expiry at all, so the
 * database grew without bound and the only remedy was a manual "delete
 * everything". A retention window keeps the recent history that the dashboard
 * actually charts.
 */
export function pruneUsageLogs(days: number): number {
  if (!Number.isFinite(days) || days <= 0) return 0;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const db = getDb();
  return db.prepare("DELETE FROM usage WHERE ts < ?").run(cutoff).changes;
}

// ────────────────────────────────────────────────────────────────────────────────
// Settings
// ────────────────────────────────────────────────────────────────────────────────

export function getSetting<T>(key: string, fallback: T): T {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as any;
  if (!row) return fallback;
  return safeParseJson<T>(row.value, fallback);
}

export function setSetting(key: string, value: unknown): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO settings (key, value, updatedAt) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt
  `).run(key, JSON.stringify(value), new Date().toISOString());
}

export function getAllSettings(): Record<string, unknown> {
  const db = getDb();
  const rows = db.prepare("SELECT key, value FROM settings").all() as any[];
  const out: Record<string, unknown> = {};
  for (const row of rows) out[row.key] = safeParseJson(row.value, null);
  return out;
}
