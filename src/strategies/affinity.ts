import { createHash } from "node:crypto";
import type { ResolvedTarget } from "../types.js";
import { refreshAffinityPin, saveAffinityPin, deleteAffinityPin } from "../store/repos.js";

/**
 * Keep repeated conversation prefixes on the account that last served them.
 * Cache isolation varies by provider; account affinity also avoids crossing
 * upstream routing pools. This is a preference: unhealthy accounts and missing
 * candidates never prevent normal fallback.
 */

/** How long a conversation keeps its affinity. Longer than a cache's own TTL is pointless. */
const AFFINITY_TTL_MS = 5 * 60_000;

/** Bound on the table: an agent churns conversations, and this runs per request. */
const MAX_ENTRIES = 4096;

interface AffinityEntry {
  connectionId: string;
  at: number;
}

const affinities = new Map<string, AffinityEntry>();

/**
 * Whether a key came from a caller's explicit `prompt_cache_key`.
 *
 * Only those are written to SQLite. A client that names its conversation has
 * declared that the prefix should stay warm, and an in-memory pin dies on
 * restart (or a PM2 reload) mid-conversation — the next turn then lands on
 * another account and re-pays the cache write. Keys inferred from the prompt
 * head are left to the process: there are far more of them, and an agent
 * usually sends a cache key anyway.
 */
const explicitKeys = new Set<string>();

/**
 * The stable head of the conversation, as an opaque key, or null when the body
 * has nothing stable to key on.
 *
 * Works for both public request shapes: chat completions / Anthropic Messages
 * (`messages`) and the Responses surface (`input`). `scope` distinguishes the
 * model or combo, so one conversation's affinity never pulls a request for a
 * different model onto the wrong account.
 */
export function conversationKey(body: any, scope: string): string | null {
  if (!body || typeof body !== "object") return null;
  if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key) {
    // Remembered as explicit; the reason is stated on `explicitKeys`.
    const key = createHash("sha256").update(JSON.stringify([scope, "explicit", body.prompt_cache_key])).digest("hex");
    explicitKeys.add(key);
    return key;
  }

  const messages = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : [];

  /**
   * The first turn the *user* sent, not simply `messages[0]`.
   *
   * A chat-completions body commonly opens with its system message, so keying on
   * the first entry made every conversation from one client with the same system
   * prompt the same conversation — and pinned all of them to whichever account
   * happened to serve the last one.
   */
  const first = messages.find((m: any) => m?.role === "user") ?? null;
  const head = typeof body.input === "string" ? body.input : first?.content ?? first?.text ?? "";
  const instructions = messages.filter((m: any) => m?.role === "system" || m?.role === "developer");
  // A one-shot request with no conversation head has no cache to keep warm.
  if (!body.system && !head && !body.instructions && instructions.length === 0) return null;

  return createHash("sha256")
    .update(JSON.stringify([scope, "prefix", body.system ?? "", body.instructions ?? "", instructions, head]))
    .digest("hex");
}

/**
 * Move the connection that served this conversation's previous turn to the
 * front, if it is still one of the candidates.
 *
 * Never adds or removes a target, and never reorders anything else: the
 * balancer's decision for every other position stands.
 *
 * Two lifetimes are told apart: `ageMs` is how long since the last *turn* may
 * pass before the pin is dead, and `ttlMs` how long a pin is worth writing at
 * all (a persisted pin is only loaded within it). A conversation with turns
 * minutes apart is alive; one touched an hour ago, without the cache living
 * that long, is not.
 */
export function preferAffine(
  targets: ResolvedTarget[],
  key: string | null,
  ttlMs = AFFINITY_TTL_MS,
  /** The TTL the pin was written under; a new turn only ages it by its own. */
  ageMs = ttlMs
): ResolvedTarget[] {
  if (!key || targets.length < 2) return targets;

  let entry = affinities.get(key);
  if (!entry && explicitKeys.has(key)) {
    // An explicit conversation pin outlives the process it was made in; the
    // table is small (only named conversations) and read once per request.
    const pin = refreshAffinityPin(key);
    if (pin) {
      entry = { connectionId: pin.connectionId, at: pin.at };
      // Keep it in the process table too: a later turn should not hit SQLite.
      affinities.set(key, entry);
    }
  }
  if (!entry) return targets;
  if (Date.now() - entry.at >= ageMs) {
    affinities.delete(key);
    return targets;
  }

  const index = targets.findIndex((t) => t.connection.id === entry.connectionId);
  // Not a candidate any more — in cooldown, disabled, or a different pool.
  // Leave the balancer's order untouched rather than honouring a dead pin.
  if (index <= 0) return targets;
  /**
   * A key with a recent failure is not a cache to protect: it is a key to
   * avoid. Moving it to the front would also undo the balancer's damping of
   * it, so the affinity is ignored until it has answered cleanly again.
   */
  if ((targets[index].connection.stats.consecutiveFailures ?? 0) > 0) return targets;

  return [targets[index], ...targets.slice(0, index), ...targets.slice(index + 1)];
}

/** Remember which connection served this conversation, for its next turn. */
export function rememberAffine(
  key: string | null,
  connectionId: string,
  ttlMs = AFFINITY_TTL_MS,
  maxEntries = MAX_ENTRIES
): void {
  if (!key) return;

  // Delete first so the re-insertion lands at the end of the Map's insertion
  // order — that order is this table's eviction queue.
  affinities.delete(key);
  affinities.set(key, { connectionId, at: Date.now() });
  // A named conversation is written through, so a restart keeps the pin; see
  // `explicitKeys`. The in-memory entry above is still what the next turn reads.
  if (explicitKeys.has(key)) saveAffinityPin(key, connectionId);

  if (affinities.size <= maxEntries) return;
  const now = Date.now();
  for (const [k, v] of affinities) {
    if (now - v.at >= ttlMs) affinities.delete(k);
  }
  // Still over the cap (every entry is fresh): drop the oldest insertions.
  while (affinities.size > maxEntries) {
    const oldest = affinities.keys().next();
    if (oldest.done) break;
    affinities.delete(oldest.value);
  }
}

/**
 * Drop a conversation's affinity when that connection failed on it.
 *
 * A pin is a bet that the prefix is still cached *there*. A failed request says
 * the opposite — the account is cooling down, rate limited, or gone — and a pin
 * that survives it would put the broken key first on the next turn, ahead of
 * the healthy ones the balancer chose. Only the matching connection is dropped:
 * a conversation that fails over to a good key keeps that key's affinity.
 */
export function forgetAffine(key: string | null, connectionId: string): void {
  if (!key) return;
  if (affinities.get(key)?.connectionId === connectionId) {
    affinities.delete(key);
    if (explicitKeys.has(key)) deleteAffinityPin(key);
  }
}

/** Drop every affinity. Exported for tests, and for a config reset. */
export function resetAffinity(): void {
  // Only this process's memory: a reset is what a restart leaves behind, and a
  // restart does not wipe SQLite — an explicit conversation's pin is the whole
  // point of persisting it. A test that needs the table empty clears it too.
  affinities.clear();
  explicitKeys.clear();
}

/** Reorder accounts within their existing model slots, preserving model order. */
export function preferAffineGroups(
  targets: ResolvedTarget[],
  keyFor: (target: ResolvedTarget) => string | null,
  ttlMs = AFFINITY_TTL_MS
): ResolvedTarget[] {
  const groups = new Map<string, ResolvedTarget[]>();
  const groupFor = (t: ResolvedTarget) => JSON.stringify([t.provider, t.model, t.address ?? null]);
  for (const target of targets) {
    const id = groupFor(target);
    const group = groups.get(id) ?? [];
    group.push(target);
    groups.set(id, group);
  }
  for (const [id, group] of groups) {
    groups.set(id, preferAffine(group, keyFor(group[0]), ttlMs));
  }
  const positions = new Map<string, number>();
  return targets.map((target) => {
    const id = groupFor(target);
    const position = positions.get(id) ?? 0;
    positions.set(id, position + 1);
    return groups.get(id)![position];
  });
}
