/**
 * Rules for a connection's own model list.
 *
 * A scan returns the provider's whole catalogue — OpenRouter alone answers with
 * several hundred ids — and almost none of it is what a given account is meant
 * to route to. So a model can be switched off rather than deleted, which means
 * three things have to agree about what "off" means: routing must not pick it,
 * the combo builder must not offer it, and a rescan must not quietly turn it
 * back on. All three live here so they cannot drift apart.
 */
import type { ModelInfo } from "../types.js";

/**
 * Only an explicit `false` disables a model.
 *
 * Every list written before per-model flags existed has no flag at all, and a
 * scan still returns plain `{id, name}` pairs. Treating a missing flag as
 * disabled would silently take every existing connection out of service.
 */
export function isModelEnabled(model: ModelInfo): boolean {
  return model.enabled !== false;
}

/** The models a connection will actually serve. */
export function enabledModels(models: ModelInfo[]): ModelInfo[] {
  return models.filter(isModelEnabled);
}

/** Whether this connection can serve `modelId` — a disabled model cannot. */
export function servesModel(models: ModelInfo[], modelId: string): boolean {
  return models.some((m) => m.id === modelId && isModelEnabled(m));
}

/**
 * Fold a freshly scanned catalogue onto the one already stored.
 *
 * Without this, "Scan from provider" is a destructive action: someone prunes 300
 * ids down to the four they use, scans again for a new release, and gets all 300
 * back with their test results gone. Names come from the scan (the provider
 * renames things), flags come from what was there before, and models the
 * provider no longer lists are dropped — they cannot be served either way.
 */
export function mergeScannedModels(scanned: ModelInfo[], existing: ModelInfo[]): ModelInfo[] {
  const previous = new Map(existing.map((m) => [m.id, m]));

  return scanned.map((model) => {
    const before = previous.get(model.id);
    if (!before) return model;

    const merged: ModelInfo = { ...model };
    if (before.enabled !== undefined) merged.enabled = before.enabled;
    if (before.lastTest) merged.lastTest = before.lastTest;
    return merged;
  });
}
