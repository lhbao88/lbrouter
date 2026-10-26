import { createHash } from "node:crypto";
import type { ResolvedTarget } from "../types.js";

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
    return createHash("sha256").update(JSON.stringify([scope, "explicit", body.prompt_cache_key])).digest("hex");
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
 */
export function preferAffine(
  targets: ResolvedTarget[],
  key: string | null,
  ttlMs = AFFINITY_TTL_MS
): ResolvedTarget[] {
  if (!key || targets.length < 2) return targets;

  const entry = affinities.get(key);
  if (!entry) return targets;
  if (Date.now() - entry.at >= ttlMs) {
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
export function rememberAffine(key: string | null, connectionId: string, ttlMs = AFFINITY_TTL_MS, maxEntries = MAX_ENTRIES): void {
  if (!key) return;

  // Delete first so the re-insertion lands at the end of the Map's insertion
  // order — that order is this table's eviction queue.
  affinities.delete(key);
  affinities.set(key, { connectionId, at: Date.now() });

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
  if (affinities.get(key)?.connectionId === connectionId) affinities.delete(key);
}

/** Drop every affinity. Exported for tests, and for a config reset. */
export function resetAffinity(): void {
  affinities.clear();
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
