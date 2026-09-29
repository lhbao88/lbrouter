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
 * The signature cannot be reconstructed or faked, so it is cached against the
 * tool call id this router generated for the client to quote back.
 *
 * The cache is in the database, not in a module-level Map. The Map was correct
 * on a laptop and wrong on a server: every `systemctl restart` — which is how a
 * deploy ends — emptied it, so an agent mid-conversation had its very next turn
 * rejected. State the provider expects to see echoed back must outlive the
 * process that issued it. See `src/store/replayStore.ts`.
 */
import { putReplayState, getReplayState, clearReplayState } from "../store/replayStore.js";

const KIND = "gemini-thought-signature";

/**
 * How long a signature stays usable.
 *
 * Bounded because the state belongs to a conversation that is being continued
 * *now*: a signature from a session abandoned an hour ago will never be quoted
 * back. It is also a bound on the table.
 */
const TTL_MS = 6 * 60 * 60 * 1000;

/**
 * A stored signature is one opaque string. The function name rides along with it
 * because a signature is only valid for the call it was issued for: signing the
 * wrong call is a hard 400, which is worse than sending no signature at all.
 */
function encode(name: string, signature: string): string {
  return JSON.stringify({ name, signature });
}

function decode(raw: string | undefined): { name: string; signature: string } | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.signature === "string" && parsed.signature) {
      return { name: typeof parsed.name === "string" ? parsed.name : "", signature: parsed.signature };
    }
  } catch {
    /* a value written by an older build; treat it as absent */
  }
  return undefined;
}

/** Record the signature that came back with a function call. */
export function rememberThoughtSignature(
  id: string | undefined,
  name: string | undefined,
  signature: string | undefined
): void {
  if (!id || !signature) return;
  putReplayState(KIND, id, encode(name ?? "", signature), TTL_MS);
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

  /**
   * The id may have been renumbered on its way to the client.
   *
   * brouter mints its own tool-call ids so a provider numbering them per turn
   * cannot collide, keeping the original as a suffix — see `toolIdMinter`. The
   * signature was cached under the upstream's id, so the renumbered form has to
   * be unwrapped before the lookup or it misses and the call is replayed
   * unsigned, which Gemini 3.x rejects outright.
   */
  const minted = /^toolu_br[0-9a-z]+-(.+)$/.exec(id);
  const entry = decode(getReplayState(KIND, id)) ?? (minted ? decode(getReplayState(KIND, minted[1])) : undefined);
  if (!entry) return undefined;
  // A recycled id pointing at a different function must not carry the old
  // signature: signing the wrong call is a hard 400, worse than no signature.
  if (entry.name && name && entry.name !== name) return undefined;
  return entry.signature;
}

/** Drop every cached signature. Exported for tests; the store is self-managing. */
export function clearThoughtSignatures(): void {
  clearReplayState(KIND);
}
