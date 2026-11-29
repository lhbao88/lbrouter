import type {
  CanonicalRequest,
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalToolCall,
  TokenUsage,
} from "../types.js";
import { contentToText } from "./openai.js";

/**
 * Anthropic requires max_tokens on every Messages request and rejects the call
 * without it. OpenAI treats it as optional, so most clients omit it — which
 * turned every such request into a 400 from Claude.
 */
const DEFAULT_MAX_TOKENS = 4096;

const CLAUDE_REQUEST_FIELDS = new Set([
  "model",
  "messages",
  "system",
  "max_tokens",
  "temperature",
  "top_p",
  "tools",
  "tool_choice",
  "stream",
  "thinking",
  "stop_sequences",
]);

/**
 * Anthropic fields that describe the request envelope rather than the model
 * call: caller telemetry, handles to server-side state, and beta toggles.
 *
 * They are absent from `CLAUDE_REQUEST_FIELDS`, so they used to fall through
 * into `_passthrough` -- and `toOpenAI` restores that bag verbatim. Claude Code
 * sends `metadata` on *every* request, so routing a Claude client to a strict
 * OpenAI-compatible upstream failed the whole call: the upstream validator
 * cannot name a field it has no concept of and answers a flat
 * `400 Invalid payload: Missing model name`, which blames `model` and sends the
 * caller hunting for a router bug that is not there. Unlike Gemini, whose
 * translator pulls only `stop` and `response_format` out of the bag, the OpenAI
 * surface forwards all of it.
 *
 * No OpenAI-compatible endpoint has an equivalent, so these are dropped instead
 * of being translated, and the bag keeps its documented meaning of "fields to
 * hand back untouched when in-format == out-format".
 */
const ANTHROPIC_ONLY_FIELDS = new Set([
  "metadata",
  "context_management",
  "container",
  "mcp_servers",
  "output_config",
  "anthropic_version",
  "anthropic_beta",
]);

/**
 * The field a Claude Desktop session uses to ask the *provider* to run Auto
 * mode's safety review, and the field the answer comes back in.
 *
 * Claude Desktop on 3P routes its Code sessions through a gateway, and Auto
 * mode's safety check is not local: the session sends a `safeguards` field
 * describing itself (rules, folder paths, git state) and expects the provider
 * to judge each risky action and answer in `safeguard_results`. Anthropic's
 * gateway contract requires both to be passed through unchanged.
 *
 * `safeguards` therefore cannot ride in `_passthrough`: `toOpenAI` restores
 * that bag verbatim, so it would be mailed to a chat-completions upstream that
 * has no idea what it is — and, worse, `toClaude` reads exactly one key out of
 * the bag (`stop`), so a claude→claude round trip silently dropped it. The
 * session then reads the empty answer as "something on the path dropped my
 * verdict", shows its *Auto mode switched to its built-in safety check* card,
 * and stops the turn at the first action that needed the check. Carried as its
 * own canonical field instead, so only `toClaude` re-emits it.
 */
export const SAFEGUARDS_FIELD = "safeguards";
export const SAFEGUARD_RESULTS_FIELD = "safeguard_results";

/**
 * Anthropic Messages request → Canonical
 *
 * The inbound `/v1/messages` surface speaks this shape. Tool results live as
 * `tool_result` blocks on a user turn (not a `role:"tool"` message), images are
 * `image` blocks rather than `image_url`, and `system` is a top-level field.
 */
export function fromClaudeRequest(body: any): CanonicalRequest {
  const passthrough: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body ?? {})) {
    if (CLAUDE_REQUEST_FIELDS.has(key)) continue;
    if (ANTHROPIC_ONLY_FIELDS.has(key)) continue;
    if (key === SAFEGUARDS_FIELD) continue;
    passthrough[key] = value;
  }

  // OpenAI names these `stop`; keeping the Anthropic name would be forwarded
  // verbatim to an OpenAI-compatible upstream and rejected there.
  if (body?.stop_sequences) passthrough.stop = body.stop_sequences;

  const canonical: CanonicalRequest = {
    model: body?.model,
    messages: [],
    stream: Boolean(body?.stream),
    max_tokens: body?.max_tokens,
    temperature: body?.temperature,
    top_p: body?.top_p,
    _passthrough: passthrough,
  };

  // Only an Anthropic upstream has any use for this; see SAFEGUARDS_FIELD.
  if (body?.[SAFEGUARDS_FIELD] !== undefined) {
    canonical.safeguards = body[SAFEGUARDS_FIELD];
  }

  const system = claudeSystemToText(body?.system);
  if (system) canonical.system = system;
  const systemBlocks = claudeSystemToBlocks(body?.system);
  if (systemBlocks) canonical.systemBlocks = systemBlocks;

  const incoming: any[] = Array.isArray(body?.messages) ? body.messages : [];
  for (const msg of incoming) {
    for (const mapped of claudeMessageToCanonical(msg)) {
      canonical.messages.push(mapped);
    }
  }

  if (Array.isArray(body?.tools)) {
    canonical.tools = body.tools.map((t: any) => ({
      type: "function" as const,
      function: {
        name: t?.name,
        description: t?.description,
        parameters: t?.input_schema,
      },
      // A caller may pin a cache breakpoint to a tool (usually the last one), so
      // the whole tool block is billed as a cached prefix on later turns. Kept
      // so the Claude output can restore it; ignored by every other dialect.
      ...(t?.cache_control ? { cacheControl: t.cache_control } : {}),
    }));
  }

  if (body?.tool_choice) {
    canonical.tool_choice = claudeToolChoiceToCanonical(body.tool_choice);
  }

  if (body?.thinking?.type === "enabled" || body?.thinking?.type === "thinking") {
    canonical.reasoning = { type: "thinking" };
  }

  return canonical;
}

function claudeSystemToText(system: unknown): string {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return "";
  return system
    .map((block: any) => (typeof block === "string" ? block : block?.text ?? ""))
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The system prompt as blocks, but only when a caller placed a prompt-cache
 * breakpoint on one of them.
 *
 * A plain string system prompt, or an array with no `cache_control` anywhere,
 * has nothing the flattened `system` string loses — so this returns undefined
 * and the string form is used, keeping the common case untouched. When a
 * breakpoint is present the blocks are kept intact so `toClaude` can re-emit the
 * exact segmentation the cache keys off; text-only blocks are preserved and any
 * non-text block is reduced to its text.
 */
function claudeSystemToBlocks(
  system: unknown
): Array<{ text: string; cacheControl?: unknown }> | undefined {
  if (!Array.isArray(system)) return undefined;
  const hasBreakpoint = system.some((b: any) => b && typeof b === "object" && b.cache_control);
  if (!hasBreakpoint) return undefined;
  return system.map((block: any) => ({
    text: typeof block === "string" ? block : block?.text ?? "",
    ...(block?.cache_control ? { cacheControl: block.cache_control } : {}),
  }));
}

function claudeToolChoiceToCanonical(
  choice: any
): CanonicalRequest["tool_choice"] {
  if (choice === "auto" || choice === "required" || choice === "none") return choice;
  const type = choice?.type;
  if (type === "auto") return "auto";
  if (type === "any") return "required";
  if (type === "none") return "none";
  if (type === "tool" && choice?.name) {
    return { type: "function", function: { name: choice.name } };
  }
  return undefined;
}

/**
 * One Anthropic message can mix tool_result blocks with user text. Canonical
 * (and OpenAI) express those as separate `role:"tool"` messages, so a mixed
 * turn is split rather than stuffed into a single user message the model
 * cannot attribute to a call.
 */
function claudeMessageToCanonical(msg: any): CanonicalMessage[] {
  const role = msg?.role === "assistant" ? "assistant" : "user";
  const raw = msg?.content;

  if (typeof raw === "string" || raw == null) {
    return [{ role, content: raw ?? "" }];
  }
  if (!Array.isArray(raw)) {
    return [{ role, content: String(raw) }];
  }

  const out: CanonicalMessage[] = [];
  const parts: CanonicalContentPart[] = [];
  const toolCalls: CanonicalToolCall[] = [];
  /**
   * A prompt-cache breakpoint seen on one of the current run of user blocks.
   *
   * Anthropic pins `cache_control` to a content block — in practice the last of
   * a stable segment — so it is carried at message level and re-applied to the
   * flushed message's final block by `toClaude`. The last marker in a run wins,
   * which is where a caller places it.
   */
  let pendingUserCache: unknown;

  const flushUserParts = () => {
    if (parts.length === 0) return;
    out.push({
      role,
      content: parts.length === 1 && parts[0].type === "text" ? parts[0].text ?? "" : [...parts],
      ...(pendingUserCache ? { cacheControl: pendingUserCache } : {}),
    });
    parts.length = 0;
    pendingUserCache = undefined;
  };

  for (const block of raw) {
    if (block?.type === "tool_result") {
      flushUserParts();
      out.push({
        role: "tool",
        content: claudeToolResultContent(block.content),
        toolCallId: block.tool_use_id,
        // A tool result is a common cache breakpoint: it is the growing tail of
        // an agent conversation, so caching everything before it pays off.
        ...(block.cache_control ? { cacheControl: block.cache_control } : {}),
      });
      continue;
    }
    if (block?.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
        },
      });
      continue;
    }
    if (block?.type === "text") {
      parts.push({ type: "text", text: block.text ?? "" });
      if (block.cache_control) pendingUserCache = block.cache_control;
      continue;
    }
    if (block?.type === "image") {
      parts.push({ type: "image_url", image_url: { url: claudeImageToDataUrl(block.source) } });
      if (block.cache_control) pendingUserCache = block.cache_control;
      continue;
    }
    if (block?.type === "thinking" && block.thinking) {
      parts.push({ type: "text", text: "" });
      continue;
    }
  }

  flushUserParts();

  if (toolCalls.length > 0) {
    const last = out.filter((m) => m.role === "assistant").at(-1);
    if (last) {
      last.toolCalls = toolCalls;
      if (last.content === "") last.content = null as unknown as string;
    } else {
      out.push({ role: "assistant", content: "", toolCalls });
    }
  }

  return out.length > 0 ? out : [{ role, content: "" }];
}

function claudeToolResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (typeof part === "string" ? part : part?.text ?? ""))
      .filter(Boolean)
      .join("");
  }
  return content == null ? "" : String(content);
}

function claudeImageToDataUrl(source: any): string {
  if (!source) return "";
  if (source.type === "url") return source.url ?? "";
  if (source.type === "base64") {
    const media = source.media_type || "image/png";
    return `data:${media};base64,${source.data ?? ""}`;
  }
  return source.url ?? "";
}

/**
 * Canonical → Claude format
 */
export function toClaude(
  canonical: CanonicalRequest,
  options: { autoCache?: boolean; cacheFirstTurn?: boolean; cacheTtlLong?: boolean } = {}
): any {
  const messages: any[] = [];
  /** Mid-conversation system turns; Claude has no such role in `messages`. */
  const extraSystem: string[] = [];

  for (const msg of canonical.messages) {
    /**
     * A system message that appears mid-conversation cannot stay one: Claude's
     * messages array accepts only user and assistant. Fold it into the system
     * prompt rather than sending a role the API rejects outright.
     */
    if (msg.role === "system") {
      const text = contentToText(msg.content);
      if (text) extraSystem.push(text);
      continue;
    }

    /**
     * An OpenAI tool result is its own `role:"tool"` message. Claude expresses
     * the same thing as a tool_result block inside a *user* turn, so passing the
     * role straight through produced a 400 and broke every tool-using
     * conversation on the second round trip.
     */
    if (msg.role === "tool" || msg.toolCallId) {
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.toolCallId,
            content: contentToText(msg.content),
            // Restore a breakpoint the caller pinned to this tool result.
            ...(msg.cacheControl ? { cache_control: msg.cacheControl } : {}),
          },
        ],
      });
      continue;
    }

    const claudeMsg: any = {
      role: msg.role,
      content: [],
    };

    // Convert content
    if (typeof msg.content === "string") {
      claudeMsg.content = msg.content;
    } else if (Array.isArray(msg.content)) {
      claudeMsg.content = msg.content.map((part: CanonicalContentPart) => {
        if (part.type === "text") {
          return { type: "text", text: part.text };
        }
        if (part.type === "image_url") {
          // Claude uses image blocks with base64 or URL
          const imageUrl = part.image_url?.url || "";
          if (imageUrl.startsWith("data:")) {
            // Extract base64
            const match = imageUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/);
            if (match) {
              return {
                type: "image",
                source: {
                  type: "base64",
                  // Claude names it "image/jpeg"; a data URL may say "image/jpg".
                  media_type: `image/${match[1] === "jpg" ? "jpeg" : match[1]}`,
                  data: match[2],
                },
              };
            }
          }
          // URL (Claude also supports URL in some cases)
          return {
            type: "image",
            source: { type: "url", url: imageUrl },
          };
        }
        if (part.type === "tool_use") {
          return {
            type: "tool_use",
            id: part.tool_use?.id,
            name: part.tool_use?.name,
            input: part.tool_use?.input,
          };
        }
        if (part.type === "tool_result") {
          return {
            type: "tool_result",
            tool_use_id: part.tool_result?.tool_call_id,
            content: part.tool_result?.content,
          };
        }
        return part;
      });
    }

    // Tool calls → content blocks
    if (msg.toolCalls) {
      if (!Array.isArray(claudeMsg.content)) {
        claudeMsg.content = claudeMsg.content ? [{ type: "text", text: claudeMsg.content }] : [];
      }
      for (const tc of msg.toolCalls) {
        claudeMsg.content.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: safeParseArguments(tc.function.arguments),
        });
      }
    }

    // Restore a prompt-cache breakpoint the caller placed on this message.
    // cache_control attaches to a content block, so a plain string is promoted
    // to a single text block first; an empty message has nothing to pin it to.
    applyMessageCacheControl(claudeMsg, msg.cacheControl);

    messages.push(claudeMsg);
  }

  const result: any = {
    model: canonical.model,
    messages,
    stream: canonical.stream,
    // Required by the API, so always sent.
    max_tokens: canonical.max_tokens || DEFAULT_MAX_TOKENS,
  };

  /**
   * Pass Claude Desktop's Auto mode review request through untouched.
   *
   * Anthropic's gateway contract lists this field as one the gateway must hand
   * to the provider unchanged — including keys inside it that this router does
   * not know, since its shape moves between Claude Desktop versions. Re-emitted
   * verbatim here because this translator builds a fresh body from the canonical
   * shape, and it does not know this field's shape well enough to translate it.
   */
  if (canonical.safeguards !== undefined) {
    result[SAFEGUARDS_FIELD] = canonical.safeguards;
  }

  // System prompt. When the caller set a cache breakpoint on it, the original
  // blocks are re-emitted so the cache keys off the same segmentation; any
  // mid-conversation system turns are appended as plain trailing blocks.
  if (canonical.systemBlocks && canonical.systemBlocks.length > 0) {
    const blocks = canonical.systemBlocks
      .filter((b) => b.text)
      .map((b) => ({
        type: "text",
        text: b.text,
        ...(b.cacheControl ? { cache_control: b.cacheControl } : {}),
      }));
    for (const text of extraSystem) blocks.push({ type: "text", text });
    if (blocks.length > 0) result.system = blocks;
  } else {
    const system = [canonical.system, ...extraSystem].filter(Boolean).join("\n\n");
    if (system) {
      result.system = system;
    }
  }

  // Temperature
  if (canonical.temperature !== undefined) {
    result.temperature = canonical.temperature;
  }

  // Top_p
  if (canonical.top_p !== undefined) {
    result.top_p = canonical.top_p;
  }

  // Anthropic names stop sequences differently, and rejects OpenAI's `stop`.
  const stop = (canonical._passthrough as any)?.stop;
  if (stop) {
    result.stop_sequences = Array.isArray(stop) ? stop : [stop];
  }

  // Tools
  if (canonical.tools) {
    result.tools = canonical.tools.map((t: any) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
      ...(t.cacheControl ? { cache_control: t.cacheControl } : {}),
    }));
  }

  // Tool choice
  if (canonical.tool_choice) {
    if (canonical.tool_choice === "auto") {
      result.tool_choice = { type: "auto" };
    } else if (canonical.tool_choice === "required") {
      result.tool_choice = { type: "any" };
    } else if (typeof canonical.tool_choice === "object" && canonical.tool_choice.function) {
      result.tool_choice = {
        type: "tool",
        name: canonical.tool_choice.function.name,
      };
    }
  }

  // Thinking (Anthropic extended reasoning)
  if (canonical.reasoning) {
    result.thinking = {
      type: canonical.reasoning.type,
      // Must be strictly below max_tokens, or the request is rejected.
      budget_tokens: Math.max(1024, Math.floor(result.max_tokens * 0.8)),
    };
  }

  if (options.autoCache) applyAutoCacheBreakpoints(result, options.cacheFirstTurn, options.cacheTtlLong);

  return result;
}

/**
 * Mark a Claude body for prompt caching when the caller asked for none.
 *
 * Every dialect that is not Anthropic has no way to say "cache this prefix":
 * OpenAI caches on its own, and a chat-completions client therefore sends no
 * marker at all. Routed to an Anthropic upstream, that conversation paid the
 * full input price on every turn even though its system prompt and tool block
 * were byte-identical each time — the single largest avoidable cost for agent
 * traffic through this router.
 *
 * The marks go where a growing conversation actually repeats:
 *
 *  - the last tool, so the whole tool block is one cached prefix;
 *  - the last system block, which almost never changes between turns;
 *  - the final content block of the last message. Anthropic caches everything
 *    *before* a breakpoint, and a turn only ever appends, so this one mark
 *    covers the entire conversation so far. Marking only the tail would be
 *    enough; the first two make the marks survive a client that rewrites the
 *    last turn (a retry, an edited message) without paying to rewrite the
 *    tools and system again.
 *
 * Deliberately conservative about *when*:
 *
 *  - A caller that placed even one breakpoint has made its own choice, and is
 *    left exactly as it is. Clients that cache (Claude Code, ZCode) know their
 *    own segmentation better than any heuristic here.
 *  - A single message only caches tools/system when cacheFirstTurn is enabled.
 *  - Long tool turns can use a fourth breakpoint at the prior user boundary.
 *  - A prefix below the model's minimum cacheable length is not marked: the
 *    upstream would ignore it, and a write is still billed at 1.25x. See
 *    `MIN_CACHEABLE_PREFIX_TOKENS`.
 *  - `ttl: "long"` moves the stable tools/system marks to a one-hour TTL. A
 *    write then costs 2x the input price rather than 1.25x, so it is an
 *    operator's call — a conversational tail that keeps growing stays on the
 *    five-minute default.
 *
 * Mutates `result` in place. Exported for the translator's tests.
 */
export function applyAutoCacheBreakpoints(
  result: any,
  cacheFirstTurn = false,
  ttlLong = false
): void {
  if (!result || typeof result !== "object") return;

  const alreadyMarked = [
    ...(Array.isArray(result.tools) ? result.tools : []),
    ...(Array.isArray(result.system) ? result.system : []),
    ...(Array.isArray(result.messages) ? result.messages : []).flatMap((m: any) =>
      Array.isArray(m?.content) ? m.content : []
    ),
  ].some((block: any) => block && typeof block === "object" && block.cache_control);
  if (alreadyMarked) return;

  // Static-prefix caching on the first turn is an operator choice.
  if (!Array.isArray(result.messages) || result.messages.length === 0) return;
  const growing = result.messages.length >= 2;
  if (!growing && !cacheFirstTurn) return;

  // The whole request is the prefix of every mark this pass can place, so the
  // model's minimum is checked once against it.
  if (estimateTokens(result) < minCacheablePrefixTokens(result.model)) return;

  const stable: "short" | "long" = ttlLong ? "long" : "short";
  const mark = (block: any, ttl: "short" | "long" = "short"): void => {
    if (block && typeof block === "object" && !block.cache_control) {
      block.cache_control = ttl === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
    }
  };

  // Mark the growing tail, then the stable system/tools. A long turn may
  // also mark its previous user boundary, using at most four breakpoints.
  const lastMessage = result.messages[result.messages.length - 1];
  if (lastMessage && growing) {
    if (typeof lastMessage.content === "string") {
      if (lastMessage.content) lastMessage.content = [{ type: "text", text: lastMessage.content }];
    }
    if (Array.isArray(lastMessage.content) && lastMessage.content.length > 0) {
      const last = lastMessage.content[lastMessage.content.length - 1];
      if (last && (last.type !== "text" || last.text)) mark(last);
    }
  }

  // Keep the previous request's user boundary reachable when a large tool
  // turn pushes it beyond Anthropic's lookback window. Use the fourth slot,
  // but only when a gap that big actually exists: a mark one block behind the
  // tail caches nothing the tail does not already cover, and an upstream
  // rejects breakpoints closer than five blocks.
  const lastUser = result.messages.findLastIndex((m: any) => m.role === "user");
  const previousUser = result.messages.findLastIndex((m: any, i: number) => i < lastUser && m.role === "user");
  if (previousUser >= 0) {
    const addedBlocks = result.messages.slice(previousUser + 1).reduce(
      (n: number, m: any) => n + (Array.isArray(m.content) ? m.content.length : 1), 0);
    if (addedBlocks >= 20) {
      const previous = result.messages[previousUser];
      if (typeof previous.content === "string" && previous.content) {
        previous.content = [{ type: "text", text: previous.content }];
      }
      const block = Array.isArray(previous.content) ? previous.content.at(-1) : null;
      if (block && (block.type === "text" || block.type === "tool_result" || block.type === "tool_use") &&
          (block.type !== "text" || block.text)) mark(block);
    }
  }

  if (typeof result.system === "string" && result.system.trim()) {
    result.system = [{ type: "text", text: result.system }];
  }
  if (Array.isArray(result.system) && result.system.length > 0) {
    const last = result.system[result.system.length - 1];
    // A text block with no text is rejected outright, so it cannot carry a mark.
    if (last && (last.text === undefined || last.text)) mark(last, stable);
  }

  if (Array.isArray(result.tools) && result.tools.length > 0) {
    mark(result.tools[result.tools.length - 1], stable);
  }
}

/**
 * The shortest prefix an Anthropic model will cache, in input tokens.
 *
 * A prefix under the minimum is silently not cached, but the write that
 * preceded it is still billed, so marking one is a pure loss. Values are
 * Anthropic's published minimums; an unknown model gets the conservative
 * middle. Matched on the model id's family word, so a version suffix or a
 * dated alias does not change the answer.
 */
export function minCacheablePrefixTokens(model: unknown): number {
  const id = String(model ?? "").toLowerCase();
  if (id.includes("opus")) return 4096;
  if (id.includes("haiku")) return 1024;
  return 2048; // Sonnet, and anything this table has never seen.
}

/**
 * A cheap upper-bound-ish token estimate for a Claude request body.
 *
 * Anthropic's own guidance is ~4 characters per token for English prose; code
 * and JSON tokenise denser, so a charset-aware divisor is used. The result is
 * deliberately not exact — it only decides "worth caching at all", and an
 * over-estimate merely keeps the marks (the upstream skips a short prefix
 * itself), while an under-estimate just leaves a small saving on the table.
 */
export function estimateTokens(body: any): number {
  let chars = 0;
  const add = (value: unknown): void => {
    if (typeof value === "string") chars += value.length;
  };
  if (typeof body?.system === "string") add(body.system);
  if (Array.isArray(body?.system)) for (const b of body.system) add(b?.text);
  if (Array.isArray(body?.tools)) {
    for (const t of body.tools) {
      add(t?.name);
      add(t?.description);
      if (t?.input_schema !== undefined) add(JSON.stringify(t.input_schema));
    }
  }
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (typeof m?.content === "string") {
        add(m.content);
      } else if (Array.isArray(m?.content)) {
        for (const block of m.content) {
          add(block?.text);
          add(block?.thinking);
          if (block?.input !== undefined && typeof block.input !== "string") add(JSON.stringify(block.input));
          if (typeof block?.input === "string") add(block.input);
          if (block?.content !== undefined && typeof block.content !== "string") add(JSON.stringify(block.content));
        }
      }
    }
  }
  return Math.ceil(chars / 3.6);
}

/**
 * Tool arguments arrive as a JSON *string* and models do sometimes emit one that
 * does not parse. Throwing here aborts the request inside the translator, where
 * the router reads it as a connection failure and retries the identical body
 * against every other connection in turn.
 */
function safeParseArguments(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object") return args as Record<string, unknown>;
  if (typeof args !== "string" || args.trim() === "") return {};
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Re-pin a prompt-cache breakpoint to a Claude message's final content block.
 *
 * `cache_control` is only valid on a content block, so a message whose content
 * is a plain string is promoted to a single text block to carry it. A message
 * with no content at all has nothing to mark and is left untouched — an empty
 * text block with a `cache_control` is a 400.
 */
function applyMessageCacheControl(claudeMsg: any, cacheControl: unknown): void {
  if (!cacheControl) return;
  if (typeof claudeMsg.content === "string") {
    if (!claudeMsg.content) return;
    claudeMsg.content = [{ type: "text", text: claudeMsg.content, cache_control: cacheControl }];
    return;
  }
  if (Array.isArray(claudeMsg.content) && claudeMsg.content.length > 0) {
    claudeMsg.content[claudeMsg.content.length - 1].cache_control = cacheControl;
  }
}

/** Claude's stop reasons in OpenAI's vocabulary — clients switch on these. */
function mapStopReason(reason: string | null | undefined): string | null {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    default:
      return reason ?? null;
  }
}

/**
 * Claude → Canonical (for responses)
 */
export function fromClaude(response: any): any {
  // Claude streaming uses different format — handle in stream.ts
  // For non-streaming, convert to OpenAI-like format.
  // A null/non-object body (an upstream that returned nothing, or an error
  // shape without `.content`) must not throw `Cannot read properties of null`
  // here — the caller expects a completion object either way.
  if (!response || typeof response !== "object") {
    return {
      id: `claude-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "claude",
      choices: [{ index: 0, message: { role: "assistant", content: null }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }

  /**
   * Carry the cache halves into the canonical (OpenAI-shaped) usage object.
   *
   * `parseUsage` reads the provider's own reply for the usage *row*, but a
   * Claude client routed through a non-Anthropic upstream is answered from an
   * object built here — and `toClaudeMessage` can only restore the cache counts
   * if they survived into it. Anthropic's `input_tokens` excludes both halves,
   * so `prompt_tokens` is the sum: the OpenAI dialect's convention, which every
   * reader of this object (including `toClaudeMessage`) already assumes.
   */
  const inputTokens = response.usage?.input_tokens || 0;
  const cacheRead = response.usage?.cache_read_input_tokens || 0;
  const cacheWrite = response.usage?.cache_creation_input_tokens || 0;
  const usage = {
    prompt_tokens: inputTokens + cacheRead + cacheWrite,
    completion_tokens: response.usage?.output_tokens || 0,
    total_tokens:
      inputTokens + cacheRead + cacheWrite + (response.usage?.output_tokens || 0),
    ...(cacheRead || cacheWrite
      ? {
          prompt_tokens_details: { cached_tokens: cacheRead },
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
        }
      : {}),
  };

  // Convert content blocks to text
  let text = "";
  let reasoning = "";
  const toolCalls: any[] = [];

  for (const block of response.content || []) {
    if (block.type === "text") {
      text += block.text;
    }
    // Extended thinking arrives as its own block type; without this the whole
    // reply looks empty whenever the model only produced reasoning.
    if (block.type === "thinking" && block.thinking) {
      reasoning += block.thinking;
    }
    if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const message: any = {
    role: "assistant",
    content: text || null,
  };

  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  return {
    id: response.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: response.model,
    // A non-streaming Auto mode review answers on the message itself; carried
    // out-of-band so `toClaudeMessage` can put it back where the session reads
    // it. See SAFEGUARD_RESULTS_FIELD.
    ...(response[SAFEGUARD_RESULTS_FIELD] !== undefined
      ? { [SAFEGUARD_RESULTS_FIELD]: response[SAFEGUARD_RESULTS_FIELD] }
      : {}),
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapStopReason(response.stop_reason),
      },
    ],
    usage,
  };
}

/**
 * Parse Claude response usage
 */
export function parseClaudeUsage(response: any): TokenUsage {
  return claudeCacheUsage(response.usage, 0, 0, 0);
}

/**
 * The cache halves of a Claude usage object, split by TTL.
 *
 * `cache_creation_input_tokens` is the total written; when the extended-TTL
 * beta is in play Anthropic also breaks it down under `cache_creation` as
 * `ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens`. Only the hour
 * part is returned separately — it is billed at twice the input price rather
 * than 1.25x, so the two cannot share one number — and the 5m part is whatever
 * of the total is not the hour part. Without the breakdown every write is
 * five-minute, which is what every provider but a 1h-enabled Anthropic reports.
 *
 * `fallback` carries the values a stream already saw on an earlier event, so a
 * later usage object that omits a field does not zero it.
 */
export function claudeCacheUsage(
  usage: any,
  promptFallback = 0,
  completionFallback = 0,
  writeFallback = 0
): TokenUsage {
  const total = usage?.cache_creation_input_tokens ?? writeFallback;
  const hour = usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return {
    promptTokens: usage?.input_tokens ?? promptFallback,
    completionTokens: usage?.output_tokens ?? completionFallback,
    // Anthropic reports the cache halves apart from input_tokens.
    cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: total,
    cacheWrite1hTokens: Math.min(Math.max(0, hour), Math.max(0, total)),
  };
}

/** OpenAI finish_reason → Anthropic stop_reason. */
function mapFinishReason(reason: string | null | undefined): string | null {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    case "content_filter":
      return "end_turn";
    default:
      return reason ?? null;
  }
}

let claudeMessageSeq = 0;

/**
 * OpenAI chat.completion → Anthropic Messages response.
 *
 * `/v1/messages` clients read `content[]` and `stop_reason`, not `choices`.
 * An already-Claude payload (claude→claude) is returned as-is so a round trip
 * through an Anthropic upstream does not double-wrap.
 */
export function toClaudeMessage(response: any, model?: string): any {
  if (response && Array.isArray(response.content) && !Array.isArray(response.choices)) {
    return response;
  }

  const choice = response?.choices?.[0];
  const message = choice?.message ?? {};
  const content: any[] = [];

  if (message.reasoning_content) {
    content.push({ type: "thinking", thinking: message.reasoning_content });
  }
  if (typeof message.content === "string" && message.content.length > 0) {
    content.push({ type: "text", text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === "string") content.push({ type: "text", text: part });
      else if (part?.type === "text") content.push({ type: "text", text: part.text ?? "" });
    }
  }

  /**
   * A refusal is the model declining, and it arrives on its own `refusal` field
   * (populated by fromResponses/assembleCompletion) with `content` usually null.
   * Left unmapped, the Anthropic client saw a blank assistant turn with no
   * explanation; surfaced as a text block so the refusal is at least visible.
   */
  if (typeof message.refusal === "string" && message.refusal.length > 0) {
    content.push({ type: "text", text: message.refusal });
  }

  for (const tc of message.tool_calls ?? []) {
    content.push({
      type: "tool_use",
      id: tc.id,
      name: tc.function?.name,
      input: safeParseArguments(tc.function?.arguments),
    });
  }

  /**
   * Report the cache halves the way an Anthropic endpoint does.
   *
   * This is the non-streaming answer a Claude client sees, and it is built from
   * a canonical (OpenAI-shaped) object in which `prompt_tokens` already *includes*
   * the cached prefix. Anthropic's contract is the opposite — `input_tokens`
   * excludes `cache_read_input_tokens` and `cache_creation_input_tokens` — so
   * forwarding the total as `input_tokens` both overstated the uncached read and
   * dropped the saving entirely: the client showed a full-price prompt and no
   * sign that the cache had done anything.
   */
  const prompt = response?.usage?.prompt_tokens ?? 0;
  const completion = response?.usage?.completion_tokens ?? 0;
  const cacheRead =
    response?.usage?.prompt_tokens_details?.cached_tokens ??
    response?.usage?.cache_read_input_tokens ??
    0;
  const cacheWrite = response?.usage?.cache_creation_input_tokens ?? 0;
  const stopReason = mapFinishReason(choice?.finish_reason);

  return {
    id: response?.id || `msg_${Date.now()}_${++claudeMessageSeq}`,
    type: "message",
    role: "assistant",
    model: response?.model || model || "unknown",
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    // The Auto mode verdict the provider returned for this turn, if any — put
    // back on the message an Anthropic client inspects. See the streaming
    // counterpart; a session that does not find it stops the turn.
    ...(response?.[SAFEGUARD_RESULTS_FIELD] !== undefined
      ? { [SAFEGUARD_RESULTS_FIELD]: response[SAFEGUARD_RESULTS_FIELD] }
      : {}),
    usage: {
      input_tokens: Math.max(0, prompt - cacheRead - cacheWrite),
      output_tokens: completion,
      ...(cacheRead || cacheWrite
        ? {
            cache_read_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheWrite,
          }
        : {}),
    },
  };
}
