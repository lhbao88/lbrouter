import { getDb } from "./db.js";
import { stmt } from "./stmtCache.js";
import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import { RateLimiter } from "../net/rateLimiter.js";
import { isCloudflareIp } from "../net/cloudflareRanges.js";
import { isDisposableEmail } from "../auth/disposableEmail.js";
import { config } from "../config.js";
import { DEFAULT_CONNECTION_STATS, DEFAULT_COMBO_STATS } from "../types.js";
import type {
  Connection,
  ConnectionStats,
  ConnectionPacing,
  Proxy,
  Combo,
  ComboStats,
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

/**
 * An endpoint's stored request headers, made safe to hand to `fetch`.
 *
 * The column is written only by the admin route, which validates it already —
 * but a database is a file people restore, copy between machines and edit by
 * hand, so what comes back is not assumed to be well-formed. A single bad row
 * must not make the whole connection list throw (the same reasoning as the
 * unreadable-credentials fallback), and a value carrying CR/LF would be rejected
 * by `fetch` on every request rather than on the one that stored it.
 *
 * Everything that does not survive is dropped rather than repaired: a header
 * that is not a plain string is not a header anyone meant to send.
 */
function sanitiseStoredHeaders(value: unknown): Record<string, string> {
  const parsed = typeof value === "string" ? safeParseJson<unknown>(value, {}) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const headers: Record<string, string> = {};
  for (const [name, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof raw !== "string" || !name.trim()) continue;
    if (/[\r\n]/.test(name) || /[\r\n]/.test(raw)) continue;
    headers[name] = raw;
  }
  return headers;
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
  const rows = stmt("SELECT * FROM proxies ORDER BY rowid ASC").all();
  return rows.map(rowToProxy);
}

export function getProxyById(id: string): Proxy | null {
  const db = getDb();
  const row = stmt("SELECT * FROM proxies WHERE id = ?").get(id) as any;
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

  stmt(`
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
  const row = stmt("SELECT * FROM proxies WHERE id = ?").get(id) as any;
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

  stmt(`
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

/**
 * Record that traffic through a proxy just failed at the transport level.
 *
 * The Test button is a snapshot taken when someone pressed it; the state that
 * matters is what real traffic is finding now. A proxy whose egress check passed
 * a week ago kept its green "Working" badge through a run of failed requests,
 * which is precisely how a failing proxy came to look like a working one. Only
 * transport-level failures are written (see `noteProxyFailure` in proxyFetch):
 * a 401 or a 402 from the upstream says nothing about the proxy.
 *
 * Matching is by URL because that is all the request path still knows; several
 * proxy rows may legitimately share one.
 */
export function recordProxyFailure(
  proxyUrl: string,
  error: string,
  outcome: "fail" | "ok" = "fail"
): void {
  for (const proxy of getAllProxies()) {
    if (proxy.url !== proxyUrl) continue;
    // Nothing left to clear.
    if (outcome === "ok" && proxy.testStatus === "ok" && proxy.lastError === null) continue;
    updateProxy(
      proxy.id,
      outcome === "ok"
        ? { testStatus: "ok", lastError: null }
        : {
            testStatus: "fail",
            lastTestedAt: new Date().toISOString(),
            lastError: error.slice(0, 400),
          }
    );
  }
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

  const result = stmt("DELETE FROM proxies WHERE id = ?").run(id);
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
    endpointName: row.endpointName ?? "",
    modelPrefix: row.modelPrefix ?? "",
    headers: sanitiseStoredHeaders(row.headers),
    note: row.note ?? "",
    proxyIds: safeParseJson<string[]>(row.proxyIds, []),
    proxyStrategy: row.proxyStrategy,
    // Rows written before migration022 have no column until it runs; default to
    // the safe answer for an account-login connection that is already pinned.
    proxyPinned:
      row.proxyPinned === 1 ||
      (row.proxyPinned == null && row.authType === "oauth"),
    enabled: row.enabled === 1,
    cooldownUntil: row.cooldownUntil,
    lastError: corrupt
      ? "Credentials unreadable (ENCRYPTION_KEY changed) — please re-enter them"
      : row.lastError,
    weight: typeof row.weight === "number" ? row.weight : 1,
    priority: typeof row.priority === "number" ? row.priority : 0,
    models: safeParseJson<ModelInfo[]>(row.models, []),
    stats: { ...DEFAULT_CONNECTION_STATS, ...safeParseJson(row.stats, {}) },
    // Null (the common case) means "use the category default" — see resolvePacing.
    pacing: safeParseJson<ConnectionPacing | null>(row.pacing, null),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Every connection, in a stable order.
 *
 * Sorted by `createdAt`, not `updatedAt`. Every write stamps `updatedAt` — a
 * test, a cooldown, a rename, a model scan, and the usage counter on every
 * single request — so ordering by it made the list reshuffle itself: a
 * connection jumped to the top the moment it was tested or merely used, and the
 * dashboard reshuffled under the operator's cursor. The order a person reads is
 * a property of when things were added, which nothing rewrites.
 *
 * `priority` still leads, because that is a real routing decision the user made
 * and the list should reflect it.
 *
 * `rowid` breaks the tie, not `createdAt` alone: several connections added in
 * one go share a millisecond, and a timestamp cannot order them. `rowid` is
 * SQLite's own insertion counter — monotonic, never rewritten by an UPDATE, and
 * never renumbered when a row is deleted, so it reports the order things were
 * actually added in. `createdAt` is kept as the leading term because it is what
 * survives a database restored from a dump, where rowids are reassigned.
 */
export function getAllConnections(): Connection[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM connections ORDER BY priority ASC, createdAt ASC, rowid ASC")
    .all();
  return rows.map(rowToConnection);
}

export function getConnectionById(id: string): Connection | null {
  const db = getDb();
  const row = stmt("SELECT * FROM connections WHERE id = ?").get(id) as any;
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
  | "proxyPinned"
  | "cooldownUntil"
  | "lastError"
  | "weight"
  | "priority"
  | "models"
  | "baseUrl"
  | "endpointName"
  | "modelPrefix"
  | "headers"
  | "note"
  | "pacing"
> &
  Partial<
    Pick<
      Connection,
      | "stats"
      | "enabled"
      | "proxyIds"
      | "proxyStrategy"
      | "proxyPinned"
      | "cooldownUntil"
      | "lastError"
      | "weight"
      | "priority"
      | "models"
      | "baseUrl"
      | "endpointName"
      | "modelPrefix"
      | "headers"
      | "note"
      | "pacing"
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
    endpointName: data.endpointName ?? "",
    modelPrefix: data.modelPrefix ?? "",
    headers: data.headers ?? {},
    note: data.note ?? "",
    proxyIds: data.proxyIds ?? [],
    proxyStrategy: data.proxyStrategy ?? "none",
    // Account-login connections are pinned by default: a proxy assigned to one
    // is meant to be the only egress it uses, so a new one is protected without
    // the caller having to remember. API-key connections stay lax.
    proxyPinned: data.proxyPinned ?? data.authType === "oauth",
    cooldownUntil: data.cooldownUntil ?? null,
    lastError: data.lastError ?? null,
    weight: data.weight ?? 1,
    priority: data.priority ?? 0,
    models: data.models ?? [],
    stats: data.stats ?? { ...DEFAULT_CONNECTION_STATS },
    pacing: data.pacing ?? null,
    createdAt: now,
    updatedAt: now,
  };

  stmt(`
    INSERT INTO connections (
      id, provider, label, authType, credentials, baseUrl, endpointName, modelPrefix, note, headers, proxyIds, proxyStrategy,
      proxyPinned, enabled, cooldownUntil, lastError, weight, priority, models, stats, pacing, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    conn.provider,
    conn.label,
    conn.authType,
    encrypt(JSON.stringify(conn.credentials)),
    conn.baseUrl,
    conn.endpointName ?? "",
    conn.modelPrefix ?? "",
    conn.note ?? "",
    JSON.stringify(conn.headers ?? {}),
    JSON.stringify(conn.proxyIds || []),
    conn.proxyStrategy || "none",
    conn.proxyPinned ? 1 : 0,
    conn.enabled ? 1 : 0,
    conn.cooldownUntil,
    conn.lastError,
    conn.weight,
    conn.priority,
    JSON.stringify(conn.models),
    JSON.stringify(conn.stats),
    conn.pacing ? JSON.stringify(conn.pacing) : null,
    now,
    now
  );

  return conn;
}

export function updateConnection(id: string, data: Partial<Connection>): Connection | null {
  const db = getDb();
  const row = stmt("SELECT * FROM connections WHERE id = ?").get(id) as any;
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

  stmt(`
    UPDATE connections SET
      provider = ?, label = ?, authType = ?, credentials = ?, baseUrl = ?, endpointName = ?, modelPrefix = ?, note = ?, headers = ?, proxyIds = ?, proxyStrategy = ?,
      proxyPinned = ?, enabled = ?, cooldownUntil = ?, lastError = ?, weight = ?, priority = ?, models = ?,
      stats = ?, pacing = ?, updatedAt = ?
    WHERE id = ?
  `).run(
    updated.provider,
    updated.label,
    updated.authType,
    credentials,
    updated.baseUrl ?? "",
    updated.endpointName ?? "",
    updated.modelPrefix ?? "",
    updated.note ?? "",
    JSON.stringify(updated.headers ?? {}),
    JSON.stringify(updated.proxyIds || []),
    updated.proxyStrategy,
    updated.proxyPinned ? 1 : 0,
    updated.enabled ? 1 : 0,
    updated.cooldownUntil,
    lastError,
    updated.weight ?? 1,
    updated.priority ?? 0,
    JSON.stringify(updated.models ?? []),
    JSON.stringify(updated.stats ?? DEFAULT_CONNECTION_STATS),
    updated.pacing ? JSON.stringify(updated.pacing) : null,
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
  stmt("UPDATE connections SET stats = ? WHERE id = ?").run(
    JSON.stringify(stats),
    id
  );
}

/**
 * Fold a manual test's verdict into the failure streak, and nothing else.
 *
 * The "Failing" badge and the balancer's penalty both read consecutiveFailures,
 * which only real traffic used to touch — so a connection that had failed once
 * kept its red badge through every successful test, with no way to clear it but
 * to send it live traffic. A test is not traffic, though: it must not move
 * totalRequests, the success rate or the latency average, or a few clicks would
 * rewrite the numbers the dashboard reports.
 */
export function recordConnectionProbe(id: string, ok: boolean): void {
  const existing = getConnectionById(id);
  if (!existing) return;

  const prev = existing.stats;
  const consecutiveFailures = ok ? 0 : prev.consecutiveFailures + 1;
  if (consecutiveFailures === prev.consecutiveFailures) return;

  const db = getDb();
  stmt("UPDATE connections SET stats = ? WHERE id = ?").run(
    JSON.stringify({ ...prev, consecutiveFailures }),
    id
  );
}

export function deleteConnection(id: string): boolean {
  const db = getDb();
  const result = stmt("DELETE FROM connections WHERE id = ?").run(id);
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
    costs: row.costs ? safeParseJson<number[]>(row.costs, []) : undefined,
    description: row.description ?? undefined,
    stats: { ...DEFAULT_COMBO_STATS, ...safeParseJson(row.stats, {}) },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getAllCombos(): Combo[] {
  const db = getDb();
  const rows = stmt("SELECT * FROM combos ORDER BY rowid ASC").all();
  return rows.map(rowToCombo);
}

export function getComboByName(name: string): Combo | null {
  const db = getDb();
  const row = stmt("SELECT * FROM combos WHERE name = ?").get(name) as any;
  if (!row) return null;
  return rowToCombo(row);
}

export function createCombo(data: Omit<Combo, "createdAt" | "updatedAt" | "stats"> & { stats?: ComboStats }): Combo {
  const db = getDb();
  const now = new Date().toISOString();

  const combo: Combo = {
    ...data,
    stats: data.stats ?? { ...DEFAULT_COMBO_STATS },
    createdAt: now,
    updatedAt: now,
  };

  stmt(`
    INSERT INTO combos (name, strategy, models, judgeModel, stickyLimit, tuning, weights, costs, description, stats, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.name,
    data.strategy,
    JSON.stringify(data.models),
    data.judgeModel || null,
    data.stickyLimit || 1,
    data.tuning ? JSON.stringify(data.tuning) : null,
    data.weights ? JSON.stringify(data.weights) : null,
    data.costs ? JSON.stringify(data.costs) : null,
    data.description || null,
    JSON.stringify(combo.stats),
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

  stmt(`
    UPDATE combos SET
      name = ?, strategy = ?, models = ?, judgeModel = ?, stickyLimit = ?, tuning = ?,
      weights = ?, costs = ?, description = ?, stats = ?, updatedAt = ?
    WHERE name = ?
  `).run(
    nextName,
    updated.strategy,
    JSON.stringify(updated.models),
    updated.judgeModel || null,
    updated.stickyLimit || 1,
    updated.tuning ? JSON.stringify(updated.tuning) : null,
    updated.weights ? JSON.stringify(updated.weights) : null,
    updated.costs ? JSON.stringify(updated.costs) : null,
    updated.description || null,
    JSON.stringify(updated.stats ?? DEFAULT_COMBO_STATS),
    now,
    name
  );

  return updated;
}

/**
 * Fold one client request's end-to-end outcome into the combo's rolling stats.
 *
 * Mirrors `recordConnectionResult`, but counts per *client* request rather than
 * per upstream call: a fallback combo that failed over from a dead member to a
 * live one delivered an answer, so it records one success, not one failure and
 * one success. `consecutiveFailures` therefore tracks "the combo is not
 * answering right now", which is what the Combos tab's badge reflects.
 */
export function recordComboResult(
  name: string,
  outcome: { ok: boolean; latencyMs: number }
): void {
  const existing = getComboByName(name);
  if (!existing) return;

  const prev = existing.stats;
  // EMA with alpha=0.3 — recent requests dominate without erasing history.
  const avgLatencyMs = prev.avgLatencyMs
    ? Math.round(prev.avgLatencyMs * 0.7 + outcome.latencyMs * 0.3)
    : outcome.latencyMs;

  const stats: ComboStats = {
    totalRequests: prev.totalRequests + 1,
    totalFailures: prev.totalFailures + (outcome.ok ? 0 : 1),
    avgLatencyMs,
    lastUsedAt: new Date().toISOString(),
    consecutiveFailures: outcome.ok ? 0 : prev.consecutiveFailures + 1,
  };

  const db = getDb();
  stmt("UPDATE combos SET stats = ? WHERE name = ?").run(
    JSON.stringify(stats),
    name
  );
}

export function deleteCombo(name: string): boolean {
  const db = getDb();
  const result = stmt("DELETE FROM combos WHERE name = ?").run(name);
  return result.changes > 0;
}

// ────────────────────────────────────────────────────────────────────────────────
// API Keys
// ────────────────────────────────────────────────────────────────────────────────

/** Parse a JSON array column that may be null (a pre-migration row) or malformed. */
function jsonArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function rowToApiKey(row: any): ApiKey {
  return {
    id: row.id,
    keyHash: row.keyHash,
    label: row.label,
    keyPreview: row.keyPreview || "",
    lastUsedAt: row.lastUsedAt ?? null,
    requestCount: row.requestCount ?? 0,
    enabled: row.enabled === undefined ? true : row.enabled === 1,
    expiresAt: row.expiresAt ?? null,
    allowedModels: jsonArray(row.allowedModels),
    allowedCombos: jsonArray(row.allowedCombos),
    requestLimit: row.requestLimit ?? null,
    tokenLimit: row.tokenLimit ?? null,
    rpmLimit: row.rpmLimit ?? null,
    spendLimitMicros: row.spendLimitMicros ?? null,
    spendMicros: row.spendMicros ?? 0,
    tokensUsed: row.tokensUsed ?? 0,
    userId: row.userId ?? null,
    createdAt: row.createdAt,
  };
}

/** The optional policy a key can be created or updated with. */
export interface ApiKeyPolicy {
  expiresAt?: string | null;
  allowedModels?: string[];
  allowedCombos?: string[];
  requestLimit?: number | null;
  tokenLimit?: number | null;
  rpmLimit?: number | null;
  spendLimitMicros?: number | null;
  /** Owner of the key: a portal user's id, or null/undefined for an operator key. */
  userId?: string | null;
}

/** Keep only sane, positive integer limits; anything else means "no limit". */
function normaliseLimit(value: unknown): number | null {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
}

/**
 * A future ISO timestamp, or null. A past or garbage value is treated as no
 * expiry: you can only ever *set* an expiry in the future, and a key set that
 * way lapses on its own once the clock passes it. Storing a past instant would
 * mint a key that is dead on arrival — almost always a client mistake, not an
 * intent — so it is dropped rather than honoured.
 */
function normaliseExpiry(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) return null;
  return at.toISOString();
}

function normaliseStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim()))];
}

export function createApiKey(
  label: string,
  policy: ApiKeyPolicy = {}
): { key: string; apiKey: ApiKey } {
  const db = getDb();
  const key = `br_${randomBytes(24).toString("hex")}`;
  const keyHash = sha256(key);
  const keyPreview = `${key.slice(0, 11)}…${key.slice(-4)}`;
  const id = randomBytes(8).toString("hex");
  const now = new Date().toISOString();

  const expiresAt = normaliseExpiry(policy.expiresAt);
  const allowedModels = normaliseStringList(policy.allowedModels);
  const allowedCombos = normaliseStringList(policy.allowedCombos);
  const requestLimit = normaliseLimit(policy.requestLimit);
  const tokenLimit = normaliseLimit(policy.tokenLimit);
  const rpmLimit = normaliseLimit(policy.rpmLimit);
  const spendLimitMicros = normaliseLimit(policy.spendLimitMicros);
  const userId = policy.userId ?? null;

  stmt(`
    INSERT INTO api_keys (
      id, keyHash, label, keyPreview, lastUsedAt, requestCount, enabled,
      expiresAt, allowedModels, allowedCombos, requestLimit, tokenLimit, rpmLimit,
      spendLimitMicros, spendMicros, tokensUsed, userId, createdAt
    )
    VALUES (?, ?, ?, ?, NULL, 0, 1, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
  `).run(
    id,
    keyHash,
    label,
    keyPreview,
    expiresAt,
    JSON.stringify(allowedModels),
    JSON.stringify(allowedCombos),
    requestLimit,
    tokenLimit,
    rpmLimit,
    spendLimitMicros,
    userId,
    now
  );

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
      expiresAt,
      allowedModels,
      allowedCombos,
      requestLimit,
      tokenLimit,
      rpmLimit,
      spendLimitMicros,
      spendMicros: 0,
      tokensUsed: 0,
      userId,
      createdAt: now,
    },
  };
}

/**
 * Why a key was refused, or null if it may proceed. Model/combo scoping is not
 * decided here — that needs the request's model string and is checked by the
 * gateway after resolution.
 */
export type ApiKeyRejection = "disabled" | "user_disabled" | "expired" | "request_limit" | "token_limit" | "rpm_limit" | "spend_limit";

/**
 * Per-key RPM counters, one fixed window of 60s per key id.
 *
 * Module-level so every `/v1` request in the process shares it. The limiter is
 * always enabled here — the `RATE_LIMIT_DISABLED` switch exists so a test script
 * may hammer the *auth* routes from one process, but a key's own RPM cap is a
 * deliberate per-key policy and must hold in tests too (they set a high limit or
 * reset the map instead). Kept in the store, not the HTTP layer, so `repos` stays
 * independent of `api`.
 */
const rpmLimiter = new RateLimiter({ max: 1, windowMs: 60_000, enabled: true });

/** Reset every RPM counter (tests only). */
export function resetRpmCounters(): void {
  rpmLimiter.reset();
}

/**
 * Look a key up and count the request against it.
 *
 * Returns the key row plus any rejection reason. The row is returned even when
 * rejected so the caller can word the 401/429 precisely; only a hash miss
 * returns null. The request counter is advanced on every accepted request (the
 * one thing that must happen before the limit can ever be reached again), but
 * never once a limit has already been hit — otherwise a blocked key's counter
 * would climb forever.
 *
 * `retryAfter` is set only for `rpm_limit`, so the gateway can send a Retry-After
 * header with the 429.
 */
export function validateApiKey(
  key: string
): { apiKey: ApiKey; rejection: ApiKeyRejection | null; retryAfter?: number } | null {
  const db = getDb();
  const keyHash = sha256(key);
  const row = stmt("SELECT * FROM api_keys WHERE keyHash = ?").get(keyHash) as any;
  if (!row) return null;

  const apiKey = rowToApiKey(row);

  const rejection = apiKeyRejection(apiKey);
  if (rejection) return { apiKey, rejection };

  /**
   * A key belonging to a portal user is refused the moment that account is
   * disabled — suspending a spam account must stop its keys, not just its login.
   * Without this, `bulk-disable` would leave every harvested key working (the
   * key's own `enabled` flag is untouched), which is exactly the hole a spam
   * wave would slip through. Operator keys have no `userId` and are unaffected.
   * Looked up only after the cheap per-key checks, and only for user keys, so a
   * request from an operator key costs no extra query.
   */
  if (apiKey.userId) {
    const owner = stmt("SELECT disabled FROM users WHERE id = ?").get(apiKey.userId) as any;
    if (owner?.disabled) return { apiKey, rejection: "user_disabled" };
  }

  /**
   * The RPM cap is checked after the lifetime caps and before the request is
   * counted. A key over its per-minute budget is refused for this window; the
   * counter is not advanced, so once the window resets the burst does not
   * retroactively "owe" the throttled attempts.
   */
  if (apiKey.rpmLimit !== null) {
    const limit = rpmLimiter.checkWithLimit(apiKey.id, apiKey.rpmLimit);
    if (!limit.allowed) {
      return { apiKey, rejection: "rpm_limit", retryAfter: limit.retryAfter };
    }
  }

  // Accepted: count the request. Best effort — never block on the write.
  try {
    stmt(
      "UPDATE api_keys SET lastUsedAt = ?, requestCount = requestCount + 1 WHERE id = ?"
    ).run(new Date().toISOString(), apiKey.id);
    apiKey.requestCount += 1;
  } catch {
    /* ignore */
  }

  return { apiKey, rejection: null };
}

/** The key-level gate: enabled, not expired, within request and token caps. */
function apiKeyRejection(apiKey: ApiKey): ApiKeyRejection | null {
  if (!apiKey.enabled) return "disabled";
  if (apiKey.expiresAt && new Date(apiKey.expiresAt).getTime() <= Date.now()) return "expired";
  if (apiKey.requestLimit !== null && apiKey.requestCount >= apiKey.requestLimit) return "request_limit";
  if (apiKey.tokenLimit !== null && apiKey.tokensUsed >= apiKey.tokenLimit) return "token_limit";
  if (apiKey.spendLimitMicros !== null && apiKey.spendMicros >= apiKey.spendLimitMicros) return "spend_limit";
  return null;
}

export function getAllApiKeys(): ApiKey[] {
  const db = getDb();
  const rows = stmt("SELECT * FROM api_keys ORDER BY createdAt DESC").all();
  return rows.map(rowToApiKey);
}

/** The API keys owned by one portal user, newest first. */
export function getApiKeysByUser(userId: string): ApiKey[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM api_keys WHERE userId = ? ORDER BY createdAt DESC")
    .all(userId);
  return rows.map(rowToApiKey);
}

/** How many keys one user owns, for the per-user key cap. */
export function countApiKeysByUser(userId: string): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM api_keys WHERE userId = ?")
    .get(userId) as any;
  return row?.n ?? 0;
}

/** One key by id, or null. Used by the portal to check ownership before a change. */
export function getApiKeyById(id: string): ApiKey | null {
  const db = getDb();
  const row = stmt("SELECT * FROM api_keys WHERE id = ?").get(id) as any;
  if (!row) return null;
  return rowToApiKey(row);
}

export function updateApiKey(id: string, data: Partial<ApiKey>): ApiKey | null {
  const db = getDb();
  const row = stmt("SELECT * FROM api_keys WHERE id = ?").get(id) as any;
  if (!row) return null;

  const current = rowToApiKey(row);
  const updated: ApiKey = {
    ...current,
    ...data,
    // Re-normalise anything the caller may have set, so a bad value can never be
    // written through — an empty expiry means "clear it", a zero limit means
    // "no limit". Fields absent from `data` keep their current value.
    expiresAt: "expiresAt" in data ? normaliseExpiry(data.expiresAt) : current.expiresAt,
    allowedModels: "allowedModels" in data ? normaliseStringList(data.allowedModels) : current.allowedModels,
    allowedCombos: "allowedCombos" in data ? normaliseStringList(data.allowedCombos) : current.allowedCombos,
    requestLimit: "requestLimit" in data ? normaliseLimit(data.requestLimit) : current.requestLimit,
    tokenLimit: "tokenLimit" in data ? normaliseLimit(data.tokenLimit) : current.tokenLimit,
    rpmLimit: "rpmLimit" in data ? normaliseLimit(data.rpmLimit) : current.rpmLimit,
    spendLimitMicros: "spendLimitMicros" in data ? normaliseLimit(data.spendLimitMicros) : current.spendLimitMicros,
  };

  stmt(`
    UPDATE api_keys SET
      label = ?, enabled = ?, expiresAt = ?, allowedModels = ?, allowedCombos = ?,
      requestLimit = ?, tokenLimit = ?, rpmLimit = ?, spendLimitMicros = ?
    WHERE id = ?
  `).run(
    updated.label,
    updated.enabled ? 1 : 0,
    updated.expiresAt,
    JSON.stringify(updated.allowedModels),
    JSON.stringify(updated.allowedCombos),
    updated.requestLimit,
    updated.tokenLimit,
    updated.rpmLimit,
    updated.spendLimitMicros,
    id
  );
  return updated;
}

/**
 * Replace a client API key while preserving its ID, policy and usage history.
 * The plaintext is returned only to the caller of this function; as with key
 * creation, the database keeps only its hash.
 */
export function rotateApiKey(id: string): { key: string; apiKey: ApiKey } | null {
  const db = getDb();
  const row = stmt("SELECT * FROM api_keys WHERE id = ?").get(id) as any;
  if (!row) return null;

  const key = `br_${randomBytes(24).toString("hex")}`;
  const keyHash = sha256(key);
  const keyPreview = `${key.slice(0, 11)}…${key.slice(-4)}`;
  stmt("UPDATE api_keys SET keyHash = ?, keyPreview = ? WHERE id = ?").run(keyHash, keyPreview, id);

  return { key, apiKey: { ...rowToApiKey(row), keyHash, keyPreview } };
}

/**
 * Add to a key's running token total, for the per-key token cap.
 *
 * Called from the strategy layer once a request's usage is known — the same
 * place the usage log is written. Best effort: a failed write must never break
 * a response that already succeeded upstream, and a key with no cap still
 * accrues a total so a cap added later starts from a real number.
 */
export function addApiKeyTokens(id: string | null, tokens: number): void {
  if (!id || !Number.isFinite(tokens) || tokens <= 0) return;
  try {
    getDb()
      .prepare("UPDATE api_keys SET tokensUsed = tokensUsed + ? WHERE id = ?")
      .run(Math.floor(tokens), id);
  } catch {
    /* ignore */
  }
}

/**
 * Add to a key's running spend total, in micro-USD, for the per-key spend cap.
 *
 * The cost is computed by the billing hook (which knows the combo's price), so
 * this is called from there rather than from `logUsage`. Best effort for the
 * same reason as {@link addApiKeyTokens}: accounting must never break a
 * response that already succeeded, and a key with no cap still accrues a total
 * so a cap added later starts from a real number.
 */
export function addApiKeySpend(id: string | null, micros: number): void {
  if (!id || !Number.isFinite(micros) || micros <= 0) return;
  try {
    getDb()
      .prepare("UPDATE api_keys SET spendMicros = spendMicros + ? WHERE id = ?")
      .run(Math.floor(micros), id);
  } catch {
    /* ignore */
  }
}

export function deleteApiKey(id: string): boolean {
  const db = getDb();
  const result = stmt("DELETE FROM api_keys WHERE id = ?").run(id);
  return result.changes > 0;
}

// ────────────────────────────────────────────────────────────────────────────────
// Usage logs
// ────────────────────────────────────────────────────────────────────────────────

export function logUsage(data: Omit<UsageLog, "id">): void {
  const db = getDb();
  const id = randomBytes(8).toString("hex");

  const promptTokens = data.promptTokens ?? 0;
  const completionTokens = data.completionTokens ?? 0;
  const cacheReadTokens = data.cacheReadTokens ?? 0;
  const cacheWriteTokens = data.cacheWriteTokens ?? 0;
  const cacheWrite1hTokens = data.cacheWrite1hTokens ?? 0;

  /**
   * Draw down the owning user's credit wallet for a paid combo, and settle this
   * request's cost in the same step.
   *
   * The one place every upstream call passes through with its token counts, its
   * combo, and the key that caused it — so it is where per-token billing belongs.
   * The hook returns the micro-USD it charged (0 for a free combo, an operator
   * key, or a failed call); that figure is stored on the row so every later
   * spend read sums a settled number instead of re-pricing history against
   * whatever the catalog says today. Deferred-required to avoid a static import
   * cycle (userRepos imports repos), and fully guarded: a billing write must
   * never break a response that already succeeded upstream.
   */
  let costMicros = data.costMicros ?? 0;
  let uncachedCostMicros = data.uncachedCostMicros ?? 0;
  try {
    if (data.apiKeyId && data.combo) {
      const charged = chargeUsageHook?.(
        data.apiKeyId,
        data.combo,
        promptTokens,
        completionTokens,
        id,
        // Priced on their own: a cached read costs a fraction of fresh input,
        // and a cache write a premium — billing the same rate for all three is
        // what the columns exist to fix.
        cacheReadTokens,
        cacheWriteTokens,
        cacheWrite1hTokens
      );
      if (charged) {
        costMicros = charged.cost;
        uncachedCostMicros = charged.uncachedCost;
      }
    }
  } catch {
    /* ignore — never let billing break a delivered response */
  }

  stmt(`
    INSERT INTO usage (
      id, ts, combo, model, provider, connectionId, proxyId,
      status, latencyMs, promptTokens, completionTokens,
      cacheReadTokens, cacheWriteTokens, cacheWrite1hTokens, costMicros, uncachedCostMicros, error, apiKeyId,
      clientIp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens,
    costMicros,
    uncachedCostMicros,
    data.error ?? null,
    data.apiKeyId ?? null,
    data.clientIp ?? null
  );

  // A combo makes several upstream calls per client request, so counting tokens
  // here — once per upstream call — is what the per-key token cap is meant to
  // measure: the total the key actually caused, not the number of requests.
  addApiKeyTokens(data.apiKeyId ?? null, promptTokens + completionTokens);
}

/**
 * The wallet-debit callback, installed by the portal layer at startup.
 *
 * Kept as a hook rather than a direct import so `repos.ts` has no dependency on
 * `userRepos.ts` (which imports back into `repos.ts`). Null until
 * {@link setChargeUsageHook} runs, so a build that never loads the portal — a
 * translation test, say — logs usage without attempting to bill.
 */
type ChargeUsageHook = (
  apiKeyId: string,
  comboName: string,
  promptTokens: number,
  completionTokens: number,
  usageId: string,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  cacheWrite1hTokens: number
) => { cost: number; uncachedCost: number };

let chargeUsageHook: ChargeUsageHook | null = null;

export function setChargeUsageHook(hook: ChargeUsageHook | null): void {
  chargeUsageHook = hook;
}

/**
 * A usage row plus the key that made the request and the portal user who owns
 * that key, for display.
 *
 * The operator's Usage tab is the only place that sees every account's traffic
 * at once, so `userId`/`userEmail`/`userName` are what let it answer "whose
 * request is this" — the log's own `apiKeyId` names the credential, but not the
 * account behind it. All three are null for an operator key (a key with no
 * `userId`), and for rows whose key was since deleted.
 */
export type UsageLogView = UsageLog & {
  keyLabel: string | null;
  userId: string | null;
  userEmail: string | null;
  userName: string | null;
};

export function getUsageLogs(limit = 100): UsageLogView[] {
  const db = getDb();
  // Clamped here as well as at the route: a negative LIMIT means *unlimited* in
  // SQLite, so an unclamped caller anywhere would load the whole table.
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100;
  return db
    .prepare(`
      SELECT u.*, k.label AS keyLabel, k.userId AS userId,
             usr.email AS userEmail, usr.displayName AS userName
      FROM usage u
      LEFT JOIN api_keys k ON k.id = u.apiKeyId
      LEFT JOIN users usr ON usr.id = k.userId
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
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /**
     * Prompt-cache saving across the window, in micro-USD, for the operator's
     * own view. Priced from `combo_catalog` like billing; only paid combos
     * contribute, since a free model was never billed either way. `uncached` is
     * the same traffic billed with every prompt token at the fresh input rate,
     * and `saved = uncached - actual spend`.
     */
    cacheSavedMicros?: number;
    cacheUncachedMicros?: number;
    cacheActualMicros?: number;
    avgLatencyMs: number;
  };
  byProvider: Array<{
    provider: string;
    requests: number;
    failures: number;
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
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
    cacheReadTokens: number;
    cacheWriteTokens: number;
  }>;
  /**
   * Spend per portal account.
   *
   * The log and the by-key grouping both resolve to a credential; on an
   * operator dashboard that spans every account, "My key" is the same label on
   * each of them, so this is the grouping that answers "which customer is
   * generating this traffic". `userId` is null for operator keys, which are
   * folded into one row rather than dropped so the totals still reconcile.
   */
  byUser: Array<{
    userId: string | null;
    userEmail: string | null;
    userName: string | null;
    requests: number;
    failures: number;
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  }>;
  /**
   * Client IPs that more than one portal account used in the window, for the
   * "same machine?" check. Empty when nobody shares an address.
   *
   * `proxy` marks an address that belongs to proxy/VPN infrastructure (a
   * Cloudflare edge or WARP egress) rather than a user's own connection. Two
   * accounts behind the same Cloudflare WARP exit are not necessarily one
   * person — and one person on WARP shows several such addresses — so the two
   * kinds are reported apart rather than mixed into one "shared" list.
   */
  sharedIps: Array<{
    ip: string;
    accounts: number;
    requests: number;
    tokens: number;
    proxy: boolean;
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
        COALESCE(SUM(u.cacheReadTokens), 0) AS cacheReadTokens,
        COALESCE(SUM(u.cacheWriteTokens), 0) AS cacheWriteTokens,
        -- Both figures are the charge-time ones frozen on the row, so the cache
        -- saving does not drift when the catalogue is repriced.
        COALESCE(SUM(u.uncachedCostMicros), 0) AS cacheUncachedMicros,
        COALESCE(SUM(u.costMicros), 0) AS cacheActualMicros,
        COALESCE(AVG(latencyMs), 0) AS avgLatencyMs
      FROM usage u WHERE u.ts >= ?
    `)
    .get(since) as any;

  const byProvider = db
    .prepare(`
      SELECT provider,
        COUNT(*) AS requests,
        SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(promptTokens), 0) AS promptTokens,
        COALESCE(SUM(completionTokens), 0) AS completionTokens,
        COALESCE(SUM(cacheReadTokens), 0) AS cacheReadTokens,
        COALESCE(SUM(cacheWriteTokens), 0) AS cacheWriteTokens,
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
        COALESCE(SUM(u.completionTokens), 0) AS completionTokens,
        COALESCE(SUM(u.cacheReadTokens), 0) AS cacheReadTokens,
        COALESCE(SUM(u.cacheWriteTokens), 0) AS cacheWriteTokens
      FROM usage u LEFT JOIN api_keys k ON k.id = u.apiKeyId
      WHERE u.ts >= ?
      GROUP BY u.apiKeyId ORDER BY requests DESC LIMIT 20
    `)
    .all(since) as any[];

  const byUser = db
    .prepare(`
      SELECT k.userId AS userId, usr.email AS userEmail, usr.displayName AS userName,
        COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(u.promptTokens), 0) AS promptTokens,
        COALESCE(SUM(u.completionTokens), 0) AS completionTokens,
        COALESCE(SUM(u.cacheReadTokens), 0) AS cacheReadTokens,
        COALESCE(SUM(u.cacheWriteTokens), 0) AS cacheWriteTokens
      FROM usage u
      LEFT JOIN api_keys k ON k.id = u.apiKeyId
      LEFT JOIN users usr ON usr.id = k.userId
      WHERE u.ts >= ?
      GROUP BY k.userId ORDER BY requests DESC LIMIT 20
    `)
    .all(since) as any[];

  /**
   * IPs that more than one account arrived from, in the window.
   *
   * The whole reason the column exists: "are two accounts the same person"
   * is a GROUP BY on `clientIp` with a distinct-user count. Rows with no IP
   * (pre-migration history, or a harness with no socket) are excluded rather
   * than lumped into one giant "unknown" bucket. `accounts` is the count that
   * matters — 2 or more means the same address served several logins.
   */
  const sharedIps = (db
    .prepare(`
      SELECT u.clientIp AS ip,
        COUNT(DISTINCT k.userId) AS accounts,
        COUNT(*) AS requests,
        COALESCE(SUM(u.promptTokens + u.completionTokens + u.cacheReadTokens + u.cacheWriteTokens), 0) AS tokens
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      WHERE u.ts >= ? AND u.clientIp IS NOT NULL AND k.userId IS NOT NULL
      GROUP BY u.clientIp
      HAVING COUNT(DISTINCT k.userId) > 1
      ORDER BY accounts DESC, requests DESC LIMIT 50
    `)
    .all(since) as any[]).map((r) => ({
    ...r,
    // Classified server-side so the label cannot drift from the range list used
    // to decide whether a hop was trustworthy in the first place.
    proxy: isCloudflareIp(r.ip),
  }));

  const daily = db
    .prepare(`
      SELECT substr(ts, 1, 10) AS day,
        COUNT(*) AS requests,
        SUM(CASE WHEN status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures
      FROM usage WHERE ts >= ?
      GROUP BY day ORDER BY day ASC
    `)
    .all(since) as any[];

  const cacheActualMicros = Math.round(totals?.cacheActualMicros ?? 0);
  const cacheUncachedMicros = Math.round(totals?.cacheUncachedMicros ?? 0);

  return {
    totals: {
      requests: totals?.requests ?? 0,
      successes: totals?.successes ?? 0,
      failures: totals?.failures ?? 0,
      promptTokens: totals?.promptTokens ?? 0,
      completionTokens: totals?.completionTokens ?? 0,
      cacheReadTokens: totals?.cacheReadTokens ?? 0,
      cacheWriteTokens: totals?.cacheWriteTokens ?? 0,
      avgLatencyMs: Math.round(totals?.avgLatencyMs ?? 0),
      cacheActualMicros,
      cacheUncachedMicros,
      cacheSavedMicros: Math.max(0, cacheUncachedMicros - cacheActualMicros),
    },
    byProvider: byProvider.map((r) => ({ ...r, avgLatencyMs: Math.round(r.avgLatencyMs) })),
    byModel,
    byKey,
    byUser,
    sharedIps,
    daily,
  };
}

export function clearUsageLogs(): number {
  const db = getDb();
  return stmt("DELETE FROM usage").run().changes;
}

/**
 * The accounts that made requests from one client IP in the window, for the
 * "Shared IPs" drill-down: clicking an address shows *who* is behind it.
 *
 * Same shape the summary's `byUser` rows carry (id, email, name, usage), plus
 * each account's current `disabled`/`disposable` state so the operator can act
 * straight from the list. Ordered by request count so the busiest account — the
 * one worth suspending first — is at the top.
 */
export function getAccountsForIp(
  ip: string,
  sinceHours = 24 * 7
): Array<{
  userId: string;
  email: string | null;
  displayName: string | null;
  disabled: boolean;
  disposable: boolean;
  requests: number;
  failures: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  keyCount: number;
  lastSeen: string | null;
  firstSeen: string | null;
}> {
  const db = getDb();
  const hours = Number.isFinite(sinceHours) && sinceHours > 0 ? sinceHours : 24 * 7;
  const since = new Date(Date.now() - hours * 3600_000).toISOString();
  return (db
    .prepare(`
      SELECT k.userId AS userId, usr.email AS email, usr.displayName AS displayName,
        usr.disabled AS disabled,
        COUNT(*) AS requests,
        SUM(CASE WHEN u.status BETWEEN 200 AND 299 THEN 0 ELSE 1 END) AS failures,
        COALESCE(SUM(u.promptTokens), 0) AS promptTokens,
        COALESCE(SUM(u.completionTokens), 0) AS completionTokens,
        COALESCE(SUM(u.cacheReadTokens), 0) AS cacheReadTokens,
        COALESCE(SUM(u.cacheWriteTokens), 0) AS cacheWriteTokens,
        COUNT(DISTINCT u.apiKeyId) AS keyCount,
        MAX(u.ts) AS lastSeen,
        MIN(u.ts) AS firstSeen
      FROM usage u JOIN api_keys k ON k.id = u.apiKeyId
      LEFT JOIN users usr ON usr.id = k.userId
      WHERE u.clientIp = ? AND u.ts >= ? AND k.userId IS NOT NULL
      GROUP BY k.userId ORDER BY requests DESC
    `)
    .all(ip, since) as any[]).map((r) => ({
    userId: r.userId,
    email: r.email ?? null,
    displayName: r.displayName ?? null,
    disabled: r.disabled === 1,
    // Classified here too, so the drill-down can flag obvious throwaway accounts
    // without the client needing its own copy of the blocklist.
    disposable: r.email ? isDisposableEmail(r.email) : false,
    requests: r.requests ?? 0,
    failures: r.failures ?? 0,
    promptTokens: r.promptTokens ?? 0,
    completionTokens: r.completionTokens ?? 0,
    cacheReadTokens: r.cacheReadTokens ?? 0,
    cacheWriteTokens: r.cacheWriteTokens ?? 0,
    keyCount: r.keyCount ?? 0,
    lastSeen: r.lastSeen ?? null,
    firstSeen: r.firstSeen ?? null,
  }));
}

/**
 * Recent per-combo request activity, for the Combos tab's health sparkline.
 *
 * The combo's stored `stats` are all-time counters — enough for a badge, but a
 * sparkline needs the individual recent outcomes, which only the usage log has.
 * One window-function query pulls the last `perCombo` rows for every combo at
 * once (SQLite ≥ 3.25), so the dashboard renders every combo's strip without a
 * query per card.
 *
 * `status`/`latencyMs` are per upstream call, which is what the log records; a
 * fallback that tried two members shows two ticks. That is the honest picture of
 * what the combo's members are doing, and it is what the connection view already
 * shows. `tps` is completion tokens per second of upstream latency, averaged
 * over the window — a throughput figure, not a rate the client saw.
 */
export interface ComboActivity {
  /** Oldest→newest, so the strip reads left to right like the connection view. */
  ticks: Array<{ ok: boolean; latencyMs: number }>;
  successRate: number | null;
  avgLatencyMs: number;
  /** Completion tokens per second across the window. 0 when nothing measurable. */
  tps: number;
}

export function getComboActivity(perCombo = 24): Record<string, ComboActivity> {
  const db = getDb();
  const limit = Number.isFinite(perCombo) && perCombo > 0 ? Math.floor(perCombo) : 24;

  const rows = db
    .prepare(`
      SELECT combo, status, latencyMs, completionTokens, ts FROM (
        SELECT combo, status, latencyMs, completionTokens, ts,
          ROW_NUMBER() OVER (PARTITION BY combo ORDER BY ts DESC) AS rn
        FROM usage WHERE combo IS NOT NULL AND combo != ''
      ) WHERE rn <= ?
      ORDER BY combo ASC, ts ASC
    `)
    .all(limit) as Array<{ combo: string; status: number; latencyMs: number; completionTokens: number }>;

  const out: Record<string, ComboActivity> = {};
  for (const row of rows) {
    const ok = row.status >= 200 && row.status <= 299;
    const entry =
      out[row.combo] ??
      (out[row.combo] = { ticks: [], successRate: null, avgLatencyMs: 0, tps: 0 });
    entry.ticks.push({ ok, latencyMs: row.latencyMs });
  }

  for (const [name, entry] of Object.entries(out)) {
    const relevant = rows.filter((r) => r.combo === name);
    const total = relevant.length;
    const oks = relevant.filter((r) => r.status >= 200 && r.status <= 299).length;
    const totalLatencyMs = relevant.reduce((s, r) => s + (r.latencyMs || 0), 0);
    const totalTokens = relevant.reduce((s, r) => s + (r.completionTokens || 0), 0);
    entry.successRate = total ? Math.round((oks / total) * 100) : null;
    entry.avgLatencyMs = total ? Math.round(totalLatencyMs / total) : 0;
    // tokens / (latency in seconds). Guards a zero-latency window from dividing.
    entry.tps = totalLatencyMs > 0 ? Math.round((totalTokens / (totalLatencyMs / 1000)) * 10) / 10 : 0;
  }

  return out;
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
  return stmt("DELETE FROM usage WHERE ts < ?").run(cutoff).changes;
}

// ────────────────────────────────────────────────────────────────────────────────
// Conversation pins (explicit prompt_cache_key only)
// ────────────────────────────────────────────────────────────────────────────────

/**
 * A persisted routing pin: key → the connection that last served it, and when.
 * See `migration036` and `src/strategies/affinity.ts`.
 */
export interface AffinityPin {
  key: string;
  connectionId: string;
  at: number;
}

/** One row of `affinity_pins`, or none. */
function readAffinityPin(key: string): AffinityPin | null {
  return (getDb()
    .prepare("SELECT key, connectionId, at FROM affinity_pins WHERE key = ?")
    .get(key) as AffinityPin | undefined) ?? null;
}

export function loadAffinityPin(key: string, ttlMs: number): AffinityPin | null {
  const row = readAffinityPin(key);
  if (!row) return null;
  if (Date.now() - row.at >= ttlMs) {
    getDb().prepare("DELETE FROM affinity_pins WHERE key = ?").run(key);
    return null;
  }
  return row;
}

/**
 * Write a pin and prune expired ones in the same step.
 *
 * `at` is the write time; the age of a row is only meaningful against the TTL
 * it was written under, so expired ones are pruned with the *caller's* TTL:
 * rows older than that cannot be loaded anywhere. Pruning is done on every
 * write rather than on a timer, so the table stays bounded by whatever was
 * pinned in the last hour.
 */
export function saveAffinityPin(key: string, connectionId: string): void {
  getDb().prepare(`
    INSERT INTO affinity_pins (key, connectionId, at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET connectionId = excluded.connectionId, at = excluded.at
  `).run(key, connectionId, Date.now());
}

/**
 * Drop pins no turn could still load — older than an hour, the longest a cache
 * can live. Called on an idle tick rather than on every turn, so a write on the
 * hot path stays one statement.
 */
export function pruneAffinityPins(): void {
  getDb().prepare("DELETE FROM affinity_pins WHERE at < ?").run(Date.now() - 3600_000);
}

export function deleteAffinityPin(key: string): void {
  getDb().prepare("DELETE FROM affinity_pins WHERE key = ?").run(key);
}

/** Drop every pin. Exported for tests and an operator's config reset. */
export function clearAffinityPins(): void {
  getDb().prepare("DELETE FROM affinity_pins").run();
}

/**
 * The pin read before routing, re-anchored so a live conversation's pin never
 * ages out between turns.
 *
 * A turn reads its pin and then remembers it again on success, and that second
 * write already re-anchors `at`. But a caller may sit idle between turns
 * without the conversation ending (an agent waiting on a build), so the read
 * itself counts as activity: a pin seen this turn stays alive for one more TTL
 * from now, exactly as long as the conversation keeps being used.
 */
export function refreshAffinityPin(key: string): AffinityPin | null {
  const row = readAffinityPin(key);
  if (!row) return null;
  const at = Date.now();
  getDb().prepare("UPDATE affinity_pins SET at = ? WHERE key = ?").run(at, key);
  return { ...row, at };
}

// ────────────────────────────────────────────────────────────────────────────────
// Settings
// ────────────────────────────────────────────────────────────────────────────────

export function getSetting<T>(key: string, fallback: T): T {
  const db = getDb();
  const row = stmt("SELECT value FROM settings WHERE key = ?").get(key) as any;
  if (!row) return fallback;
  return safeParseJson<T>(row.value, fallback);
}

export function setSetting(key: string, value: unknown): void {
  const db = getDb();
  stmt(`
    INSERT INTO settings (key, value, updatedAt) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt
  `).run(key, JSON.stringify(value), new Date().toISOString());
}

export function getAllSettings(): Record<string, unknown> {
  const db = getDb();
  const rows = stmt("SELECT key, value FROM settings").all() as any[];
  const out: Record<string, unknown> = {};
  for (const row of rows) out[row.key] = safeParseJson(row.value, null);
  return out;
}
