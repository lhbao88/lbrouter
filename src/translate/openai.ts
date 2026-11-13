import type { CanonicalRequest, CanonicalMessage, TokenUsage } from "../types.js";

/**
 * Fields `fromOpenAI` understands and re-emits itself.
 *
 * Everything not listed here is carried in `_passthrough` and restored verbatim
 * when the outbound format is also OpenAI. Without that, a parameter this
 * translator has never heard of — `response_format`, `stop`, `seed`,
 * `max_completion_tokens`, `reasoning_effort`, … — is dropped on the floor on
 * the way to an endpoint that would have honoured it, and the client is simply
 * told nothing. A request for JSON comes back as prose.
 */
const KNOWN_FIELDS = new Set([
  "model",
  "messages",
  "stream",
  "max_tokens",
  "temperature",
  "top_p",
  "tools",
  "tool_choice",
]);

/**
 * OpenAI format → Canonical
 */
export function fromOpenAI(body: any): CanonicalRequest {
  const passthrough: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body ?? {})) {
    if (!KNOWN_FIELDS.has(key)) passthrough[key] = value;
  }

  const canonical: CanonicalRequest = {
    model: body.model,
    messages: [],
    stream: body.stream || false,
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
    _passthrough: passthrough,
  };

  const incoming: any[] = Array.isArray(body.messages) ? body.messages : [];

  /**
   * Only the *leading* system messages become the system prompt.
   *
   * Hoisting every system message to the front rewrites the conversation: an
   * instruction the caller placed after turn three ("from now on, be terse")
   * would be presented as though it had been said before turn one. Later system
   * messages keep their position and are adapted per target format instead.
   */
  let lead = 0;
  while (lead < incoming.length && incoming[lead]?.role === "system") lead++;

  /**
   * A body-level `system` string and leading `system` messages are the same
   * thing to every OpenAI-compatible server — the field is dropped there and
   * only the messages are read — so a caller may set either. Both are folded
   * into one prompt: keep only `messages` and the field would be silently
   * dropped, and the whole system prompt would vanish from the request.
   */
  const leadingSystem = incoming.slice(0, lead);
  const markedSystem = leadingSystem.some((m: any) => Array.isArray(m?.content) && m.content.some((b: any) => b?.cache_control));
  const systemParts: string[] = [];
  if (typeof body.system === "string" && body.system) systemParts.push(body.system);
  for (const m of leadingSystem) {
    const text = contentToText(m.content);
    if (text) systemParts.push(text);
  }
  if (systemParts.length > 0) canonical.system = systemParts.join("\n\n");
  /**
   * A leading system message that carries a breakpoint keeps its original
   * blocks, so the Claude output re-emits the same segmentation and the mark
   * survives. The flattened string above is for every other dialect; a body
   * with no mark keeps only the string, as before.
   */
  if (markedSystem) {
    canonical.systemBlocks = [
      ...(typeof body.system === "string" && body.system ? [{ text: body.system }] : []),
      ...leadingSystem.flatMap((m: any) =>
        Array.isArray(m.content)
          ? m.content.filter((b: any) => typeof b?.text === "string" && b.text)
              .map((b: any) => ({ text: b.text, ...(b.cache_control ? { cacheControl: b.cache_control } : {}) }))
          : []
      ),
    ];
  }

  canonical.messages = incoming.slice(lead).map((m: any) => {
    const msg: CanonicalMessage = {
      role: m.role,
      content: m.content,
      name: m.name,
    };

    /**
     * A turn's reasoning item, handed back unchanged.
     *
     * `/responses` translates its public body to chat completions at the edge
     * and back again on the way out, so a reason item folded onto the
     * assistant turn by `fromResponsesRequest` passes through here. Dropping
     * it would lose the state the backend continues from *and* change the
     * input on every turn, which is what kept the prompt cache from matching.
     * No OpenAI-dialect client ever sets this field, so the copy is inert for
     * every other route.
     */
    if (m.reasoning_item !== undefined) msg.reasoningItem = m.reasoning_item;

    // Tool calls
    if (m.tool_calls) {
      msg.toolCalls = m.tool_calls;
    }

    // Tool calls
    if (m.tool_calls) {
      msg.toolCalls = m.tool_calls;
    }

    // Tool result (function message)
    if (m.role === "tool" && m.tool_call_id) {
      msg.toolCallId = m.tool_call_id;
    }

    return msg;
  });

  // Tools
  if (body.tools) {
    canonical.tools = body.tools;
  }

  if (body.tool_choice) {
    canonical.tool_choice = body.tool_choice;
  }

  return canonical;
}

/**
 * Flatten OpenAI's string-or-parts content into plain text.
 *
 * A system message may legitimately arrive as `[{type:"text",text:"…"}]`, and
 * joining that with String() yields "[object Object]" as the system prompt.
 */
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  return content
    .map((part: any) => (typeof part === "string" ? part : part?.text ?? ""))
    .filter(Boolean)
    .join("");
}

/**
 * Canonical → OpenAI format
 *
 * `defaultReasoningEffort` is the same provider-level fallback as in
 * `toResponses`: chat completions spell it `reasoning_effort` and, on a
 * reasoning model, leaving it unset lets the endpoint pick its own — which on
 * some hosts is the maximum. Only sent for a request that did not already
 * carry one, so a caller's own choice is never overridden.
 */
export function toOpenAI(
  canonical: CanonicalRequest,
  defaultReasoningEffort?: string,
  /**
   * Emit `reasoning_item` on the assistant messages that carry one.
   *
   * Off by default, and that default is the safety rule, not an optimisation:
   * an OpenAI-compatible upstream that validates its body answers an unknown
   * field with a 400, so a value that only a Responses round trip understands
   * must never travel to one. The `/responses` route, whose own input came in
   * that shape, turns it on for the one leg where the value will be read back.
   */
  options: { carryReasoning?: boolean } = {}
): any {
  const messages: any[] = [];

  // Add system message first
  if (canonical.system) {
    messages.push({
      role: "system",
      content: canonical.system,
    });
  }

  // Convert messages
  for (const msg of canonical.messages) {
    const openaiMsg: any = {
      role: msg.role,
      content: msg.content,
    };

    if (msg.name) openaiMsg.name = msg.name;
    if (msg.toolCalls) openaiMsg.tool_calls = msg.toolCalls;
    // Out-of-band on An OpenAI message: it is not a chat-completions field, and
    // only the Responses output reads it back.
    if (options.carryReasoning && msg.reasoningItem !== undefined) {
      openaiMsg.reasoning_item = msg.reasoningItem;
    }

    // Tool result
    if (msg.toolCallId) {
      openaiMsg.role = "tool";
      openaiMsg.tool_call_id = msg.toolCallId;
    }

    messages.push(openaiMsg);
  }

  const result: any = {
    // Restored first so an explicitly translated field always wins — a stray
    // `messages` or `model` in the passthrough bag must never take effect.
    ...((canonical._passthrough as Record<string, unknown>) ?? {}),
    model: canonical.model,
    messages,
    stream: canonical.stream,
  };

  if (canonical.max_tokens) result.max_tokens = canonical.max_tokens;
  if (canonical.temperature !== undefined) result.temperature = canonical.temperature;
  if (canonical.top_p !== undefined) result.top_p = canonical.top_p;
  if (canonical.tools) result.tools = canonical.tools;
  if (canonical.tool_choice) result.tool_choice = canonical.tool_choice;

  // Read back off the merged result rather than off `canonical`, because the
  // passthrough bag is restored above and is what a caller's own
  // `reasoning_effort` arrives in.
  if (result.reasoning_effort === undefined && defaultReasoningEffort) {
    result.reasoning_effort = defaultReasoningEffort;
  }

  return result;
}

/**
 * Read token counts off an OpenAI-shaped `usage` object.
 *
 * Both spellings are accepted because both are sent. The OpenAI dialect calls
 * them `prompt_tokens`/`completion_tokens`, the Anthropic one
 * `input_tokens`/`output_tokens`, and an OpenAI-compatible relay is frequently a
 * thin wrapper over a non-OpenAI backend that forwards whichever its own
 * provider produced. Reading only the OpenAI pair made those endpoints log zero
 * tokens on every request — the usage was in the reply, and nothing looked at
 * it.
 *
 * `??` rather than `||` would not matter here (a count of 0 reads the same
 * either way), but the alternatives must not mask a real 0 by falling through
 * to the other spelling, so each pair is resolved on `undefined` alone.
 */
export function readUsage(usage: any): TokenUsage {
  if (!usage || typeof usage !== "object")
    return { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  const prompt = usage.prompt_tokens ?? usage.input_tokens;
  const completion = usage.completion_tokens ?? usage.output_tokens;

  /**
   * Prompt-cache hits. OpenAI nests the read count under
   * `prompt_tokens_details.cached_tokens`; an Anthropic-shaped relay forwarding
   * an OpenAI-labelled stream sends the flat `cache_read_input_tokens` instead,
   * and only Anthropic reports a separate cache *write* on a miss.
   *
   * The Responses surface has **two** spellings, and they are not
   * interchangeable across backends:
   *
   *  - `input_tokens_details.cached_tokens` is OpenAI's documented one.
   *  - `cached_input_tokens` is what the ChatGPT Codex backend actually sends,
   *    and what the Codex client reads back — its own session log records
   *    `{"input_tokens":24191,"cached_input_tokens":13184,...}` for a turn. A
   *    reader that only knows the documented field sees a perfectly cached
   *    conversation as having no cache at all, which is exactly how Codex
   *    traffic looked until this was found.
   *
   * All are read here because the stream transformers funnel through this one
   * function; missing any of them loses the count on the streamed path while
   * the non-streamed path, which has its own parser, reports it.
   */
  const cacheRead =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.input_tokens_details?.cached_tokens ??
    usage.cached_input_tokens ??
    usage.cache_read_input_tokens ??
    usage.cached_tokens ??
    // DeepSeek's own spelling. It reports the cached prefix of the prompt as
    // `prompt_cache_hit_tokens`, and the rest as `prompt_cache_miss_tokens` —
    // flat, top-level fields, not a `*_details` object. Without this a DeepSeek
    // reply parsed as fully-fresh input: every cached token was billed at the
    // full input rate and the cache read/write columns stayed 0, which is the
    // opposite of what its usage block says.
    usage.prompt_cache_hit_tokens;

  /**
   * Cache writes.
   *
   * Anthropic's `cache_creation_input_tokens` is the explicit write-on-miss
   * count. DeepSeek has no separate write event — its cache is implicit, so
   * the `prompt_cache_miss_tokens` it reports *are* the tokens written into the
   * cache on this request (they are new to the prefix, and are what a later
   * turn will read from it). Mapping them to the write column is what keeps
   * DeepSeek's cache accounting visible at all: an implicit cache has no
   * "creation" field, and treating a miss as "no write" left the write column
   * permanently 0 for every DeepSeek request.
   *
   * A miss is reported on the miss count, not on `cache_creation_input_tokens`,
   * so only one of these applies to any one upstream.
   *
   * Coralbricks also sends `prompt_tokens_details.cache_write_tokens`, and it is
   * deliberately **not** mapped to this column: its own docs define that figure
   * as `prompt_tokens - cached_tokens`, i.e. the request's novel (fresh) input,
   * which `promptTokens` already holds. Counted here as well it would be billed
   * twice and reported as a write that never happened — Coralbricks charges no
   * write under its Standard plan. `billable_cache_write_tokens` is the billed
   * subset and is 0 under Standard for the same reason.
   */
  const cacheWrite =
    usage.cache_creation_input_tokens ??
    usage.prompt_cache_miss_tokens;

  /**
   * `promptTokens` means *fresh* input, in every dialect.
   *
   * The two families disagree about whether the cache halves are already in
   * the prompt count: OpenAI's `prompt_tokens` **includes** the cached prefix
   * (the detail field is a breakdown of it), while an Anthropic-shaped
   * `input_tokens` **excludes** both halves. Passing whichever number arrived
   * straight into `promptTokens` made the field mean two different things
   * depending on which upstream answered — and made billing charge a cached
   * token at the full input rate on OpenAI-shaped replies, which is the one
   * thing a prompt cache exists to avoid.
   *
   * A count that arrived as a breakdown is subtracted; a flat
   * `cache_read_input_tokens` is taken at its word that the prompt already
   * excludes it. Clamped at 0 because an upstream that reports the halves
   * larger than the total is telling us something contradictory, and a
   * negative prompt count must never reach a usage row.
   *
   * `prompt_cache_hit_tokens` (DeepSeek) is another breakdown spelling: its
   * `prompt_tokens` is hit + miss, so the hit is part of the total and has to
   * come out here too, or the fresh count would double-bill the cached share.
   */
  const promptTotal = typeof prompt === "number" ? prompt : 0;
  const read = typeof cacheRead === "number" ? cacheRead : 0;
  const written = typeof cacheWrite === "number" ? cacheWrite : 0;
  const breakDown =
    usage.prompt_tokens_details?.cached_tokens !== undefined ||
    usage.input_tokens_details?.cached_tokens !== undefined ||
    usage.cached_input_tokens !== undefined ||
    usage.cached_tokens !== undefined ||
    usage.prompt_cache_hit_tokens !== undefined;

  return {
    promptTokens: Math.max(0, promptTotal - (breakDown ? Math.max(0, read) : 0)),
    completionTokens: typeof completion === "number" ? completion : 0,
    cacheReadTokens: read,
    cacheWriteTokens: written,
  };
}

/**
 * Parse OpenAI response → canonical usage
 */
export function parseOpenAIUsage(response: any): TokenUsage {
  return readUsage(response?.usage);
}
