/**
 * Runtime settings: the handful of knobs that are worth changing without a
 * restart, declared once so the API can validate them and the dashboard can
 * render them.
 *
 * Everything here is read through {@link getSettings}, which caches. The store
 * itself is a key/value table with no schema, so an unvalidated write happily
 * accepts a typo'd key and the setting the user believed they changed simply
 * goes on not existing.
 */

import { getSetting, setSetting } from "./store/repos.js";

export interface SettingDef {
  key: string;
  label: string;
  help: string;
  type: "number" | "boolean";
  default: number | boolean;
  min?: number;
  max?: number;
  unit?: string;
}

export const SETTING_DEFS: SettingDef[] = [
  {
    key: "requestTimeoutMs",
    label: "Request timeout",
    help: "How long a non-streaming upstream request may take before it is abandoned.",
    type: "number",
    default: 300_000,
    min: 5_000,
    max: 900_000,
    unit: "ms",
  },
  {
    key: "streamTimeoutMs",
    label: "Stream start timeout",
    help: "How long to wait for the first byte of a streaming reply. Long generations are unaffected — only the initial wait is capped.",
    type: "number",
    default: 120_000,
    min: 5_000,
    max: 900_000,
    unit: "ms",
  },
  {
    key: "maxFailurePenalty",
    label: "Failure damping",
    help: "Load balancing halves a connection's share once per consecutive failure, up to this many times. 0 disables damping; 3 means a failing connection drops to 1/8 of its weight.",
    type: "number",
    default: 3,
    min: 0,
    max: 6,
    unit: "halvings",
  },
  {
    key: "usageRetentionDays",
    label: "Usage log retention",
    help: "Older request logs are deleted automatically. 0 keeps everything, which grows the database without bound.",
    type: "number",
    default: 30,
    min: 0,
    max: 365,
    unit: "days",
  },
];

const DEFS_BY_KEY = new Map(SETTING_DEFS.map((def) => [def.key, def]));

export interface Settings {
  requestTimeoutMs: number;
  streamTimeoutMs: number;
  maxFailurePenalty: number;
  usageRetentionDays: number;
}

/**
 * Coerce and range-check one value, or say why it cannot be stored.
 *
 * Numbers arrive as strings from HTML form fields, so a numeric string is
 * accepted; an empty or non-numeric one is not, because Number("") is 0 and
 * would silently set a timeout to zero.
 */
export function validateSetting(
  key: string,
  raw: unknown
): { value: number | boolean } | { error: string } {
  const def = DEFS_BY_KEY.get(key);
  if (!def) {
    return {
      error: `Unknown setting "${key}". Known settings: ${SETTING_DEFS.map((d) => d.key).join(", ")}`,
    };
  }

  if (def.type === "boolean") {
    if (typeof raw === "boolean") return { value: raw };
    if (raw === "true") return { value: true };
    if (raw === "false") return { value: false };
    return { error: `${def.label} must be true or false` };
  }

  const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return { error: `${def.label} must be a number` };

  const min = def.min ?? Number.NEGATIVE_INFINITY;
  const max = def.max ?? Number.POSITIVE_INFINITY;
  if (num < min || num > max) {
    return { error: `${def.label} must be between ${min} and ${max}${def.unit ? ` ${def.unit}` : ""}` };
  }

  return { value: Math.round(num) };
}

/** Schema for the dashboard, so the settings form is not hand-maintained twice. */
export function describeSettings(): SettingDef[] {
  return SETTING_DEFS.map((def) => ({ ...def }));
}

/**
 * Cached because {@link getSettings} is on the hot path — the balancer reads
 * `maxFailurePenalty` once per candidate per request, and a SQLite round trip
 * per candidate is pure waste. The TTL is a backstop for writes that bypass
 * {@link updateSetting}; ordinary writes invalidate immediately.
 */
let cache: { value: Settings; at: number } | null = null;
const CACHE_TTL_MS = 5_000;

export function getSettings(): Settings {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;

  const value: Settings = {
    requestTimeoutMs: readNumber("requestTimeoutMs"),
    streamTimeoutMs: readNumber("streamTimeoutMs"),
    maxFailurePenalty: readNumber("maxFailurePenalty"),
    usageRetentionDays: readNumber("usageRetentionDays"),
  };

  cache = { value, at: Date.now() };
  return value;
}

/**
 * Read one number, clamping whatever is stored.
 *
 * A value written before a range changed — or by hand — must not be able to
 * put the router into a state its own API would reject.
 */
function readNumber(key: keyof Settings): number {
  const def = DEFS_BY_KEY.get(key)!;
  const fallback = def.default as number;
  const stored = getSetting<unknown>(key, fallback);
  const num = typeof stored === "number" ? stored : Number(stored);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(def.max ?? Infinity, Math.max(def.min ?? -Infinity, num));
}

/** Write one already-validated setting and drop the cache. */
export function updateSetting(key: string, value: number | boolean): void {
  setSetting(key, value);
  cache = null;
}

/** Current values merged over defaults — what the dashboard displays. */
export function getEffectiveSettings(): Settings {
  cache = null; // an admin read should never show a stale value
  return getSettings();
}
