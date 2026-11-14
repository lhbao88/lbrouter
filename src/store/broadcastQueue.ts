import { randomUUID } from "node:crypto";
import { stmt } from "./stmtCache.js";
import { getDb, isDbOpen } from "./db.js";

/**
 * The outbound broadcast queue — see `migration037`.
 *
 * A broadcast is written here as one *batch* (subject + rendered bodies) and
 * one queue row per recipient, then a drainer sends whatever today's relay
 * allowance permits. Keeping the work in the database rather than in a
 * background promise means a broadcast larger than the daily limit survives a
 * restart: the rows waiting for tomorrow are still there, still unsent, and
 * still excluded from a duplicate send.
 */

export interface BroadcastBatch {
  id: string;
  subject: string;
  html: string;
  text: string;
  total: number;
  createdBy: string | null;
  createdAt: string;
}

export interface BroadcastQueueRow {
  id: number;
  batchId: string;
  email: string;
  state: "pending" | "sent" | "failed";
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  sentAt: string | null;
  createdAt: string;
}

export interface BroadcastBatchSummary {
  id: string;
  subject: string;
  total: number;
  sent: number;
  failed: number;
  pending: number;
  createdAt: string;
  /** When the next pending row is due, if any are waiting on a quota reset. */
  nextAttemptAt: string | null;
}

function rowToBatch(r: any): BroadcastBatch {
  return {
    id: r.id,
    subject: r.subject,
    html: r.html,
    text: r.text,
    total: r.total,
    createdBy: r.createdBy ?? null,
    createdAt: r.createdAt,
  };
}

function rowToQueueRow(r: any): BroadcastQueueRow {
  return {
    id: r.id,
    batchId: r.batchId,
    email: r.email,
    state: r.state,
    attempts: r.attempts,
    lastError: r.lastError ?? null,
    nextAttemptAt: r.nextAttemptAt ?? null,
    sentAt: r.sentAt ?? null,
    createdAt: r.createdAt,
  };
}

/**
 * Record a broadcast and its recipients. All rows land in one transaction, so a
 * crash mid-write cannot leave a batch whose recipients are only partly queued
 * — which would silently shrink a send.
 */
export function enqueueBroadcast(input: {
  subject: string;
  html: string;
  text: string;
  recipients: string[];
  createdBy?: string | null;
}): BroadcastBatch {
  const now = new Date().toISOString();
  const id = randomUUID();
  const recipients = [...new Set(input.recipients)];

  const insertBatch = stmt(
    `INSERT INTO broadcast_batches (id, subject, html, text, total, createdBy, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const insertRow = stmt(
    `INSERT INTO broadcast_queue (batchId, email, state, createdAt) VALUES (?, ?, 'pending', ?)`
  );

  const write = getDb().transaction(() => {
    insertBatch.run(id, input.subject, input.html, input.text, recipients.length, input.createdBy ?? null, now);
    for (const email of recipients) insertRow.run(id, email, now);
  });
  write();

  return {
    id,
    subject: input.subject,
    html: input.html,
    text: input.text,
    total: recipients.length,
    createdBy: input.createdBy ?? null,
    createdAt: now,
  };
}

/** The batch's rendered bodies, for the drainer. */
export function getBroadcastBatch(id: string): BroadcastBatch | null {
  const row = stmt("SELECT * FROM broadcast_batches WHERE id = ?").get(id) as any;
  return row ? rowToBatch(row) : null;
}

/**
 * Rows the drainer may attempt now: pending, and (if a previous attempt failed
 * with a retryable error) past their backoff time.
 */
export function dueBroadcastRows(limit: number, now = new Date()): BroadcastQueueRow[] {
  const rows = stmt(
    `SELECT * FROM broadcast_queue
      WHERE state = 'pending'
        AND (nextAttemptAt IS NULL OR nextAttemptAt <= ?)
      ORDER BY id
      LIMIT ?`
  ).all(now.toISOString(), limit) as any[];
  return rows.map(rowToQueueRow);
}

export function markBroadcastSent(rowId: number, at = new Date()): void {
  const iso = at.toISOString();
  stmt(
    `UPDATE broadcast_queue
        SET state = 'sent', attempts = attempts + 1, sentAt = ?, lastError = NULL, nextAttemptAt = NULL
      WHERE id = ?`
  ).run(iso, rowId);
}

/**
 * Record a failed attempt. `retryAt` null means give up on the row (a permanent
 * rejection such as an invalid address); a date means try again later — which
 * is what a quota error wants, since the same address will succeed tomorrow.
 */
export function markBroadcastFailed(rowId: number, error: string, retryAt: Date | null): void {
  if (retryAt) {
    stmt(
      `UPDATE broadcast_queue
          SET attempts = attempts + 1, lastError = ?, nextAttemptAt = ?
        WHERE id = ?`
    ).run(error.slice(0, 500), retryAt.toISOString(), rowId);
  } else {
    stmt(
      `UPDATE broadcast_queue
          SET state = 'failed', attempts = attempts + 1, lastError = ?, nextAttemptAt = NULL
        WHERE id = ?`
    ).run(error.slice(0, 500), rowId);
  }
}

/**
 * How many messages have been sent since local midnight.
 *
 * Counted from the queue rows themselves rather than a separate counter: the
 * rows are the truth, they survive a restart, and a counter that drifted would
 * either overspend the relay's allowance or under-use it.
 */
export function broadcastSentToday(now = new Date()): number {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const row = stmt(
    `SELECT COUNT(*) AS n FROM broadcast_queue WHERE sentAt >= ?`
  ).get(midnight.toISOString()) as any;
  return row?.n ?? 0;
}

/** Every batch with its counts, newest first. */
export function listBroadcastBatches(limit = 20): BroadcastBatchSummary[] {
  const rows = stmt(
    `SELECT b.id, b.subject, b.total, b.createdAt,
            SUM(CASE WHEN q.state = 'sent'   THEN 1 ELSE 0 END) AS sent,
            SUM(CASE WHEN q.state = 'failed' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN q.state = 'pending' THEN 1 ELSE 0 END) AS pending,
            MIN(CASE WHEN q.state = 'pending' THEN q.nextAttemptAt END) AS nextAttemptAt
       FROM broadcast_batches b
       LEFT JOIN broadcast_queue q ON q.batchId = b.id
      GROUP BY b.id
      ORDER BY b.createdAt DESC
      LIMIT ?`
  ).all(limit) as any[];

  return rows.map((r) => ({
    id: r.id,
    subject: r.subject,
    total: r.total,
    sent: r.sent ?? 0,
    failed: r.failed ?? 0,
    pending: r.pending ?? 0,
    createdAt: r.createdAt,
    nextAttemptAt: r.nextAttemptAt ?? null,
  }));
}

/** One batch with its counts, for the dashboard's progress view. */
export function getBroadcastSummary(id: string): BroadcastBatchSummary | null {
  const all = listBroadcastBatches(1000);
  return all.find((b) => b.id === id) ?? null;
}

/** Rows of one batch, newest attempt first — the per-recipient view. */
export function listBroadcastRows(batchId: string, limit = 500): BroadcastQueueRow[] {
  const rows = stmt(
    `SELECT * FROM broadcast_queue WHERE batchId = ? ORDER BY id LIMIT ?`
  ).all(batchId, limit) as any[];
  return rows.map(rowToQueueRow);
}

/**
 * Pending rows that have been waiting past `olderThan`, across all batches.
 *
 * Used to bring rows left over from a previous day forward when the allowance
 * resets — their `nextAttemptAt` may still be set to a time in the past, and
 * `dueBroadcastRows` picks those up on its own, so this is mainly for the
 * "what is waiting?" reporting.
 */
export function countPendingBroadcasts(): number {
  const row = stmt("SELECT COUNT(*) AS n FROM broadcast_queue WHERE state = 'pending'").get() as any;
  return row?.n ?? 0;
}

/** True when a database is open, so a queue call is meaningful. */
export function broadcastQueueReady(): boolean {
  return isDbOpen();
}
