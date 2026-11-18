/**
 * Estimate the *new* tokens a request adds, not its whole prompt.
 *
 * A TPM ceiling that charges the full prompt every turn is wrong for the traffic
 * it exists to govern. A coding agent re-sends its entire conversation on every
 * request — the report that prompted this showed ~163k input tokens per call —
 * but the upstream serves almost all of that from its prompt cache and bills it
 * at the cached rate. Charging 163k against the ceiling on every tool call made
 * a 500k token/min limit admit about three requests a minute, refusing a user
 * the upstream was barely working for.
 *
 * What actually costs something is the part the upstream has not seen before:
 * the messages appended since the last request from this key, a system prompt or
 * tool list that changed, and the output. That is what this measures — the
 * common prefix with the key's previous request is treated as cached, and only
 * the remainder is charged.
 *
 * This mirrors how the cache works without needing to know the provider's cache
 * behaviour: an unchanged prefix is exactly what a cache hit serves. A new
 * conversation, or a changed history, shares no prefix and so is charged in
 * full — the conservative direction.
 *
 * State is per API key and in memory, bounded two ways (keys and messages per
 * key) so a spray of keys cannot grow it without limit. It is reset by a
 * restart, which only means the first request after a restart is charged in
 * full.
 */

/** Bounded so many keys cannot grow the map without limit. */
const MAX_KEYS = 500;
/** Bounded per key; conversations longer than this lose prefix precision, not correctness. */
const MAX_MESSAGES = 1000;

/** One request's shape, kept only to diff against the next one. */
interface Entry {
  /** One stable 32-bit hash per block (system, tools, each message). */
  hashes: number[];
  /** Estimated token cost of each block, so a suffix sum needs no re-parse. */
  tokens: number[];
  touched: number;
}

const store = new Map<string, Entry>();

/** FNV-1a, 32-bit. Cheap and well-distributed; a collision only under-charges one block. */
function hashBlock(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Split a request body into ordered blocks whose unchanged prefix a cache would
 * serve: the system prompt, the tool definitions, then each message.
 *
 * Order matters — it is the order a provider caches in, so the common prefix of
 * this list is exactly the reusable part. Blocks carry a kind tag so a message
 * can never collide with a system prompt of the same text.
 */
function blocksOf(body: any): string[] {
  const blocks: string[] = [];
  const sys = body?.system ?? body?.instructions;
  if (typeof sys === "string") blocks.push(`s\0${sys}`);
  else if (Array.isArray(sys)) {
    for (const p of sys) if (typeof p?.text === "string") blocks.push(`s\0${p.text}`);
  } else if (Array.isArray(body?.input)) {
    // Responses-style input carries its system turn as an item, not a field; it
    // is folded into the message list below like any other item.
  }
  if (Array.isArray(body?.tools)) {
    try {
      blocks.push(`t\0${JSON.stringify(body.tools)}`);
    } catch {
      /* an unserialisable tool list contributes nothing to the estimate */
    }
  }

  const items = Array.isArray(body?.messages)
    ? body.messages
    : Array.isArray(body?.input)
      ? body.input
      : [];
  /**
   * A run of tool results is one block, not one block per call.
   *
   * A parallel tool turn appends one result message per call, back to back.
   * As separate blocks every turn's re-send shared only up to the first
   * result, so the estimate charged the whole batch as new on every turn even
   * though the upstream serves it from cache. A non-tool message inside the
   * run ends the group, so the count never falls below the per-message one.
   */
  let toolRun = "";
  const flushTools = () => {
    // Never collides with the tool *declaration* block, tagged "t".
    if (toolRun) blocks.push(`r\0${toolRun}`);
    toolRun = "";
  };
  for (const m of items) {
    const role = typeof m?.role === "string" ? m.role : "";
    if (role === "tool" || role === "function") {
      let text = "";
      if (typeof m?.content === "string") text = m.content;
      else if (Array.isArray(m?.content)) {
        for (const p of m.content) if (typeof p?.text === "string") text += p.text;
      }
      toolRun += `\0${text}`;
      continue;
    }
    flushTools();
    let text = "";
    if (typeof m === "string") text = m;
    else if (typeof m?.content === "string") text = m.content;
    else if (Array.isArray(m?.content)) {
      for (const p of m.content) {
        if (typeof p?.text === "string") text += p.text;
        else if (typeof p?.content === "string") text += p.content;
      }
    }
    blocks.push(`m\0${role}\0${text}`);
  }
  flushTools();
  return blocks;
}

/** Roughly 4 characters per token for Latin text; fewer for CJK, so this under-counts. */
function tokensOf(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Output allowance for the request.
 *
 * The reply has not been generated yet, so this is a guess from `max_tokens`
 * when the caller set one, capped so a max_tokens of 64k does not swamp the
 * input estimate, and defaulting to a modest turn otherwise.
 */
function outputAllowance(body: any): number {
  const declared = Number(body?.max_tokens ?? body?.max_completion_tokens);
  if (Number.isFinite(declared) && declared > 0) return Math.min(declared, 4000);
  return 1000;
}

/**
 * Drop the least-recently-touched keys once the map is over its cap.
 *
 * Map insertion order is this table's eviction queue: an entry is deleted and
 * re-inserted on every touch, so the first keys iterated are the oldest.
 * Sorting the whole map on the request path (what this used to do once it grew
 * past the cap) was O(n log n) per call for no better answer.
 */
function evict(): void {
  while (store.size > MAX_KEYS) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

/**
 * Estimated tokens this request contributes: the blocks past the common prefix
 * with the key's previous request, plus an output allowance.
 *
 * `apiKeyId` null (an operator key, or a caller with no key) has no stored
 * history, so the whole prompt is charged — which is correct for a first
 * request and means an unauthenticated path cannot dodge the ceiling by never
 * repeating itself.
 */
export function estimateNewTokens(apiKeyId: string | null, body: any, now = Date.now()): number {
  let blocks: string[];
  try {
    blocks = blocksOf(body);
  } catch {
    return 0;
  }

  const hashes = blocks.map(hashBlock);
  const tokens = blocks.map(tokensOf);

  const prev = apiKeyId ? store.get(apiKeyId) : undefined;
  let shared = 0;
  if (prev) {
    const limit = Math.min(prev.hashes.length, hashes.length);
    while (shared < limit && prev.hashes[shared] === hashes[shared]) shared++;
  }

  let delta = 0;
  for (let i = shared; i < tokens.length; i++) delta += tokens[i];

  if (apiKeyId) {
    const keep = Math.min(blocks.length, MAX_MESSAGES);
    const from = blocks.length - keep;
    // Delete first so the re-insertion lands at the end of the Map's order —
    // that order is `evict`'s queue.
    store.delete(apiKeyId);
    store.set(apiKeyId, { hashes: hashes.slice(from), tokens: tokens.slice(from), touched: now });
    evict();
  }

  return delta + outputAllowance(body);
}

/** Forget every stored prefix (tests only). */
export function resetPromptDeltaCache(): void {
  store.clear();
}

/**
 * The request's whole input size in tokens — not the "new" part, but everything
 * the upstream would have to load into its context window.
 *
 * `estimateNewTokens` deliberately measures only the prefix delta, because that
 * is what a TPM ceiling should charge. Context-aware routing is the opposite
 * question: "will this model's window hold the whole prompt?", so it sums every
 * block rather than the part past the cached prefix.
 */
export function estimateInputTokens(body: any): number {
  let blocks: string[];
  try {
    blocks = blocksOf(body);
  } catch {
    return 0;
  }
  let total = 0;
  for (const block of blocks) total += tokensOf(block);
  return total;
}