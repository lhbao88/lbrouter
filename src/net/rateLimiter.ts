/**
 * A small fixed-window rate limiter, shared by the portal auth routes and the
 * per-key RPM cap on `/v1`.
 *
 * A bucket admits up to `max` calls per `key` in any `windowMs`, then refuses
 * until the next window starts. Fixed windows are cheap — one timestamp and a
 * count per key — and good enough here; the worst case, a burst spanning a
 * boundary, admits up to 2×max once, which is well within what these limits need
 * to stop.
 *
 * In-memory on purpose: the router is a single process (see index.ts), so no
 * shared store is warranted. State is per-process and resets on restart, which is
 * fine for rate limiting — a restart is not something a client can trigger.
 */

interface Window {
  /** Epoch ms when the current window started. */
  start: number;
  count: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the window resets, for a Retry-After header. */
  retryAfter: number;
}

export interface RateLimitOptions {
  /** Calls permitted per key within one window. */
  max: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /**
   * When false the limiter is a pass-through. Tests set this so a script that
   * legitimately exercises a route many times is not throttled; production leaves
   * it on.
   */
  enabled?: boolean;
}

/**
 * One named limiter. Holds its own key→window map so buckets never collide, and
 * sweeps expired entries lazily so a client cycling keys cannot grow it without
 * bound — each `check` evicts stale rows once per window.
 */
export class RateLimiter {
  private readonly windows = new Map<string, Window>();
  private lastSweep = 0;

  constructor(private readonly opts: RateLimitOptions) {}

  /** Record a call for `key` and say whether it is allowed. */
  check(key: string, now = Date.now()): RateLimitResult {
    return this.checkWithLimit(key, this.opts.max, now);
  }

  /**
   * Like {@link check}, but with the ceiling supplied per call rather than fixed
   * at construction. The per-key `/v1` RPM cap needs this: each key carries its
   * own limit, so one shared counter keyed by key id compares against a different
   * `max` each time instead of spawning a limiter per key.
   */
  checkWithLimit(key: string, max: number, now = Date.now()): RateLimitResult {
    if (this.opts.enabled === false) return { allowed: true, retryAfter: 0 };

    // Periodic sweep: at most once per window, drop every entry whose window has
    // elapsed. Bounds memory under a spray of distinct keys.
    if (now - this.lastSweep > this.opts.windowMs) {
      this.lastSweep = now;
      for (const [k, w] of this.windows) {
        if (now - w.start >= this.opts.windowMs) this.windows.delete(k);
      }
    }

    const current = this.windows.get(key);
    if (!current || now - current.start >= this.opts.windowMs) {
      this.windows.set(key, { start: now, count: 1 });
      return { allowed: true, retryAfter: 0 };
    }

    if (current.count >= max) {
      const retryAfter = Math.max(1, Math.ceil((current.start + this.opts.windowMs - now) / 1000));
      return { allowed: false, retryAfter };
    }

    current.count++;
    return { allowed: true, retryAfter: 0 };
  }

  /** Test helper: forget all state. */
  reset(): void {
    this.windows.clear();
    this.lastSweep = 0;
  }
}

/**
 * Whether rate limiting is on. Off only when explicitly disabled, so production
 * (where the env var is absent) is protected by default; the verify scripts set
 * RATE_LIMIT_DISABLED=1 so a single process may hammer a route in a test.
 */
export function rateLimitEnabled(): boolean {
  return process.env.RATE_LIMIT_DISABLED !== "1" && process.env.RATE_LIMIT_DISABLED !== "true";
}
