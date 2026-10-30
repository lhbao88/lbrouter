/**
 * In-memory feed of recent traffic, for the dashboard's "Live traffic" view.
 *
 * The usage log is the record of what happened, written once a request finishes
 * and read back from SQLite. That is the right store for history, but it is the
 * wrong source for a live picture: a re-read every couple of seconds either
 * returns rows already drawn or, with streaming, misses requests for as long as
 * they are open. What a live view wants is a small ring of the last N *events*
 * as they occur, each stamped the moment its request began — which is exactly
 * what a bounded, process-local buffer gives cheaply.
 *
 * Process-local on purpose. Restarting the server empties it and that is fine:
 * the buffer holds a few seconds of activity, not state anyone relies on. A new
 * hit arrives within moments and the picture fills back in.
 */

export interface LiveEvent {
  /** Monotonic sequence, so a poller can ask for "anything after N". */
  seq: number;
  /** When the request started, epoch ms — the moment the pulse leaves the hub. */
  ts: number;
  /** Provider label, the same string the usage log records (`target.address` head). */
  provider: string;
  /** Model id the caller addressed, for the tooltip/detail. */
  model: string;
  /** Combo name when the request was for a routed combo, else null. */
  combo: string | null;
  /** HTTP-ish outcome the request would have; 0 while in flight, set on record. */
  status: number;
  /** Completed latency, ms. 0 while in flight. */
  latencyMs: number;
  /** Total tokens (prompt + completion), 0 until known. */
  tokens: number;
  /** True while the request is open; flipped false when it settles. */
  inFlight: boolean;
}

/** How many events the ring keeps. A few hundred is a couple of minutes at most. */
const MAX_EVENTS = 400;

/**
 * How long an in-flight event may stay open before a poller should ignore it.
 *
 * A request that is never settled — a client that vanished mid-stream, a bug —
 * would otherwise pulse forever. Pollers treat a stale in-flight event as gone;
 * the ring itself is bounded regardless.
 */
const STALE_IN_FLIGHT_MS = 5 * 60 * 1000;

const events: LiveEvent[] = [];
let nextSeq = 1;

/** Allocate a sequence number. Called for both new events and closures. */
function bumpSeq(): number {
  return nextSeq++;
}

/**
 * Record the START of a request. Returns the event's handle (its `seq`) so the
 * caller can settle it later with {@link finishLiveRequest}.
 */
export function beginLiveRequest(meta: {
  provider: string;
  model: string;
  combo?: string | null;
}): number {
  const ev: LiveEvent = {
    seq: bumpSeq(),
    ts: Date.now(),
    provider: meta.provider || "unknown",
    model: meta.model || "",
    combo: meta.combo ?? null,
    status: 0,
    latencyMs: 0,
    tokens: 0,
    inFlight: true,
  };
  events.push(ev);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  return ev.seq;
}

/**
 * Settle a request that was begun earlier: fill in outcome and leave it in the
 * ring as a completed event (a short fading trail is what makes the animation
 * read as motion rather than a single flash).
 */
export function finishLiveRequest(
  seq: number,
  result: { status: number; latencyMs: number; tokens?: number }
): void {
  const ev = findBySeq(seq);
  if (!ev) return;
  ev.status = result.status;
  ev.latencyMs = result.latencyMs;
  ev.tokens = result.tokens ?? 0;
  ev.inFlight = false;
}

/** Record a complete event in one call, for paths that do not track a start. */
export function recordLiveEvent(meta: {
  provider: string;
  model: string;
  combo?: string | null;
  status: number;
  latencyMs: number;
  tokens?: number;
}): void {
  const ev: LiveEvent = {
    seq: bumpSeq(),
    ts: Date.now(),
    provider: meta.provider || "unknown",
    model: meta.model || "",
    combo: meta.combo ?? null,
    status: meta.status,
    latencyMs: meta.latencyMs,
    tokens: meta.tokens ?? 0,
    inFlight: false,
  };
  events.push(ev);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
}

function findBySeq(seq: number): LiveEvent | undefined {
  // Newest-first scan: a settle almost always concerns a recent event.
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].seq === seq) return events[i];
  }
  return undefined;
}

export interface LiveTrafficSnapshot {
  /** Highest sequence currently in the ring; pass as `since` to get only newer. */
  cursor: number;
  events: LiveEvent[];
  inFlight: number;
  /** Events settled in the last 60s, for a "requests/min" style figure. */
  recentRate: number;
  /** Timespan the ring covers, ms (newest ts − oldest ts), for scaling the view. */
  spanMs: number;
}

/**
 * The snapshot a poller reads: events newer than `since`, plus live counts.
 *
 * `since` is the previous snapshot's `cursor`. On a first call (no cursor) the
 * caller gets the whole ring, so the view can backfill immediately instead of
 * starting empty.
 */
export function getLiveTraffic(since?: number): LiveTrafficSnapshot {
  const now = Date.now();
  const cutoff = typeof since === "number" && Number.isFinite(since) ? since : -1;

  // Drop stale in-flight events so a vanished request does not pulse forever.
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].inFlight && now - events[i].ts > STALE_IN_FLIGHT_MS) {
      events[i].inFlight = false;
      events[i].status = events[i].status || 0;
    }
  }

  const fresh = events.filter((e) => e.seq > cutoff);
  const inFlight = events.reduce((n, e) => n + (e.inFlight ? 1 : 0), 0);
  const recentRate = events.filter((e) => !e.inFlight && now - e.ts <= 60_000).length;
  const oldest = events.length ? events[0].ts : now;
  const spanMs = Math.max(1000, now - oldest);

  return {
    cursor: nextSeq - 1,
    events: fresh,
    inFlight,
    recentRate,
    spanMs,
  };
}

/** Clear the ring — used by tests, and handy after a batch of internal calls. */
export function resetLiveTraffic(): void {
  events.length = 0;
  nextSeq = 1;
}
