import type { Connection } from "../types.js";
import { REGISTRY, getRegistryEntry } from "./index.js";

/**
 * The prefix an endpoint's models are addressed under.
 *
 * Model ids travel as `prefix/model-id` — in a combo member, in a client's
 * `model` field, and in the `/v1/models` listing — and that prefix has always
 * been the registry alias. Which is fine for every provider the registry knows,
 * and wrong for the two entries that stand for *many* servers: every
 * openai-compatible endpoint shares the alias `custom`, so two gateways both
 * serving `deepseek-v4.1-flash` produced the same address twice and nothing
 * downstream could say which server was meant. The same applies to
 * `custom-ant`.
 *
 * An endpoint therefore gets a prefix of its own, stored on the connection and
 * chosen once. It cannot be derived from the endpoint's display name at request
 * time: a name is editable, an address is not, and a combo holds the address —
 * so a rename would quietly break every combo and client config that named it.
 */

/** Which providers need a prefix of their own, i.e. one entry per many servers. */
export function needsOwnPrefix(providerId: string): boolean {
  return providerId === "custom" || providerId === "custom-anthropic";
}

/**
 * Every prefix already spoken for, so a new one cannot collide with it.
 *
 * Includes the plain registry aliases, not just other endpoints' prefixes: an
 * endpoint named "MiniMax" must not be allowed to take `groq`, or
 * `groq/llama-3.3-70b` would become ambiguous between the real provider and
 * this endpoint.
 */
export function takenPrefixes(): Set<string> {
  const taken = new Set<string>(REGISTRY.map((entry) => entry.alias));
  for (const entry of REGISTRY) taken.add(entry.id);
  return taken;
}

/** Every prefix currently assigned to a connection. */
export function assignedPrefixes(connections: Connection[]): Set<string> {
  const used = takenPrefixes();
  for (const conn of connections) {
    if (conn.modelPrefix) used.add(conn.modelPrefix.toLowerCase());
  }
  return used;
}

/**
 * A prefix derived from a display name.
 *
 * Lowercased and reduced to the characters a model id may carry. Anything that
 * does not survive that reduction is dropped rather than transliterated: guessing
 * at a spelling for a non-Latin name produces an address the user did not choose
 * and cannot predict, and an empty result is caught by the caller, which falls
 * back to the provider name.
 */
export function slugifyPrefix(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 24);
}

/**
 * Suggest a prefix that is free, preferring one derived from `preferred`.
 *
 * The suggestion is only a starting point — the caller shows it in an editable
 * field — but it should be one that works and that the user recognises, so the
 * readable form is tried first and a number is appended only when it is taken.
 * The `-2`, `-3` … suffixes are the same rule the API applies to a duplicate, so
 * two clients asking at once cannot produce a collision the other rejects.
 */
export function suggestPrefix(
  preferred: string,
  providerId: string,
  used: Set<string>
): string {
  const base =
    slugifyPrefix(preferred) ||
    slugifyPrefix(getRegistryEntry(providerId)?.display.name ?? "") ||
    "endpoint";

  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  // Unreachable in practice; a caller that somehow gets here still needs a value
  // it can validate, and the API rejects a duplicate rather than trusting this.
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * Whether a prefix is usable as an address segment.
 *
 * Deliberately strict, because this string is concatenated into a model id that
 * is later split on the first `/`. A prefix containing `/` would make the split
 * ambiguous; one containing whitespace or uppercase would not survive a round
 * trip through a client's JSON body intact.
 */
export function validatePrefix(prefix: string): string | null {
  if (!prefix) return "Enter a prefix.";
  if (prefix.length > 32) return "Keep the prefix to 32 characters or fewer.";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(prefix)) {
    return "A prefix may only use lowercase letters, numbers and dashes, and must start with a letter or number.";
  }
  return null;
}

/**
 * The prefix a connection's models are addressed under.
 *
 * Falls back to the registry alias, which is what a connection created before
 * this column existed holds and what keeps its combos resolving unchanged.
 */
export function prefixFor(connection: Connection): string {
  if (connection.modelPrefix) return connection.modelPrefix;
  return getRegistryEntry(connection.provider)?.alias ?? connection.provider;
}