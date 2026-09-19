import type { ConnectionPacing } from "../types.js";

/**
 * Per-connection request pacing, shared by every routing strategy.
 *
 * The job here is to make an account-login connection's outbound traffic look
 * like the single coding CLI it impersonates rather than an automated relay,
 * which is the behaviour that actually draws an abuse flag on a personal
 * account. Three levers, all per connection (keyed by connection id):
 *
 *  - Concurrency. At most `maxConcurrent` requests are in flight at once; the
 *    rest queue. Fan-out is the clearest signal of a shared endpoint.
 *  - Spacing. A floor gap plus a random jitter sits between consecutive request
 *    starts, so the cadence is not metronomic.
 *  - Backoff. A `429` (quota) or `503` (capacity) pushes the next start out to
 *    the `Retry-After` the server named, so a client that retries — or a
 *    fallback that tries the next model on the same account — does not hammer a
 *    limit that is already tripped.
 *
 * A connection whose effective config asks for none of these (the API-key
 * default) skips the gate entirely, so the paid fast path keeps its exact prior
 * behaviour and pays no overhead.
 */

/** Ceiling on any single backoff, so a hostile `Retry-After` cannot wedge a connection. */
const MAX_BACKOFF_MS = 60_000;
/** Pause after a rate/capacity status when the server named no `Retry-After`. */
const DEFAULT_BACKOFF_MS = 8_000;

/**
 * Defaults by auth category, applied when a connection sets no pacing of its
 * own. Kept here rather than baked into each stored connection so that tuning
 * these later reaches every connection that never customised them.
 */
const OAUTH_DEFAULT: ConnectionPacing = { maxConcurrent: 1, minGapMs: 400, jitterMs: 900 };
const APIKEY_DEFAULT: ConnectionPacing = { maxConcurrent: 0, minGapMs: 0, jitterMs: 0 };

/** Clamp a stored/edited config into sane, non-negative integers. */
export function normalizePacing(pacing: ConnectionPacing): ConnectionPacing {
  const clamp = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  return {
    maxConcurrent: clamp(pacing.maxConcurrent),
    minGapMs: clamp(pacing.minGapMs),
    jitterMs: clamp(pacing.jitterMs),
  };
}

/** The effective pacing for a connection: its own override, or the category default. */
export function resolvePacing(conn: {
  authType: "apikey" | "oauth";
  pacing?: ConnectionPacing | null;
}): ConnectionPacing {
  if (conn.pacing) return normalizePacing(conn.pacing);
  return conn.authType === "oauth" ? OAUTH_DEFAULT : APIKEY_DEFAULT;
}

/** The category default itself, for surfacing in the UI as the placeholder value. */
export function defaultPacingFor(authType: "apikey" | "oauth"): ConnectionPacing {
  return authType === "oauth" ? { ...OAUTH_DEFAULT } : { ...APIKEY_DEFAULT };
}

function isNoop(config: ConnectionPacing): boolean {
  return config.maxConcurrent <= 0 && config.minGapMs <= 0 && config.jitterMs <= 0;
}

interface Gate {
  /** Requests currently past the concurrency check and not yet finished. */
  inFlight: number;
  /** Resolvers of requests parked on the concurrency limit, oldest first. */
  waiters: Array<() => void>;
  /** Earliest wall-clock time the next request may start (spacing + backoff). */
  nextAt: number;
}

const gates = new Map<string, Gate>();

function gateFor(key: string): Gate {
  let gate = gates.get(key);
  if (!gate) {
    gate = { inFlight: 0, waiters: [], nextAt: 0 };
    gates.set(key, gate);
  }
  return gate;
}

/**
 * A `Retry-After` (delta-seconds or HTTP-date) in milliseconds, clamped; a fixed
 * pause when the header is absent, which is the usual case for a personal
 * account's bare `429 RESOURCE_EXHAUSTED`.
 */
export function retryAfterMs(response: Response): number {
  const raw = response.headers.get("retry-after");
  if (raw) {
    const secs = Number(raw);
    if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0) * 1000, MAX_BACKOFF_MS);
    const when = Date.parse(raw);
    if (Number.isFinite(when)) return Math.min(Math.max(when - Date.now(), 0), MAX_BACKOFF_MS);
  }
  return DEFAULT_BACKOFF_MS;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run `fn` under the gate named `key`, honouring `config`. Waits for a
 * concurrency slot and the spacing/backoff window, runs the request, then sets
 * the next window from its status before releasing the slot to the next waiter.
 * The slot is always released, so one failure never wedges the connection.
 */
export async function paced<T extends Response>(
  key: string,
  config: ConnectionPacing,
  fn: () => Promise<T>
): Promise<T> {
  if (isNoop(config)) return fn();

  const max = config.maxConcurrent > 0 ? config.maxConcurrent : Number.POSITIVE_INFINITY;
  const gate = gateFor(key);

  // Concurrency: park until a slot frees up. Re-checked after each wake because
  // another parked request may have taken the slot first.
  while (gate.inFlight >= max) {
    await new Promise<void>((resolve) => gate.waiters.push(resolve));
  }
  gate.inFlight++;

  try {
    // Spacing: claim the next start slot *before* sleeping, so requests that
    // clear the concurrency check in the same tick reserve distinct, increasing
    // slots instead of all reading the same `nextAt` and waking together.
    const now = Date.now();
    const startAt = Math.max(now, gate.nextAt);
    const gap = config.minGapMs + Math.floor(Math.random() * Math.max(0, config.jitterMs));
    gate.nextAt = startAt + gap;
    if (startAt > now) await sleep(startAt - now);

    const response = await fn();

    // Backoff: a tripped limit widens the window past the ordinary gap.
    if (response.status === 429 || response.status === 503) {
      gate.nextAt = Math.max(gate.nextAt, Date.now() + retryAfterMs(response));
    }
    return response;
  } finally {
    gate.inFlight--;
    gate.waiters.shift()?.();
  }
}

/** Drop all gates. Exported for tests; the map is bounded by connection count. */
export function clearPacing(): void {
  gates.clear();
}
