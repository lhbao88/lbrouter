import type { CanonicalContentPart, CanonicalMessage, CanonicalRequest, ToolIdentity } from "../types.js";
import { contentToText } from "./openai.js";
import { rememberReasoningReplay, reasoningItemsOf } from "./reasoningReplay.js";
import {
  responsesTools,
  resolveToolChoiceName,
  identityFor,
  unwrapCustomToolInput,
  qualifyToolName,
} from "./responsesTools.js";

/**
 * The OpenAI Responses API (`POST /responses`) — the only dialect the ChatGPT
 * Codex backend speaks.
 *
 * It is not chat completions under another name: the conversation arrives as
 * `input` rather than `messages`, the system prompt is `instructions`, the token
 * cap is `max_output_tokens`, tools are flat, and the reply is a list of output
 * items with no `choices` anywhere. Sending a chat-completions body is a hard
 * 400, and leaving the reply untranslated shows the client an empty message —
 * which is what happened to every request through a `codex` connection, because
 * this format was silently treated as plain `openai` at all four dispatch points.
 */

/**
 * Chat-completions parameters that /responses also accepts, spelled the same.
 *
 * Unlike `toOpenAI`, the passthrough bag cannot be forwarded wholesale: this
 * endpoint validates its body and answers `400 Unknown parameter` for anything
 * it does not recognise. `seed`, `n`, `stop`, `logprobs`, `logit_bias`,
 * `presence_penalty` and `frequency_penalty` have no equivalent here and are
 * dropped rather than turned into an error the caller cannot act on.
 */
const SAFE_PASSTHROUGH = new Set([
  "background",
  "include",
  "max_tool_calls",
  "metadata",
  "parallel_tool_calls",
  "previous_response_id",
  "prompt_cache_key",
  "reasoning",
  "safety_identifier",
  "service_tier",
  "store",
  "text",
  "top_logprobs",
  "truncation",
  "user",
]);

/**
 * The wire name a replayed call should carry.
 *
 * A call item Codex echoes back names the tool the way the client knows it —
 * the bare local name, with the namespace (when there was one) in a separate
 * `namespace` field, which is how the reply was shaped for it. The upstream was
 * given the qualified name, so the two are rejoined here; a call with no
 * namespace is returned unchanged, which is every non-namespaced tool.
 */
function qualifyReplayedCallName(item: any): string {
  const name = typeof item?.name === "string" ? item.name : "";
  const namespace = typeof item?.namespace === "string" ? item.namespace.trim() : "";
  return namespace ? qualifyToolName(namespace, name) : name;
}

/** OpenAI Responses request → canonical request. */
export function fromResponsesRequest(body: any): CanonicalRequest {
  const messages: CanonicalMessage[] = [];
  const input = typeof body?.input === "string" ? [{ type: "message", role: "user", content: body.input }] : body?.input;

  /**
   * Reasoning items seen since the last turn boundary, waiting for the
   * assistant turn they belong to.
   *
   * A Responses conversation interleaves them in the *input*: a reasoning item,
   * then the call it produced, then the call's result. Keeping them at that
   * position is not cosmetic — the backend hashes the whole input as the prompt
   * prefix, so dropping them (which is what happened before) changed the prefix
   * every turn and made the prompt cache miss on a conversation that had not
   * actually changed. They are folded onto the assistant message that follows,
   * and `toResponses` puts them back in front of its calls.
   */
  let pendingReasoning: unknown[] = [];

  for (const item of Array.isArray(input) ? input : []) {
    if (!item) continue;

    /**
     * An item with no `type` is a message, not a malformed one.
     *
     * OpenAI's `EasyInputMessage` makes `type` optional, so `{role:"user",
     * content:"hi"}` is a valid `input` entry — and it is what a plain
     * chat-shaped client sends. Requiring the field dropped every such item,
     * which left `messages` empty and the request answered with "'messages'
     * must be a non-empty array": an error naming a field the caller never sent,
     * about a request that was in fact well-formed.
     */
    const kind = typeof item.type === "string" && item.type ? item.type : "message";

    /**
     * The result of a tool the model called, keyed back to the call by `call_id`.
     *
     * `custom_tool_call_output` is the freeform twin of `function_call_output`:
     * Codex answers a `custom_tool_call` (its `exec`/`apply_patch` calls) with it,
     * carrying the same `call_id` + `output` shape. Handling only the `function`
     * variant dropped every custom-tool *result* on the floor — the call itself
     * replayed fine (a `custom_tool_call` above), but the answer to it vanished,
     * so a downstream backend saw a call with no result and filled the gap with
     * an empty object. To Gemini that is `MISSING_TOOL_RESULT` (`"{}"`), which is
     * exactly the "every exec call returns `{}`" report. Both variants fold into
     * the same canonical tool message.
     */
    if (kind === "function_call_output" || kind === "custom_tool_call_output") {
      messages.push({
        role: "tool",
        toolCallId: item.call_id ?? "",
        content: typeof item.output === "string" ? item.output : contentToText(item.output),
      });
      continue;
    }
    if (kind === "function_call") {
      const call: CanonicalMessage = {
        role: "assistant",
        content: "",
        toolCalls: [{
          id: item.call_id || item.id || "",
          type: "function",
          // Restore the namespace the tool was declared under. A namespaced tool
          // went out qualified (`functions__exec`) and comes back to the client
          // as its bare local name plus a `namespace`, so a replayed call naming
          // only `exec` points at a tool the upstream was never given.
          function: {
            name: qualifyReplayedCallName(item),
            arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
          },
        }],
        ...(pendingReasoning.length > 0 ? { reasoningItem: pendingReasoning } : {}),
      };
      messages.push(call);
      pendingReasoning = [];
      continue;
    }

    /**
     * A freeform tool call being replayed, which was dropped entirely before.
     *
     * Codex declares `apply_patch`/`exec` as `custom` tools and, on the next
     * turn, echoes the call it made as a `custom_tool_call` whose `input` is a
     * raw string. Discarding it had two consequences, both of which read as the
     * model misbehaving rather than the history being wrong:
     *
     *   - the assistant's own call vanished from the conversation, so the model
     *     never saw that it had already called the tool — and called it again,
     *     every turn, which is the "loops on the same tool forever" report;
     *   - the `function_call_output` that answered it was left with no call
     *     preceding it, which a strict backend (the real Codex one) refuses with
     *     a 400.
     *
     * A custom tool travels upstream flattened to a function with one string
     * argument (see `responsesTools`), so the call is rebuilt in exactly that
     * shape — `{"input": <raw>}` — which matches the declaration and which
     * `unwrapCustomToolInput` reverses when the reply is shaped back for Codex.
     */
    if (kind === "custom_tool_call") {
      const rawInput = typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "");
      /**
       * The reasoning that led to this call travels *with* it.
       *
       * Codex orders them reasoning → call → result, and a call's assistant
       * message is where its reasoning belongs. Attaching it to whatever
       * assistant message happened to come later put every blob at the end of
       * the conversation, which is a different (and uncacheable) input.
       */
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [{
          id: item.call_id || item.id || "",
          type: "function",
          function: {
            name: qualifyReplayedCallName(item),
            arguments: JSON.stringify({ input: rawInput }),
          },
        }],
        ...(pendingReasoning.length > 0 ? { reasoningItem: pendingReasoning } : {}),
      });
      pendingReasoning = [];
      continue;
    }
    /**
     * The model's own reasoning for the turn about to be replayed.
     *
     * Codex sends one of these per step — 249 of them in a single grown
     * conversation — each carrying an `encrypted_content` blob. They are not
     * text for display; they are state the backend needs to continue, and they
     * are part of the cached prefix.
     */
    if (kind === "reasoning") {
      if (item && (typeof item.encrypted_content === "string" || Array.isArray(item.summary) || item.content)) {
        pendingReasoning.push(item);
      }
      continue;
    }

    if (kind !== "message") continue;

    const role = item.role === "assistant" ? "assistant" : item.role === "system" ? "system" : "user";
    const rawContent = typeof item.content === "string" ? [{ type: "input_text", text: item.content }] : item.content;
    const parts: CanonicalContentPart[] = [];
    for (const part of Array.isArray(rawContent) ? rawContent : []) {
      if (part?.type === "input_text" || part?.type === "output_text") {
        if (part.text) parts.push({ type: "text", text: part.text });
      } else if (part?.type === "input_image" && part.image_url) {
        parts.push({ type: "image_url", image_url: { url: part.image_url, detail: part.detail } });
      }
    }
    const message: CanonicalMessage = {
      role,
      content: parts.length === 1 && parts[0].type === "text" ? parts[0].text || "" : parts,
    };
    /**
     * Attach the reasoning that led to this assistant turn, then start afresh.
     *
     * The backend's own ordering is reasoning → call → result, so a reasoning
     * item is folded onto the first assistant message after it. A reasoning run
     * with no assistant turn after it (the last turn, whose answer the client
     * is about to send) has nothing to attach to and is dropped — nothing
     * follows it to replay.
     */
    if (pendingReasoning.length > 0 && role !== "user") {
      message.reasoningItem = pendingReasoning;
      pendingReasoning = [];
    }
    messages.push(message);
  }

  /**
   * Every declared tool, not just the flat `function` ones.
   *
   * Codex declares most of its toolset as `custom` (freeform) tools or nested
   * inside a `namespace`, and delivers a second batch as `additional_tools`
   * input items. Filtering to `type === "function"` silently discarded all of
   * them, which left the request carrying a `tool_choice` and no tools — see
   * `responsesTools`.
   */
  const declared = responsesTools(body);
  const tools = declared.tools.length > 0 ? declared.tools : undefined;
  const choice = body?.tool_choice;

  /**
   * Resolve the caller's choice onto a name that was actually sent.
   *
   * A choice naming a namespaced tool arrives as the bare local name, while the
   * tool itself went out qualified — so `{name:"exec"}` has to become
   * `functions__exec` or it points at a tool the upstream was never given.
   */
  const chosenName = choice?.type === "function" && typeof choice?.name === "string"
    ? resolveToolChoiceName(choice.name, declared.identities)
    : undefined;

  /**
   * A choice is only meaningful alongside tools.
   *
   * This is the reported failure: every declared tool was filtered out, and the
   * `tool_choice` went anyway — "A tool_choice was set on the request but no
   * tools were specified." A choice with nothing to choose from is dropped,
   * because there is no reading of it the upstream would accept.
   */
  const resolvedChoice = tools
    ? chosenName
      ? { type: "function" as const, function: { name: chosenName } }
      : choice === "auto" || choice === "required" || choice === "none"
        ? choice
        : undefined
    : undefined;

  return {
    model: body?.model,
    messages,
    system: typeof body?.instructions === "string" ? body.instructions : undefined,
    stream: body?.stream === true,
    max_tokens: body?.max_output_tokens,
    temperature: body?.temperature,
    top_p: body?.top_p,
    tools,
    tool_choice: resolvedChoice,
    ...(tools ? { toolIdentities: declared.identities } : {}),
  };
}

/** Convert brouter's OpenAI-normalised result into a public Responses object. */
export function toResponsesResponse(completion: any, identities?: ToolIdentity[]): any {
  const message = completion?.choices?.[0]?.message ?? {};
  const content: any[] = [];
  if (message.content) content.push({ type: "output_text", text: message.content, annotations: [] });
  if (message.refusal) content.push({ type: "refusal", refusal: message.refusal });
  const output: any[] = [];
  if (content.length) {
    output.push({
      id: `msg_${completion?.id ?? Date.now()}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content,
    });
  }
  for (const call of message.tool_calls ?? []) {
    output.push(toResponsesCallItem(call, identities));
  }
  const usage = completion?.usage ?? {};
  return {
    id: completion?.id?.startsWith("resp_") ? completion.id : `resp_${completion?.id ?? Date.now()}`,
    object: "response",
    created_at: completion?.created ?? Math.floor(Date.now() / 1000),
    status: "completed",
    error: null,
    incomplete_details: null,
    model: completion?.model ?? "unknown",
    output,
    parallel_tool_calls: true,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
      total_tokens: usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
    },
  };
}

/**
 * One tool call as the output item Codex expects back.
 *
 * The shape is decided by how the tool was *declared*, not by how the answer
 * looks:
 *
 *  - a freeform (`custom`) tool was flattened onto a single-string function on
 *    the way out, so its payload is unwrapped back into the raw `input` string
 *    Codex's `CustomToolCall` carries. Handing it `arguments` JSON instead
 *    breaks the grammar it was declared with — an `apply_patch` that expects
 *    `*** Begin Patch` is refused outright;
 *  - a tool that arrived inside a `namespace` is reported with its local name
 *    and its namespace restored, because that is how Codex names it in its own
 *    dispatch table and a `functions__exec` it never declared is unroutable;
 *  - everything else is an ordinary `function_call`, reported as-is.
 *
 * A call for a tool this request never declared — a hallucinated name, or a
 * client that sent no tools at all — keeps the flat `function_call` shape, so
 * the caller sees the call rather than a silently reshaped one.
 */
export function toResponsesCallItem(
  call: { id?: string; function?: { name?: string; arguments?: string } },
  identities: ToolIdentity[] | undefined
): any {
  const wireName = call?.function?.name ?? "";
  const identity = identityFor(wireName, identities ?? []);
  const shared = { id: call.id, status: "completed", call_id: call.id };

  if (identity?.custom) {
    return {
      ...shared,
      type: "custom_tool_call",
      name: identity.localName,
      ...(identity.namespace ? { namespace: identity.namespace } : {}),
      input: unwrapCustomToolInput(call.function?.arguments),
    };
  }

  return {
    ...shared,
    type: "function_call",
    name: identity?.localName ?? wireName,
    ...(identity?.namespace ? { namespace: identity.namespace } : {}),
    arguments: call.function?.arguments ?? "{}",
  };
}

/**
 * Canonical → Responses format
 *
 * `defaultReasoningEffort` comes from the provider's registry entry and is the
 * level sent when the caller named none — see `ProviderTransport` for why a
 * backend can need to be told. An explicit `reasoning_effort` or `reasoning`
 * from the caller always wins, so this never overrides a client that has an
 * opinion; it only fills the silence.
 */
export function toResponses(canonical: CanonicalRequest, defaultReasoningEffort?: string): any {
  const extra = (canonical._passthrough ?? {}) as Record<string, any>;
  const input: any[] = [];
  const instructions: string[] = [];

  if (canonical.system) instructions.push(canonical.system);

  for (const msg of canonical.messages) {
    /**
     * `system` is not a role /responses accepts in `input`, so a mid-conversation
     * system turn folds into the instructions instead of being sent as-is.
     */
    if (msg.role === "system") {
      const text = contentToText(msg.content);
      if (text) instructions.push(text);
      continue;
    }

    /**
     * A tool result is its own top-level item keyed by `call_id`, not a message
     * with a role. Passing `role:"tool"` through is rejected outright.
     */
    if (msg.role === "tool" || msg.toolCallId) {
      input.push({
        type: "function_call_output",
        call_id: msg.toolCallId ?? "",
        output: contentToText(msg.content),
      });
      continue;
    }

    const content = toInputContent(msg);
    if (content.length > 0) {
      input.push({ type: "message", role: msg.role, content });
    }

    /**
     * The turn's reasoning, ahead of its own calls — the order the backend
     * produced them in, and the order it expects back.
     *
     * These items are state, not text: the backend continues from the
     * encrypted blob rather than from the visible summary. Leaving them out
     * (the behaviour this replaces) both lost that state and changed the hash
     * of the input on every turn, which is what stopped the prompt cache from
     * matching — a conversation that had not changed was billed from scratch.
     */
    if (Array.isArray(msg.reasoningItem)) {
      for (const item of msg.reasoningItem) {
        if (item && typeof item === "object") input.push(item);
      }
    }

    /**
     * The assistant's own calls are separate items too — they are not content of
     * the assistant message. Dropping them leaves a `function_call_output` that
     * no call precedes, which the endpoint refuses.
     */
    for (const tc of msg.toolCalls ?? []) {
      input.push({
        type: "function_call",
        call_id: tc.id,
        name: tc.function?.name,
        arguments:
          typeof tc.function?.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc.function?.arguments ?? {}),
      });
    }
  }

  // A caller that sent `instructions` itself meant it as a system prompt; keep
  // both rather than letting one silently replace the other.
  if (typeof extra.instructions === "string" && extra.instructions) {
    instructions.push(extra.instructions);
  }

  const result: any = {
    model: canonical.model,
    input,
    stream: canonical.stream ?? false,
  };

  if (instructions.length > 0) result.instructions = instructions.join("\n\n");

  // Spelled differently here, and `max_tokens` is rejected.
  const maxTokens = canonical.max_tokens ?? extra.max_completion_tokens;
  if (maxTokens) result.max_output_tokens = maxTokens;

  if (canonical.temperature !== undefined) result.temperature = canonical.temperature;
  if (canonical.top_p !== undefined) result.top_p = canonical.top_p;

  if (canonical.tools) {
    // Flat: name, description and parameters sit on the tool itself, with no
    // nested `function` object.
    result.tools = canonical.tools.map((t: any) => ({
      type: "function",
      name: t.function?.name,
      description: t.function?.description,
      parameters: t.function?.parameters ?? { type: "object", properties: {} },
      strict: t.function?.strict ?? false,
    }));
  }

  const choice = canonical.tool_choice;
  if (choice) {
    if (typeof choice === "string") {
      result.tool_choice = choice;
    } else if (choice.function?.name) {
      // No nested `function` here either.
      result.tool_choice = { type: "function", name: choice.function.name };
    }
  }

  if (extra.response_format && extra.text === undefined) {
    result.text = { format: toTextFormat(extra.response_format) };
  }

  if (extra.reasoning_effort && extra.reasoning === undefined) {
    result.reasoning = { effort: extra.reasoning_effort };
  }

  for (const key of SAFE_PASSTHROUGH) {
    if (extra[key] !== undefined) result[key] = extra[key];
  }

  /**
   * The provider's own default, applied last so it is unambiguously the
   * fallback: both the caller's `reasoning_effort` and a literal `reasoning`
   * object have already had their say above.
   *
   * Without this a backend that defaults to its heaviest level reasons the
   * budget away before answering. `grokcli` is the documented case — see the
   * registry entry.
   */
  if (result.reasoning === undefined && defaultReasoningEffort) {
    result.reasoning = { effort: defaultReasoningEffort };
  }

  /**
   * Not storing by default. A router forwarding somebody else's conversation
   * should not opt them into server-side retention they never asked for, and
   * `store:false` is what the real Codex client sends.
   */
  if (result.store === undefined) result.store = false;

  return result;
}

/**
 * One message's content parts.
 *
 * The part type depends on who is speaking: what the caller supplies is
 * `input_text`/`input_image`, while an assistant turn being replayed as history
 * must use `output_text`. Getting this backwards is a 400 on the whole request.
 */
function toInputContent(msg: CanonicalMessage): any[] {
  const textType = msg.role === "assistant" ? "output_text" : "input_text";

  if (typeof msg.content === "string") {
    return msg.content ? [{ type: textType, text: msg.content }] : [];
  }
  if (!Array.isArray(msg.content)) return [];

  const parts: any[] = [];
  for (const part of msg.content as CanonicalContentPart[]) {
    if (part.type === "text") {
      if (part.text) parts.push({ type: textType, text: part.text });
      continue;
    }
    if (part.type === "image_url" && part.image_url?.url) {
      // A data URL and an https URL go in the same slot here.
      parts.push({
        type: "input_image",
        image_url: part.image_url.url,
        detail: part.image_url.detail ?? "auto",
      });
    }
  }
  return parts;
}

/** OpenAI's `response_format` in the shape /responses wants it. */
function toTextFormat(responseFormat: any): any {
  if (responseFormat?.type === "json_schema") {
    // The json_schema members are hoisted onto the format object itself.
    const schema = responseFormat.json_schema ?? {};
    return {
      type: "json_schema",
      name: schema.name || "response",
      ...(schema.description ? { description: schema.description } : {}),
      ...(schema.schema ? { schema: schema.schema } : {}),
      ...(schema.strict !== undefined ? { strict: schema.strict } : {}),
    };
  }
  if (responseFormat?.type === "json_object") return { type: "json_object" };
  return { type: "text" };
}

/**
 * Responses → OpenAI chat completion
 */
export function fromResponses(response: any): any {
  // A streamed `response.completed` event carries the same object one level down.
  const payload =
    response?.output === undefined && response?.response ? response.response : response;

  let text = "";
  let reasoning = "";
  let refusal = "";
  const toolCalls: any[] = [];

  for (const item of payload?.output ?? []) {
    if (!item) continue;

    if (item.type === "message") {
      for (const part of item.content ?? []) {
        if (part?.type === "output_text" && part.text) text += part.text;
        if (part?.type === "refusal" && part.refusal) refusal += part.refusal;
      }
      continue;
    }

    /**
     * Reasoning models return a summary item rather than the raw chain of
     * thought. Without this a reply that was all reasoning reads as empty.
     */
    if (item.type === "reasoning") {
      for (const part of [...(item.summary ?? []), ...(item.content ?? [])]) {
        if (part?.text) reasoning += part.text;
      }
      continue;
    }

    if (item.type === "function_call") {
      toolCalls.push({
        // `call_id` is what a later function_call_output has to quote; `id`
        // identifies the output item and is not interchangeable.
        id: item.call_id || item.id,
        type: "function",
        function: {
          name: item.name,
          arguments:
            typeof item.arguments === "string"
              ? item.arguments
              : JSON.stringify(item.arguments ?? {}),
        },
      });
    }

    /**
     * A freeform tool call, which was dropped here entirely.
     *
     * Codex declares `exec`/`apply_patch` as `custom` tools and returns their
     * calls as `custom_tool_call` items whose payload is a raw `input` string,
     * not `arguments`. The streaming transformer and the request-replay path
     * both handle this shape; the non-streaming response parser matched only
     * `function_call`, so an assembled (non-streamed) Codex reply lost every
     * such call — the client saw a turn with no tool call and an agent looped.
     * Rebuilt in the same flattened `{"input": <raw>}` shape the rest of the
     * pipeline uses for a custom tool.
     */
    if (item.type === "custom_tool_call") {
      const rawInput =
        typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "");
      toolCalls.push({
        id: item.call_id || item.id,
        type: "function",
        function: {
          name: item.name,
          arguments: JSON.stringify({ input: rawInput }),
        },
      });
    }
  }

  /**
   * Keep this turn's reasoning blocks so the next one can replay them.
   *
   * The xAI backend wants them back alongside the tool results, and an
   * OpenAI-shaped client has nowhere to hold them. Cached against every call
   * this turn made; nothing reads the entries unless an executor asks, and only
   * `grokcli` does.
   */
  if (toolCalls.length > 0) {
    rememberReasoningReplay(
      toolCalls.map((call) => call.id).filter(Boolean),
      reasoningItemsOf(payload?.output)
    );
  }

  const message: any = { role: "assistant", content: text || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (refusal) message.refusal = refusal;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const usage = payload?.usage ?? {};

  return {
    id: payload?.id || `resp-${Date.now()}`,
    object: "chat.completion",
    created: payload?.created_at || Math.floor(Date.now() / 1000),
    model: payload?.model || "openai-responses",
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapFinishReason(payload, toolCalls.length > 0),
      },
    ],
    usage: {
      prompt_tokens: usage.input_tokens ?? 0,
      completion_tokens: usage.output_tokens ?? 0,
      total_tokens: usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
      // `input_tokens` includes the cached prefix here too; the details field
      // is the breakdown a Claude client is answered from.
      ...((usage.input_tokens_details?.cached_tokens ?? usage.cached_input_tokens)
        ? { prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens ?? usage.cached_input_tokens } }
        : {}),
    },
  };
}

/**
 * Why the model stopped, in the vocabulary clients switch on.
 *
 * A truncated reply is reported as `status:"incomplete"` with a reason, not as a
 * finish reason — so without this mapping a cut-off answer looks like a clean
 * stop and the client never knows to continue.
 */
function mapFinishReason(payload: any, hasToolCalls: boolean): string {
  const reason = payload?.incomplete_details?.reason;
  if (reason === "max_output_tokens") return "length";
  if (reason === "content_filter") return "content_filter";
  if (hasToolCalls) return "tool_calls";
  return "stop";
}

/**
 * Parse Responses usage.
 *
 * The counters are named `input_tokens`/`output_tokens` here, so reading them
 * with the chat-completions parser logged zero tokens for every request.
 */
export function parseResponsesUsage(response: any): {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
} {
  const payload = response?.usage ? response : response?.response ?? response;
  // `input_tokens` includes the cached prefix on this surface; the usage row
  // wants fresh input only, or the cached share is billed at full rate twice.
  const promptTotal = payload?.usage?.input_tokens || 0;
  // Two spellings — see `readUsage`. The Codex backend sends
  // `cached_input_tokens`, not the documented nested detail.
  const cached =
    payload?.usage?.input_tokens_details?.cached_tokens ??
    payload?.usage?.cached_input_tokens ??
    0;
  return {
    promptTokens: Math.max(0, promptTotal - cached),
    completionTokens: payload?.usage?.output_tokens || 0,
    // Responses nests the cache read under input_tokens_details; there is no
    // separate write count on this surface.
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}
