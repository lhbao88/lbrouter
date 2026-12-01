/**
 * How a provider that just said "your pass for this period is used up" is
 * treated on the *next* request.
 *
 * A `402` (insufficient balance, an exhausted free tier, a personal-team pass
 * that lapsed) is not like a `5xx`: it will not clear because the operator
 * waited ten seconds or cast the request again. The model is still there; the
 * account simply has no room for it right now. `classifyError` already sets a
 * five-minute cooldown, which moves the *next* request along, but nothing
 * remembered the verdict across requests: once that cooldown lapsed — five
 * minutes to the second — the member was back at the head of the combo, paid
 * another round trip, and was pushed out by fallback again. A combo whose first
 * member is out of credit therefore burns a slot on *every* cycle, forever.
 *
 * This is the memory. It does two things a cooldown cannot:
 *
 *  - it is about the member within a combo, not the connection in isolation, so
 *    a healthy account that is merely out of pass is demoted rather than taken
 *    out of rotation for everything; and
 *  - it *expires*, unlike a `410` retirement, so a pass that refills quietly
 *    comes back after the window without the operator doing anything.
 *
 * The demotion is a preference, exactly like cache affinity: it reorders the
 * combo's members and never removes one, so if every member is demoted the
 * chain still runs — just in the order that failed least recently.
 */
import type { ResolvedTarget } from "../types.js";

/** One row of memory, keyed by combo + the exact member that failed. */
interface ExhaustedEntry {
  at: number;
}

/** combo name + member identity → when it was marked out of pass. */
const exhausted = new Map<string, ExhaustedEntry>();

/** Bound, like the affinity table: an operator churns combos far less, but this runs per request. */
const MAX_ENTRIES = 1024;

/** The identity of a member *within* a combo: the same model behind several keys of one gateway is one member. */
function memberKey(combo: string, target: ResolvedTarget): string {
  return JSON.stringify([combo, target.provider, target.model, target.address ?? null]);
}

/**
 * Whether a `402` body is the account being *out of pass*, as distinct from a
 * transient billing hiccup on the gateway.
 *
 * The distinction matters because the two deserve opposite treatment: an
 * exhausted pass is worth demoting the member for a while (it will not fix
 * itself in ten seconds), whereas a generic `402` from a gateway is better left
 * to the ordinary short cooldown. The phrasings are the ones providers actually
 * use — "pass allowance", "credit", "balance", "quota", "spending limit", the
 * `personal-team-blocked` marker — kept as a list so the rule is readable and
 * easy to extend when a new provider writes it differently.
 */
export function isPassExhausted(message: string): boolean {
  const text = (message || "").toLowerCase();
  if (!text) return false;
  /**
   * A bare "quota" is deliberately absent. Google's ordinary *rate-limit*
   * message is "Resource has been exhausted (e.g. check quota)" — the word
   * "quota" is in every throttled response, so matching it treated a sub-second
   * per-model throttle (reason RATE_LIMIT_EXCEEDED, "Resets in 0s") as an
   * exhausted pass and parked the account for an hour, three accounts at once,
   * over a limit that clears in milliseconds. Only wording that names an
   * *allowance running out* counts; a real quota cap spells itself out.
   */
  return [
    "pass allowance",
    "allowance for this period",
    "allowance has been used",
    "spending limit",
    "spending-limit",
    "out of credit",
    "insufficient",
    "no credit",
    "quota exceeded",
    "quota_exhausted",
    "quota exceeded for",
    "exceeded your current quota",
    "balance",
    "payment required",
    "personal-team-blocked",
  ].some((phrase) => text.includes(phrase));
}

/**
 * Whether an upstream answer means "this member will keep failing for a while".
 *
 * Two statuses earn it: a `402` whose body says the pass is used up, and a `429`
 * whose wording says it is the *quota* (insufficient balance, exhausted plan,
 * billing) rather than a momentary rate limit. A plain "rate limit reached" is
 * deliberately excluded: those clear in seconds and a cooldown already covers
 * them. `isPassExhausted` carries the phrasings; a quota-style 429 reuses it.
 */
export function isMemberSaturated(status: number, message: string): boolean {
  if (status === 402) return isPassExhausted(message);
  if (status === 429) return isPassExhausted(message);
  return false;
}

/**
 * Remember that `target` — one member of `combo` — cannot serve until its
 * allowance refills (an exhausted pass, or a quota-shaped 429).
 *
 * `combo` is the combo's name; a direct (non-combo) request passes `null` and is
 * never remembered, because a direct request has no ladder to demote within.
 */
export function rememberExhausted(combo: string | null, target: ResolvedTarget): void {
  if (!combo) return;
  const key = memberKey(combo, target);
  exhausted.delete(key);
  exhausted.set(key, { at: Date.now() });

  if (exhausted.size <= MAX_ENTRIES) return;
  while (exhausted.size > MAX_ENTRIES) {
    const oldest = exhausted.keys().next();
    if (oldest.done) break;
    exhausted.delete(oldest.value);
  }
}

/**
 * Move every member of `combo` recently marked out of pass to the back of its
 * own group, preserving the order of the others.
 *
 * "Group" is the same identity `rememberExhausted` keys on, so the reorder is
 * per member: the tokenharbor key that ran out of pass goes behind thehive, but
 * thehive's own keys are untouched. The order of demoted members among
 * themselves is the order they were last tried, which is the order resolveCombo
 * produced — so the chain still makes progress.
 */
export function demoteExhausted(
  targets: ResolvedTarget[],
  combo: string | null,
  ttlMs: number
): ResolvedTarget[] {
  if (!combo || targets.length < 2 || ttlMs <= 0) return targets;

  const now = Date.now();
  const expired: string[] = [];
  for (const [key, entry] of exhausted) {
    if (now - entry.at >= ttlMs) expired.push(key);
  }
  for (const key of expired) exhausted.delete(key);
  if (exhausted.size === 0) return targets;

  const demoted: ResolvedTarget[] = [];
  const healthy: ResolvedTarget[] = [];
  for (const target of targets) {
    if (exhausted.has(memberKey(combo, target))) demoted.push(target);
    else healthy.push(target);
  }

  // Nothing to reorder if every member (or none) is demoted.
  if (demoted.length === 0 || healthy.length === 0) return targets;
  return [...healthy, ...demoted];
}

/** Drop a member's demotion — used when it answers successfully again. */
export function forgetExhausted(combo: string | null, target: ResolvedTarget): void {
  if (!combo) return;
  exhausted.delete(memberKey(combo, target));
}

/**
 * Drop every demotion for one combo.
 *
 * Called when the operator edits the combo. The memory is a guess at "this
 * member will fail again this window"; an edit — reordering, adding or removing
 * a member — is the operator saying the guess may be stale, and they expect the
 * combo to run in the order they just set. Keeping the guess would hide the new
 * order behind a demoted member the edit did not even touch.
 */
export function forgetComboExhausted(combo: string): void {
  const prefix = JSON.stringify([combo]).slice(0, -1); // `["name"` — memberKey starts with it
  for (const key of exhausted.keys()) {
    if (key.startsWith(prefix)) exhausted.delete(key);
  }
}

/** Drop every entry. Exported for tests, and for a settings reset. */
export function resetExhausted(): void {
  exhausted.clear();
}
