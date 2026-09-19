/**
 * Gemini 3.x thought signatures, kept across the tool round trip.
 *
 * A thinking Gemini model that decides to call a tool returns the call with an
 * opaque `thoughtSignature` sibling — the encoded reasoning that led to that
 * call. When the conversation is replayed on the next turn, the signature has
 * to travel back with its `functionCall`, and the API rejects the request
 * outright without it:
 *
 *   400 INVALID_ARGUMENT — "Function call is missing a thought_signature in
 *   functionCall parts. This is required for tools to work correctly."
 *
 * An OpenAI-shaped client has nowhere to carry that value: it sees a tool call,
 * runs it, and echoes back only `tool_call_id`, `role` and `content`. So a
 * stateless router that merely forwards the conversation drops the signature and
 * every second turn of every tool-using request fails — which an agent client
 * experiences as "the model never learned anything", re-calling the same tool
 * until the turn runs out.
 *
 * The signature cannot be reconstructed or faked, so it is cached here, keyed by
 * the tool call id this router generated for the client to quote back. Entries
 * are small, short-lived, and bounded: a signature is only meaningful while the
 * conversation it belongs to is still being continued.
 */

const TTL_MS = 30 * 60 * 1000;
/** Bound on live entries, so a long-running server cannot grow without limit. */
const MAX_ENTRIES = 2_000;

interface Entry {
  signature: string;
  /** Guard against a call id being reused for a different function. */
  name: string;
  expiresAt: number;
}

const signatures = new Map<string, Entry>();

function prune(now: number): void {
  for (const [key, entry] of signatures) {
    if (entry.expiresAt <= now) signatures.delete(key);
  }
  // Oldest-first eviction: Map preserves insertion order, and a signature past
  // its usefulness is always the least recently stored.
  while (signatures.size > MAX_ENTRIES) {
    const oldest = signatures.keys().next().value;
    if (oldest === undefined) break;
    signatures.delete(oldest);
  }
}

/** Record the signature that came back with a function call. */
export function rememberThoughtSignature(
  id: string | undefined,
  name: string | undefined,
  signature: string | undefined
): void {
  if (!id || !signature) return;
  const now = Date.now();
  prune(now);
  signatures.set(id, { signature, name: name ?? "", expiresAt: now + TTL_MS });
}

/**
 * The signature for a call being replayed, or undefined when this router never
 * saw one — a call the model made in a different session, or one from a provider
 * that does not use signatures. Returning undefined leaves the caller to send
 * the function call exactly as it would have before, which is correct for every
 * model that does not require a signature.
 */
export function thoughtSignatureFor(
  id: string | undefined,
  name: string | undefined
): string | undefined {
  if (!id) return undefined;
  const now = Date.now();
  const entry = signatures.get(id);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    signatures.delete(id);
    return undefined;
  }
  // A recycled id pointing at a different function must not carry the old
  // signature: signing the wrong call is a hard 400, worse than no signature.
  if (entry.name && name && entry.name !== name) return undefined;
  return entry.signature;
}

/** Drop everything. Exported for tests; the cache is self-managing. */
export function clearThoughtSignatures(): void {
  signatures.clear();
}
