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
import { publicBaseUrl } from "./config.js";

export interface SettingOption {
  value: string;
  label: string;
}

export interface SettingDef {
  key: string;
  label: string;
  help: string;
  type: "number" | "boolean" | "select" | "string";
  default: number | boolean | string;
  min?: number;
  max?: number;
  unit?: string;
  placeholder?: string;
  /** For `select`: the allowed values, in the order the dashboard lists them. */
  options?: SettingOption[];
}

export const SETTING_DEFS: SettingDef[] = [
  {
    key: "publicUrl",
    label: "Public URL",
    help: "The address clients reach this server on, e.g. https://api.trolygv.com. Shown in the connection examples and used to build OAuth redirect URIs. Leave blank to derive it from the server's own host and port.",
    type: "string",
    default: "",
    placeholder: "https://api.trolygv.com",
  },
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
    key: "balanceMode",
    label: "Load balancing",
    help: "How the router picks among several accounts of the same provider. Priority follows the per-account priority number strictly (lowest first); Weighted shares traffic by weight; Round-robin rotates evenly; Least latency prefers the fastest-responding account. Every mode falls through to the next account when one fails.",
    type: "select",
    default: "weighted",
    options: [
      { value: "weighted", label: "Weighted — share by capacity" },
      { value: "priority", label: "Priority — strict account order" },
      { value: "round-robin", label: "Round-robin — rotate evenly" },
      { value: "least-latency", label: "Least latency — prefer the fastest" },
    ],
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

import type { BalanceMode } from "./strategies/connectionPool.js";

export interface Settings {
  publicUrl: string;
  requestTimeoutMs: number;
  streamTimeoutMs: number;
  balanceMode: BalanceMode;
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
): { value: number | boolean | string } | { error: string } {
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

  if (def.type === "select") {
    const allowed = def.options ?? [];
    const match = allowed.find((o) => o.value === raw);
    if (!match) {
      return {
        error: `${def.label} must be one of: ${allowed.map((o) => o.value).join(", ")}`,
      };
    }
    return { value: match.value };
  }

  if (def.type === "string") {
    if (typeof raw !== "string") return { error: `${def.label} must be text` };
    const trimmed = raw.trim();
    // The public URL is the one string setting so far, and a malformed one would
    // silently break every example and OAuth redirect. Empty is allowed — it
    // means "derive from host/port".
    if (def.key === "publicUrl" && trimmed) {
      try {
        const url = new URL(trimmed);
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          return { error: "Public URL must start with http:// or https://" };
        }
      } catch {
        return { error: "Public URL is not a valid URL, e.g. https://api.example.com" };
      }
    }
    return { value: trimmed.replace(/\/+$/, "") };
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
    publicUrl: readString("publicUrl"),
    requestTimeoutMs: readNumber("requestTimeoutMs"),
    streamTimeoutMs: readNumber("streamTimeoutMs"),
    balanceMode: readSelect("balanceMode") as BalanceMode,
    maxFailurePenalty: readNumber("maxFailurePenalty"),
    usageRetentionDays: readNumber("usageRetentionDays"),
  };

  cache = { value, at: Date.now() };
  return value;
}

/**
 * Read one select value, falling back to the default when what is stored is not
 * one of the declared options — the same defensive stance `readNumber` takes
 * for a range that shrank under a value written before it.
 */
function readSelect(key: keyof Settings): string {
  const def = DEFS_BY_KEY.get(key)!;
  const fallback = def.default as string;
  const stored = getSetting<unknown>(key, fallback);
  return (def.options ?? []).some((o) => o.value === stored)
    ? (stored as string)
    : fallback;
}

/**
 * Read one string setting, falling back to the default when nothing (or a
 * non-string) is stored.
 */
function readString(key: keyof Settings): string {
  const def = DEFS_BY_KEY.get(key)!;
  const fallback = def.default as string;
  const stored = getSetting<unknown>(key, fallback);
  return typeof stored === "string" ? stored : fallback;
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
export function updateSetting(key: string, value: number | boolean | string): void {
  setSetting(key, value);
  cache = null;
}

/** Current values merged over defaults — what the dashboard displays. */
export function getEffectiveSettings(): Settings {
  cache = null; // an admin read should never show a stale value
  return getSettings();
}

/**
 * The origin clients actually reach this server on, preferring the admin-set
 * `publicUrl` setting over the `PUBLIC_URL` env and finally the bind address.
 *
 * Lives here rather than in config.ts because it reads the settings store, which
 * config.ts cannot import (config is imported by the store itself). This is the
 * value every connection example, `/v1` base and OAuth redirect should use, so a
 * domain typed into Settings takes effect without a restart or an env edit.
 */
export function resolvedPublicUrl(): string {
  const fromSetting = readString("publicUrl").trim().replace(/\/+$/, "");
  if (fromSetting) return fromSetting;
  return publicBaseUrl();
}
