import type { Statement } from "better-sqlite3";
import { getDb } from "./db.js";

/**
 * Prepared statements, compiled once per SQL text.
 *
 * better-sqlite3 has no statement cache of its own: every `db.prepare(sql)`
 * builds a fresh wrapper and re-runs the SQLite compiler on the text, so a
 * store function that prepares its query inline pays that cost on every
 * request. The app's SQL is a fixed set of literal strings, so a `Map` keyed by
 * the text is both bounded and exact — and a statement holds no query state, so
 * one can be reused across calls (arguments are bound per `run`/`get`/`all`).
 */
const cache = new Map<string, Statement>();

export function stmt(sql: string): Statement {
  let prepared = cache.get(sql);
  if (!prepared) {
    prepared = getDb().prepare(sql);
    cache.set(sql, prepared);
  }
  return prepared;
}

/**
 * Drop every cached statement, so one built against a database that has since
 * been closed or re-opened is not reused. Called from `closeDb`.
 */
export function clearStatementCache(): void {
  cache.clear();
}
