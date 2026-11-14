/**
 * The reward-network adapter interface.
 *
 * Every survey/offer network does the same two things — it takes a signed link
 * that opens its wall for one of our users, and it calls back, signed, when that
 * user finishes a task — but each invents its own parameter names and its own
 * hash. This interface is the seam: an adapter translates one network's dialect
 * into the shared `NormalizedCallback`, and `../api/rewards.ts` does the wallet
 * work in one place. Adding a network (CPX, BitLabs, ...) is one file here plus
 * its credentials in settings, and nothing in the credit path changes.
 *
 * Credentials are read live from settings inside each adapter, so an install
 * that has not configured a network behaves exactly as if it did not exist.
 */
import type { Settings } from "../settings.js";

/** What an adapter needs to build a signed wall URL for one user. */
export interface EntryContext {
  /** Our user id; the network echoes it back so the callback finds the account. */
  userId: string;
  /** Our session id for this opening; the network echoes it as `transaction_id`. */
  transactionId: string;
  /** Units per US dollar, for networks the wall quotes in our own unit. */
  exchangeRate: number;
  /** The unit's singular name, e.g. "token". */
  currencyName: string;
  /** The user's email, when the network wants it to match duplicate users. */
  email?: string;
  /** The user's display name, for networks that show it on the wall. */
  displayName?: string;
  /**
   * The user's real IP, when the network accepts one.
   *
   * CPX uses it to target and de-duplicate: given the request's own address it
   * matches surveys to where the user actually is, rather than to wherever this
   * server sits. On a self-hosted install the two differ (a German user hitting
   * a Vietnamese server), and the wrong one shrinks the pool and raises
   * screenouts. Null when the address could not be derived.
   */
  clientIp?: string | null;
}

/**
 * A verified callback, reduced to what the credit path needs.
 *
 * A network fills in the fields it has: one reports US dollars, another may
 * report our units directly; one sends `status=2` for a reversal, another a
 * `reversal=true` flag. `rawUnits` wins when present (the network already did
 * the conversion), else `currencyUsd` is multiplied by the operator's rate.
 */
export interface NormalizedCallback {
  /** The network's own transaction id — the idempotency key. Empty = unusable. */
  txId: string;
  /** Our session id echoed back, when the network carries it. */
  sessionId: string | null;
  /**
   * Our user id echoed back as the network's user reference. Every network here
   * is handed *our* id as its `ext_user_id`/`user_id`, so this is a real account
   * id — a fallback for attributing a reward when the session id did not survive
   * (e.g. a postback template that echoes the wrong placeholder), which would
   * otherwise drop the reward silently. Never trusted for identity on its own:
   * the signature has already been verified, and the id is checked against a
   * real account before it is used.
   */
  networkUserId: string | null;
  /** This callback reverses an earlier grant rather than making one. */
  reversal: boolean;
  /** The user was screened out / the task was not completed in full. */
  screened: boolean;
  /** A test/dev callback that must be acknowledged and ignored. */
  test: boolean;
  /** Money earned, in USD, when the network reports it. */
  currencyUsd: number;
  /** Reward already in our units, when the network reports our unit directly. */
  rawUnits: number | null;
  /** Free-text note stored on the row (e.g. the network's status label). */
  detail: string;
  /**
   * An operator-facing warning about the callback, logged when the reward turns
   * out to be unpayable through a configuration mistake rather than a normal
   * screenout. The CPX "Currency Factor = 0" case is why this exists: the wall
   * shows every survey as paid but the callback always arrives with a zero
   * amount, which is silent and costs a real payout. Null when nothing is wrong.
   */
  warning?: string | null;
  /**
   * The amount cannot be trusted and must not be paid — record the completion for
   * the operator, credit nothing. Set when the reported figure is not merely zero
   * (which pays nothing anyway) but wrong in a way that would over-credit, such as
   * CPX reporting a reward in a non-USD profile currency that the exchange rate
   * would then multiply many times over. A misconfigured payout is worse than no
   * payout, and the row's `warning` says what to fix.
   */
  unpayable?: boolean;
}

/** One survey/offer network. */
export interface RewardNetwork {
  /** Stable id used in URLs, settings keys and the rewards rows. */
  id: string;
  /** Human label, e.g. "CPX Research". */
  label: string;
  /** One line for the operator's settings and the user's task list. */
  blurb: string;
  /**
   * Whether this network can be used right now — credentials present. Read live
   * from settings on each call, never cached, so a save takes effect at once.
   */
  isConfigured(settings: Settings): boolean;
  /**
   * The signed URL that opens this network's wall for `ctx`, or null when the
   * network is unconfigured. Called only after `isConfigured`.
   */
  entryUrl(ctx: EntryContext, settings: Settings): string | null;
  /**
   * Whether a callback's signature is authentic. Fails closed: an unverifiable
   * callback credits nothing. `fullUrlNoHash`/`queryNoHash` are the callback URL
   * (and its query) with the signature parameter removed, in the order received
   * — what the network signed.
   */
  verify(query: Record<string, string>, fullUrlNoHash: string, queryNoHash: string, settings: Settings, headers?: Headers): boolean;
  /**
   * The addresses this network posts back from, when it publishes them.
   *
   * A second lock on the same door as `verify`: the signature proves the caller
   * holds the secret, the address proves the call came from the network. CPX asks
   * for both explicitly in its dashboard ("make sure your server only accepts
   * postbacks from our IP addresses"). Absent means the network publishes none —
   * the signature then stands alone, as it always did.
   */
  callbackIps?: string[];
  /**
   * Reduce a verified callback to the shared shape. Kept separate from
   * `verify` so the signature check is always the gate and a parse bug can only
   * mis-read a callback that already proved it holds the secret. `settings` is
   * passed because a network's own unit may depend on the operator's choice (CPX
   * reports either its configured currency or USD — see `cpxLocalUnit`).
   */
  parse(query: Record<string, string>, settings: Settings): NormalizedCallback;
}
