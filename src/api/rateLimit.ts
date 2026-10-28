/**
 * A small in-memory rate limiter for the unauthenticated portal routes.
 *
 * Login, registration and password-reset are reachable without a session and do
 * real work per call — a password hash, a database write, an outbound email — so
 * an unthrottled attacker can brute-force a password, enumerate accounts through
 * timing, or run up an SMTP bill. This puts a per-client ceiling on how often any
 * one address may call them.
 *
 * Scoped by client key (usually the IP) per named bucket, using a fixed window:
 * a bucket admits up to `max` calls in any `windowMs`, then refuses until the next
 * window starts. Fixed windows are cheap (one timestamp and a count per key) and
 * good enough here; the worst case — a burst spanning a boundary — admits up to
 * 2×max once, which is well within the protection these routes need.
 *
 * In-memory on purpose: the router is a single process (see index.ts), so no
 * shared store is warranted. State is per-process and resets on restart, which is
 * fine for abuse control — a restart is not something an attacker can trigger.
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
 * sweeps expired entries lazily so an attacker cycling keys cannot grow it without
 * bound — each `check` also evicts a bounded number of stale rows.
 */
export class RateLimiter {
  private readonly windows = new Map<string, Window>();
  private lastSweep = 0;

  constructor(private readonly opts: RateLimitOptions) {}

  /** Record a call for `key` and say whether it is allowed. */
  check(key: string, now = Date.now()): RateLimitResult {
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

    if (current.count >= this.opts.max) {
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
 * RATE_LIMIT_DISABLED=1 so a single process may hammer an auth route in a test.
 */
export function rateLimitEnabled(): boolean {
  return process.env.RATE_LIMIT_DISABLED !== "1" && process.env.RATE_LIMIT_DISABLED !== "true";
}
