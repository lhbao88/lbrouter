import { createHash } from "node:crypto";
import type { ResolvedTarget } from "../types.js";

/**
 * Conversation affinity, for prompt-cache locality.
 *
 * A prompt cache is a property of the upstream *account*: Anthropic, OpenAI and
 * Gemini all keep the prefix per credential, and nothing one key cached can be
 * read by another. The router's balancing modes, though, deliberately spread
 * consecutive requests across accounts — round-robin rotates every request, and
 * weighted picks at random — so a multi-turn agent conversation that is
 * byte-identical up to the last turn was billed as a cache *write* (1.25x the
 * input price) on every key it touched, and never as a *read* (0.1x).
 *
 * This table pairs a conversation with the connection that served its previous
 * turn, and `preferAffine` moves that connection to the front of the list. It is
 * a preference, not a pin: every other target stays behind it in the order the
 * balancer chose, so a failover is still one attempt away, and a connection
 * that is unhealthy never appears in the list to begin with.
 *
 * The key is the stable head of the conversation — the system prompt and the
 * first user turn — not the whole body. Two conversations of one agent share
 * their prefix but differ later, and the prefix is exactly what the cache is
 * keyed on upstream.
 */

/** How long a conversation keeps its affinity. Longer than a cache's own TTL is pointless. */
const AFFINITY_TTL_MS = 5 * 60_000;

/** Bound on the table: an agent churns conversations, and this runs per request. */
const MAX_ENTRIES = 512;

/** Only the head of a turn is hashed; a long tool result adds nothing but cost. */
const HASH_CHARS = 4096;

interface AffinityEntry {
  connectionId: string;
  at: number;
}

const affinities = new Map<string, AffinityEntry>();

/** Pull the text out of a message whose content may be a string or a block array. */
function contentHead(content: unknown): string {
  if (typeof content === "string") return content.slice(0, HASH_CHARS);
  if (Array.isArray(content)) {
    const text = content
      .map((part: any) =>
        typeof part === "string" ? part : part?.text ?? part?.content ?? ""
      )
      .filter((t) => typeof t === "string" && t)
      .join("");
    return text.slice(0, HASH_CHARS);
  }
  return "";
}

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

  const system =
    typeof body.system === "string"
      ? body.system
      : Array.isArray(body.system)
        ? contentHead(body.system)
        : "";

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
  const first = messages.find((m: any) => m && m.role !== "system") ?? null;
  const head = first ? contentHead(first.content ?? first.text ?? "") : "";
  // A one-shot request with no conversation head has no cache to keep warm.
  if (!system && !head) return null;

  return createHash("sha256")
    .update(scope)
    .update("\u0000")
    .update(system)
    .update("\u0000")
    .update(head)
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
  key: string | null
): ResolvedTarget[] {
  if (!key || targets.length < 2) return targets;

  const entry = affinities.get(key);
  if (!entry) return targets;
  if (Date.now() - entry.at > AFFINITY_TTL_MS) {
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
export function rememberAffine(key: string | null, connectionId: string): void {
  if (!key) return;

  // Delete first so the re-insertion lands at the end of the Map's insertion
  // order — that order is this table's eviction queue.
  affinities.delete(key);
  affinities.set(key, { connectionId, at: Date.now() });

  if (affinities.size <= MAX_ENTRIES) return;
  const now = Date.now();
  for (const [k, v] of affinities) {
    if (now - v.at > AFFINITY_TTL_MS) affinities.delete(k);
  }
  // Still over the cap (every entry is fresh): drop the oldest insertions.
  while (affinities.size > MAX_ENTRIES) {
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
