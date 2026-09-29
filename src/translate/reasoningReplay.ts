/**
 * xAI reasoning replay: the previous turn's `reasoning` items, kept for the next
 * one.
 *
 * The xAI Responses backend is not satisfied by a replayed tool exchange that
 * carries only the call and its result. It expects the assistant turn's
 * `reasoning` items — opaque, `encrypted_content`-bearing blobs the model
 * produced alongside the call — to be replayed with it. Drop them and the model
 * loses the thread it was on, which an agent client experiences as the model
 * re-calling the same tool: the same failure mode Gemini's thought signatures
 * produce, from the same cause.
 *
 * The reference implementation treats this as required rather than optional —
 * CLIProxyAPI's `applyXAIReasoningReplayCacheRequired` is named for it — and
 * keeps a per-session cache with a one-hour TTL. This is brouter's version of
 * that cache.
 *
 * An OpenAI-shaped client has nowhere to carry the blob: it sees a tool call,
 * runs it, and echoes back `tool_call_id`, `role` and `content`. So the value is
 * cached here against the call id brouter minted, exactly as a Gemini thought
 * signature is, and replayed by the executor that needs it.
 *
 * Scope, deliberately narrow: only the `grokcli` executor asks for this. The
 * ChatGPT Codex backend speaks the same dialect but has its own continuation
 * rules, so a shared cache would be a guess about a provider nobody asked about.
 * Capture is unconditional because it is inert — nothing reads these entries
 * unless an executor asks.
 */
import { putReplayState, getReplayState, clearReplayState } from "../store/replayStore.js";

const KIND = "xai-reasoning";

/**
 * One hour, matching the reference. A reasoning chain is only meaningful while
 * the turn it belongs to is still being continued; a conversation picked up
 * after an hour has moved on.
 */
const TTL_MS = 60 * 60 * 1000;

/**
 * A reasoning item is stored whole.
 *
 * `encrypted_content` is the part the backend actually needs, but the item's
 * other members (`id`, `summary`, `type`) travel with it so what is replayed is
 * the object the model produced rather than a reconstruction — the reference
 * makes the same choice, and a partial item risks being rejected as malformed.
 */
function encode(items: unknown[]): string {
  return JSON.stringify(items);
}

function decode(raw: string | undefined): unknown[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remember the reasoning items that accompanied a turn's tool calls.
 *
 * Stored against *every* call in the turn: a client replays one assistant
 * message and its results, and which of several parallel calls a later lookup
 * arrives on is not something this layer controls.
 */
export function rememberReasoningReplay(callIds: string[], items: unknown[]): void {
  if (callIds.length === 0 || items.length === 0) return;
  const value = encode(items);
  for (const callId of callIds) {
    if (callId) putReplayState(KIND, callId, value, TTL_MS);
  }
}

/**
 * The ids a lookup should try for one client-supplied call id.
 *
 * A tool call id does not necessarily survive the trip out and back. brouter
 * renumbers ids it hands to a client — see `toolIdMinter` — so that a provider
 * numbering its calls positionally per turn cannot give two calls one identity.
 * The renumbered form keeps the original as a suffix,
 * `toolu_br<seq>-<original>`, which is what makes this recoverable: the
 * reasoning was cached under the id the *upstream* used, and the client echoes
 * back the renumbered one.
 *
 * Without this the lookup misses, the reasoning is never replayed, and an xAI
 * backend that requires it loses the thread — which an agent experiences as the
 * model re-calling the same tool forever.
 */
function candidateIds(callId: string): string[] {
  const minted = /^toolu_br[0-9a-z]+-(.+)$/.exec(callId);
  return minted ? [callId, minted[1]] : [callId];
}

/**
 * The reasoning items to replay for a set of calls, deduplicated.
 *
 * A turn's calls all point at the same items, so collecting them per call and
 * flattening would replay the same reasoning once per call — which the backend
 * reads as several distinct reasoning blocks. Deduplicating on the serialised
 * form keeps one copy however many calls quoted it.
 */
export function reasoningReplayFor(callIds: string[]): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];

  for (const callId of callIds) {
    if (!callId) continue;
    let raw: string | undefined;
    for (const candidate of candidateIds(callId)) {
      raw = getReplayState(KIND, candidate);
      if (raw) break;
    }
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);

    const items = decode(raw);
    if (items) out.push(...items);
  }

  return out;
}

/** Drop every cached reasoning chain. Exported for tests. */
export function clearReasoningReplay(): void {
  clearReplayState(KIND);
}

/**
 * Pull the `reasoning` items out of a Responses `output` array.
 *
 * Only items that carry something replayable are returned: a reasoning item
 * with no `encrypted_content` has no state to restore, and re-sending it would
 * add a block the backend cannot use.
 */
export function reasoningItemsOf(output: unknown): unknown[] {
  if (!Array.isArray(output)) return [];
  return output.filter(
    (item: any) =>
      item &&
      item.type === "reasoning" &&
      (typeof item.encrypted_content === "string" ? item.encrypted_content.length > 0 : true)
  );
}

/**
 * Whether an item already present in a request is this reasoning block.
 *
 * Used to avoid replaying state the caller supplied itself — a client that
 * already carries the reasoning items (Codex does, xAI's own CLI does) must not
 * receive a second copy, which would present the turn as having reasoned twice.
 */
export function hasReasoningItem(items: unknown[], candidate: any): boolean {
  const wanted = candidate?.encrypted_content;
  if (!wanted) return false;
  return items.some(
    (item: any) => item?.type === "reasoning" && item?.encrypted_content === wanted
  );
}
