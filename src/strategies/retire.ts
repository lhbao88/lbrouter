/**
 * Retire a model the upstream has told us is gone.
 *
 * A provider that answers `410 Gone` (or `404` with unmistakable end-of-life
 * wording) is saying the model will never be served again — not that this one
 * request was unlucky. `classifyError` already moves the *request* past such a
 * model, but nothing remembered it: the next request picked the corpse again,
 * paid a round trip, and fell back exactly as the last one did. With ~50 models
 * behind one key, or a scan that brought in a retired id, that is a dead slot
 * burning on every request forever.
 *
 * This is the memory. When a request dies on a model with that verdict, the
 * model is switched off in the connection's own list (`enabled: false`) and the
 * verdict is recorded in its `lastTest`, so the dashboard shows why it is off
 * and one click turns it back on. A rescan lifts it: `mergeScannedModels` keeps
 * the flag only when the provider still lists the model, so a model the
 * provider has genuinely restored comes back on its own.
 *
 * Only definitive evidence acts, and only one model at a time. A load balancer
 * answering a bare `404 "Not found"` for thirty seconds must never delete a
 * healthy model from rotation, which is the whole reason this is narrower than
 * the fallback rule.
 */
import type { Connection, ModelInfo, ModelTestResult } from "../types.js";
import { updateConnection, getConnectionById } from "../store/repos.js";
import { isPassExhausted } from "./comboMemory.js";

/** The exact phrasings a provider uses when a model is retired, not merely missing. */
const END_OF_LIFE = [
  "end of life",
  "end-of-life",
  "has been retired",
  "has been decommissioned",
  "has been sunset",
];

const MODEL_GONE = [
  "no longer available",
  "no longer offered",
  "no longer supported",
  "has been removed",
  "was removed",
  "has been discontinued",
  "has been deprecated",
  "is deprecated",
  /**
   * Google's protobuf "entity not found" wording, which Gemini Code Assist
   * returns for a model id the account's project does not have — the codename
   * ids a catalogue lists (gemini-4-*, gemini-3.8-*) but the generate endpoint
   * then 404s, every single time. It is the id, not a routing miss: a bare
   * "Not Found" or a load balancer's "Provider returned error" is deliberately
   * *not* matched, so this only acts on the one phrase Google itself uses for a
   * resource that does not exist.
   */
  "requested entity was not found",
];

/**
 * Whether an upstream answer is definitive evidence the model is gone.
 *
 * `status` is the HTTP status the executor saw. `message` is the parsed error
 * text. A `410` is definitive on its own; a `404` counts only when its body
 * carries end-of-life wording, because a bare `404` is also how a gateway
 * reports a transient routing miss.
 */
export function isModelRetired(status: number, message: string): boolean {
  const text = (message || "").toLowerCase();
  if (status === 410) return true;
  if (status !== 404) return false;
  return [...END_OF_LIFE, ...MODEL_GONE].some((phrase) => text.includes(phrase));
}

/**
 * Mark `modelId` off in the connection's list, recording why.
 *
 * Returns the new model list when it changed and `null` when there is nothing to
 * do — the model is not in the list, is already off, or the connection vanished
 * between the failed request and this call. The caller writes `null` straight
 * back to the store, so a refusal here costs one read.
 */
export function retireModel(
  connection: Connection,
  modelId: string,
  status: number,
  message: string
): ModelInfo[] | null {
  const models = connection.models ?? [];
  const index = models.findIndex((m) => m.id === modelId);
  if (index === -1) return null;
  if (models[index].enabled === false) return null;

  const lastTest: ModelTestResult = {
    ok: false,
    at: new Date().toISOString(),
    status,
    error: `Retired upstream: ${message.slice(0, 200)}`,
  };

  const next = models.map((m, i) => (i === index ? { ...m, enabled: false, lastTest } : m));
  updateConnection(connection.id, { models: next });
  return next;
}

/**
 * The convenience the fallback loop actually calls: look the connection up
 * fresh (it may have been edited while the request was in flight), decide, and
 * write. Never throws — it runs on the failure path, where a store hiccup must
 * not swallow the real upstream error.
 */
export function retireReportedModel(
  connectionId: string,
  modelId: string,
  status: number,
  message: string
): boolean {
  if (!isModelRetired(status, message)) return false;
  try {
    const connection = getConnectionById(connectionId);
    if (!connection) return false;
    return retireModel(connection, modelId, status, message) !== null;
  } catch {
    return false;
  }
}

/**
 * The failure count after which a model that keeps failing on a connection is
 * switched off on its own. Two: one failure is a blip, two in a row on the same
 * id — with no success between — is the id not being servable to this account
 * right now (Gemini Code Assist's 429/503 for a codename the free tier does not
 * have, say). Matches the default of the connection-level `autoCooldownThreshold`.
 */
export const MODEL_FAILURE_LIMIT = 2;

/**
 * Count one more live-traffic failure on `modelId`, and switch the model off once
 * it has failed `limit` times in a row.
 *
 * This is the per-*model* counterpart of connection auto-cooldown. A scan lists
 * every id a provider publishes, but an account serves only some; the rest 429 or
 * 503 on every request forever. Without this, a model the account cannot use sat
 * enabled in the list, was picked first on each request, paid a round trip, and
 * fell through — every single turn — while looking like a broken connection.
 * Switching it off drops it from routing and the model picker (it stays listed,
 * off, with the reason), and it returns by itself the moment the account starts
 * serving it (a top-up, a plan change) — a scan/`mergeScannedModels` keeps the
 * off-flag only while the provider still lists the id, and a manual toggle or a
 * later success on it re-enables it. Never throws: it runs on the failure path.
 *
 * Only a per-model refusal (`isPerModelRefusal`) can accrue toward the
 * limit, and only while it follows the previous failure inside
 * `FAILURE_STREAK_WINDOW_MS`; a lone 5xx, timeout or network error never
 * disables a working model.
 *
 * Returns true when the model was switched off.
 */

/**
 * How long a run of failures stays "consecutive" without a success.
 *
 * The count lives on the connection row and nothing ages it out, so without a
 * horizon a working model would carry `failures: 1` forever: the next lone blip
 * a week later — a 429 or a 503 on the upstream's side — would be the "second in
 * a row" and switch a perfectly good model off. That is the reported bug: models
 * were being disabled for transient connection/rate-limit errors that had
 * nothing to do with each other. A run only means something while the failures
 * are close together; after `FAILURE_STREAK_WINDOW_MS` the count starts over.
 */
export const FAILURE_STREAK_WINDOW_MS = 30 * 60 * 1000;

/**
 * Whether a failure is evidence about *this model on this account*.
 *
 * Only such failures may accrue toward the auto-disable:
 *
 *  - **402 / 429 with an exhausted-allowance wording** — the account is out of
 *    pass, quota or balance for this model (`isPassExhausted`: "insufficient
 *    balance", "exceeded your current quota", "Pass allowance used up", …). The
 *    account genuinely cannot serve the id until it tops up or the period rolls
 *    over, which is what the switch was built for.
 *  - **429 with no allowance wording** — a plain rate limit such as
 *    `"Too many requests"` or `"Resource has been exhausted"` — is withheld. It
 *    is a momentary throttle of a healthy model; `classifyError` already cools
 *    the key down for it. Counting it disabled good models that merely got busy.
 *  - **5xx, 408, 0, 401/403** — the connection or the upstream as a whole is
 *    unwell at that moment. Disabling one model id would take it out for
 *    everyone until someone noticed and turned it back on.
 */
export function isPerModelRefusal(status: number, message: string): boolean {
  if (status === 402) return true;
  if (status === 429) return isPassExhausted(message) || isPerModelQuotaWording(message);
  return false;
}

/**
 * Wording that names the *model/account* being unable to serve the request, as
 * opposed to a bare rate limit.
 *
 * `isPassExhausted` covers allowance/balance phrasing; these cover the other
 * ways providers say "this id is not yours to use": entitlement gates, an id
 * this plan does not carry, per-model capacity refusals. They are kept narrow
 * so `"Too many requests"` and `"rate limit reached"` never match.
 */
const PER_MODEL_WORDING = [
  "not entitled",
  "not allowed to access",
  "does not have access to",
  "not available on your",
  "not available in your plan",
  "not included in your",
  "not available for this account",
  "no capacity available for",
  "no capacity for this model",
  "model is not available",
  "model not available",
  "region not supported",
  "country, region, or territory not supported",
];

function isPerModelQuotaWording(message: string): boolean {
  const text = (message || "").toLowerCase();
  if (!text) return false;
  return PER_MODEL_WORDING.some((phrase) => text.includes(phrase));
}

export function noteModelFailure(
  connectionId: string,
  modelId: string,
  status: number,
  message: string,
  limit: number = MODEL_FAILURE_LIMIT
): boolean {
  if (limit <= 0) return false;
  if (!isPerModelRefusal(status, message)) return false;
  try {
    const connection = getConnectionById(connectionId);
    if (!connection) return false;
    const models = connection.models ?? [];
    const index = models.findIndex((m) => m.id === modelId);
    if (index === -1) return false;

    const current = models[index];
    // Already off (disabled by hand, or retired by `retireModel` on a 410 just
    // above) — leave its verdict alone, so a retire reason is not overwritten by
    // an ordinary failure count.
    if (current.enabled === false) return false;

    // A streak older than the window is a different incident: start again at 1.
    const previous = current.lastTest?.failures ?? 0;
    const lastAt = current.lastTest?.at ? new Date(current.lastTest.at).getTime() : 0;
    const expired = previous > 0 && lastAt > 0 && Date.now() - lastAt > FAILURE_STREAK_WINDOW_MS;
    const failures = (expired ? 0 : previous) + 1;
    // Narrowing above proved it is not `false`, so reaching `limit` is the only
    // way to disable it here.
    const shouldDisable = failures >= limit;

    const next = models.map((m, i) => {
      if (i !== index) return m;
      const lastTest: ModelTestResult = {
        ...(m.lastTest ?? { ok: false, at: new Date().toISOString() }),
        ok: false,
        at: new Date().toISOString(),
        failures,
        status,
        error: message.slice(0, 200),
      };
      return { ...m, lastTest, ...(shouldDisable ? { enabled: false } : {}) };
    });
    updateConnection(connectionId, { models: next });
    return shouldDisable;
  } catch {
    return false;
  }
}

/**
 * A model answered — clear its failure streak so a past run of errors does not
 * disable it on the next single failure.
 */
export function noteModelSuccess(connectionId: string, modelId: string): void {
  try {
    const connection = getConnectionById(connectionId);
    if (!connection) return;
    const models = connection.models ?? [];
    const index = models.findIndex((m) => m.id === modelId);
    if (index === -1) return;
    const m = models[index];
    if (!m.lastTest?.failures) return;
    const next = models.map((x, i) =>
      i === index ? { ...x, lastTest: { ...x.lastTest!, failures: 0 } } : x
    );
    updateConnection(connectionId, { models: next });
  } catch {
    /* best effort on the success path */
  }
}
