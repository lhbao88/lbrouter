import type { ErrorClassification } from "../types.js";

/**
 * Classify error and determine if should fallback + cooldown duration
 */
export function classifyError(
  status: number,
  responseBody?: any,
  headers?: Headers
): ErrorClassification {
  // Retry-After header parsing
  let retryAfter: string | null = null;
  if (headers) {
    const retryAfterHeader = headers.get("Retry-After");
    if (retryAfterHeader) {
      const seconds = parseInt(retryAfterHeader, 10);
      if (isFinite(seconds)) {
        retryAfter = new Date(Date.now() + seconds * 1000).toISOString();
      } else {
        // Try parsing as date
        const date = new Date(retryAfterHeader);
        if (!isNaN(date.getTime())) {
          retryAfter = date.toISOString();
        }
      }
    }
  }

  // Rate limit errors → long cooldown
  if (status === 429) {
    return {
      shouldFallback: true,
      cooldownMs: retryAfter ? 0 : 60_000, // 1 min default
      retryAfter,
    };
  }

  // Auth errors → no fallback (credential issue)
  if (status === 401 || status === 403) {
    return {
      shouldFallback: false,
      cooldownMs: 0,
      retryAfter: null,
    };
  }

  // Bad request → no fallback (client error)
  if (status === 400 || status === 404 || status === 422) {
    return {
      shouldFallback: false,
      cooldownMs: 0,
      retryAfter: null,
    };
  }

  // Payment required (insufficient quota) → fallback
  if (status === 402) {
    return {
      shouldFallback: true,
      cooldownMs: 300_000, // 5 min
      retryAfter: null,
    };
  }

  // Server errors → fallback with short cooldown
  if (status >= 500 && status < 600) {
    return {
      shouldFallback: true,
      cooldownMs: status === 503 ? 30_000 : 10_000, // 503: 30s, others: 10s
      retryAfter,
    };
  }

  // 408 Request Timeout → fallback
  if (status === 408) {
    return {
      shouldFallback: true,
      cooldownMs: 5_000,
      retryAfter: null,
    };
  }

  // Unknown error → no fallback
  return {
    shouldFallback: false,
    cooldownMs: 0,
    retryAfter: null,
  };
}

/**
 * Check if connection is in cooldown
 */
export function isInCooldown(cooldownUntil: string | null): boolean {
  if (!cooldownUntil) return false;
  return new Date(cooldownUntil).getTime() > Date.now();
}

/**
 * Calculate cooldown until timestamp
 */
export function calculateCooldownUntil(cooldownMs: number): string {
  return new Date(Date.now() + cooldownMs).toISOString();
}

/**
 * Resolve a classification into the timestamp to store, or null for no cooldown.
 *
 * A Retry-After header wins over the computed duration, which is why a 429 with
 * that header reports `cooldownMs: 0` — callers must not read that as "no
 * cooldown", or a rate-limited connection stays in rotation.
 */
export function resolveCooldownUntil(
  classification: ErrorClassification
): string | null {
  if (classification.retryAfter) return classification.retryAfter;
  if (classification.cooldownMs > 0) {
    return calculateCooldownUntil(classification.cooldownMs);
  }
  return null;
}
