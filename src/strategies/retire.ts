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
