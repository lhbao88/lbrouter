import type { CanonicalRequest } from "../types.js";
import { contentToText } from "./openai.js";
import { rememberThoughtSignature, thoughtSignatureFor } from "./thoughtSignatures.js";
import { DEFAULT_THOUGHT_SIGNATURE } from "./defaultThoughtSignature.js";

/** A data URL may say "image/jpg"; Gemini only knows "image/jpeg". */
function normalizeMime(ext: string): string {
  return `image/${ext === "jpg" ? "jpeg" : ext}`;
}

/**
 * The text used to pad a turn that would otherwise be empty.
 *
 * A conversation cannot be handed to this endpoint ending on a model turn, and a
 * content entry whose every part is empty counts as no turn at all — so both
 * cases need a part with *something* in it. What that something is matters more
 * than it looks:
 *
 *   - an empty string is refused, and so is a turn of nothing but empty parts;
 *   - a space, a newline or a tab satisfies Gemini, but **Claude rejects any
 *     text block that is only whitespace** — `messages: text content blocks must
 *     contain non-whitespace text` — and this endpoint serves Claude models
 *     through the same Code Assist API (`gcli/claude-opus-4-6-thinking`). Padding
 *     with a space therefore traded one 400 for another on half the catalogue.
 *
 * A period is the smallest thing both accept, and it reads to a model as what it
 * is: a turn with nothing in it. Measured against the live endpoint on both a
 * Gemini and a Claude model — space, newline and tab all 400 on Claude; period,
 * ellipsis and a word all 200 on both.
 */
const PAD_TEXT = ".";

/**
 * What a tool call that never got a result is answered with.
 *
 * A model that makes several calls in one turn expects a result for every one of
 * them, and Claude enforces that literally:
 *
 *   messages.2: `tool_use` ids were found without `tool_result` blocks
 *   immediately after: call_B. Each `tool_use` block must have a corresponding
 *   `tool_result` block in the next message.
 *
 * A client that only returns some of them — VS Code's agent launches parallel
 * `search_subagent` calls and reports the ones that finish — therefore gets a 400
 * on its next turn, and the agent retries until it gives up. That is the shape
 * behind "ran six minutes and returned nothing".
 *
 * The reference implementation fills the gap the same way: every call id it
 * emitted gets a `functionResponse`, and a missing result becomes an empty one.
 * `{}` rather than `""` because a functionResponse carries a structured body and
 * an empty string is not one.
 */
const MISSING_TOOL_RESULT = "{}";

/**
 * Canonical → Gemini format
 */
export function toGemini(canonical: CanonicalRequest): any {
  const contents: any[] = [];
  /** Mid-conversation system turns; Gemini has no system role in `contents`. */
  const extraSystem: string[] = [];

  /**
   * tool_call_id → function name.
   *
   * Gemini's functionResponse is keyed by *name*, while OpenAI's tool result
   * carries only an opaque id. The name has to be recovered from the assistant
   * turn that requested the call, which is always earlier in the conversation.
   */
  const toolNames = new Map<string, string>();
  for (const msg of canonical.messages) {
    for (const tc of msg.toolCalls ?? []) {
      if (tc?.id && tc.function?.name) toolNames.set(tc.id, tc.function.name);
    }
  }

  /**
   * A system turn that is the *last* thing in the conversation.
   *
   * Gemini has no system role inside `contents`, so these are hoisted into
   * `systemInstruction` — which is right for one that leads or interrupts the
   * conversation, and wrong for one that ends it. Hoisting the last turn leaves
   * `contents` finishing on a model turn, and Gemini refuses that outright:
   * `400 Requests ending with a model turn are not supported.`
   *
   * It is a real shape, not a hypothetical: a client asking for a follow-up
   * instruction after an assistant reply ("now give this a short title") puts a
   * system message exactly there. So the final one stays in `contents`, wrapped
   * so a model reading it does not mistake an instruction for something the user
   * said.
   */
  const trailingSystemIndex = (() => {
    for (let i = canonical.messages.length - 1; i >= 0; i--) {
      const msg = canonical.messages[i];
      if (msg.role === "system") {
        // An empty system turn produces nothing, so it is not what the
        // conversation ends on — keep looking past it.
        if (contentToText(msg.content)) return i;
        continue;
      }
      return -1;
    }
    return -1;
  })();

  for (const [index, msg] of canonical.messages.entries()) {
    if (msg.role === "system") {
      const text = contentToText(msg.content);
      if (!text) continue;
      if (index === trailingSystemIndex) {
        pushContent(contents, "user", [{ text: `<system-reminder>\n${text}\n</system-reminder>` }]);
        continue;
      }
      extraSystem.push(text);
      continue;
    }

    /**
     * A tool result is a functionResponse part, not prose.
     *
     * Mapping it to a plain user turn (which is what "any role that is not
     * assistant becomes user" did) hands the model the raw result text with no
     * indication of which call it answers, so the model re-issues the same call
     * and multi-turn tool use never terminates.
     */
    if (msg.role === "tool" || msg.toolCallId) {
      const name = (msg.toolCallId && toolNames.get(msg.toolCallId)) || msg.name || "tool";
      pushContent(contents, "user", [
        {
          functionResponse: {
            name,
            response: { content: contentToText(msg.content) },
            // See the functionCall site below: the id is what makes this
            // replayable when the model behind the endpoint is a Claude one.
            ...(msg.toolCallId ? { id: msg.toolCallId } : {}),
          },
        },
      ]);
      continue;
    }

    const parts: any[] = [];

    if (typeof msg.content === "string") {
      if (msg.content) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text") {
          /**
           * Only when it carries something. A part whose text is empty is what
           * a client sends for "nothing to say here", and passing it through
           * produces a part Gemini reads as no content at all — so a turn built
           * from empty parts is refused with the same "ending with a model turn"
           * 400 the padding below exists to prevent. Dropping it here lets the
           * turn reach the padding, which is where an empty turn is made valid.
           */
          if (typeof part.text === "string" && part.text !== "") parts.push({ text: part.text });
        }
        if (part.type === "image_url") {
          const imageUrl = part.image_url?.url || "";
          if (imageUrl.startsWith("data:")) {
            // Extract base64
            const match = imageUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/);
            if (match) {
              parts.push({
                inline_data: {
                  mime_type: normalizeMime(match[1]),
                  data: match[2],
                },
              });
            }
          }
        }
      }
    }

    /**
     * The assistant's own function calls, which were dropped entirely before.
     * Without them the history reads as if the model answered out of nowhere,
     * and Gemini rejects a functionResponse that no functionCall precedes.
     *
     * Each call is re-signed with the thought signature captured when the model
     * first made it. A thinking model (3.x) requires that signature on replay and
     * answers a call without one with a flat `400 INVALID_ARGUMENT` — which is
     * what made an agent re-call the same tool forever: the second turn of every
     * tool exchange failed, so the model never saw its own results. See
     * `thoughtSignatures`.
     */
    for (const tc of msg.toolCalls ?? []) {
      const name = tc.function?.name;
      let signature = signatureFromClient(tc) ?? thoughtSignatureFor(tc.id, name);

      /**
       * Last resort: a call this router has no signature for at all.
       *
       * The cache misses for ordinary reasons — a restart, another worker, an
       * evicted entry — and the turn then cannot succeed without *something*.
       * See {@link DEFAULT_THOUGHT_SIGNATURE}. A signature the client carried,
       * or one this router captured, always wins over it.
       *
       * Applied to *every* unsigned call rather than only the first, which is
       * where the reference implementation stops. Its comment says siblings need
       * no signature, and that is true of a turn the model itself produced — it
       * signs the first call and leaves the rest bare, and the backend accepts
       * its own output. It is not true of a turn this router is rebuilding from
       * a cache that missed: the backend is being shown a history it did not
       * write, and an unsigned call in one is the flat 400 this exists to avoid.
       * Signing all of them costs nothing when the signatures are genuine and is
       * the difference between a working turn and a dead one when they are not.
       */
      if (!signature) signature = DEFAULT_THOUGHT_SIGNATURE;

      parts.push({
        functionCall: {
          name,
          args: safeParseArgs(tc.function?.arguments),
          /**
           * The call's id, which Gemini itself does not need and Claude does.
           *
           * This endpoint serves both, and the Claude models behind it reject a
           * replayed call that has lost its id — `messages.1.content.0.tool_use.id:
           * Field required` — which is a 400 on the second turn of *every* tool
           * exchange. Gemini ignores the field, so carrying it costs nothing
           * there and is what makes the same payload work for both. The
           * reference implementation sets it in the same place.
           */
          ...(tc.id ? { id: tc.id } : {}),
        },
        ...(signature ? { thoughtSignature: signature } : {}),
      });
    }

    /**
     * A user turn is never dropped, however little it carries.
     *
     * Gemini rejects a conversation whose last content is a model turn —
     * `400 Requests ending with a model turn are not supported.` — and a user
     * turn that translated to no parts used to be skipped here, which is exactly
     * how a request ended up in that state. The turns that trigger it are
     * ordinary: an agent whose tool result came back empty, a client that
     * followed an assistant reply with an empty string, a trailing system
     * message (hoisted to `systemInstruction`, leaving nothing behind).
     *
     * See {@link PAD_TEXT} for why the filler is a period and not a space.
     */
    if (parts.length === 0) {
      if (msg.role === "assistant") continue;
      parts.push({ text: PAD_TEXT });
    }

    pushContent(contents, msg.role === "assistant" ? "model" : "user", parts);
  }

  /**
   * Every call a model turn made must be answered.
   *
   * Claude refuses a conversation where a `tool_use` has no matching
   * `tool_result` in the message that follows, and it refuses the whole request
   * rather than the one call. A client that reports only some of a turn's calls
   * — VS Code's agent launches several `search_subagent` calls in parallel and
   * returns the ones that finished — therefore gets a 400 on its next turn and
   * retries until it gives up, which is what an agent hanging for minutes looks
   * like from the outside.
   *
   * So a call with no result is answered with an empty one. See
   * {@link MISSING_TOOL_RESULT}.
   */
  {
    /** Call ids that some functionResponse already answers. */
    const answered = new Set<string>();
    for (const content of contents) {
      for (const part of content.parts ?? []) {
        if (part.functionResponse?.id) answered.add(part.functionResponse.id);
      }
    }

    for (const content of contents) {
      const calls = (content.parts ?? []).filter((part: any) => part.functionCall?.id);
      if (calls.length === 0) continue;

      const missing = calls.filter((part: any) => !answered.has(part.functionCall.id));
      if (missing.length === 0) continue;

      for (const part of missing) {
        answered.add(part.functionCall.id);
      }

      /**
       * Appended to the *next* user turn when there is one — that is where a
       * functionResponse belongs, and where a result the client did send
       * already sits. Only when the call ends the conversation does a new turn
       * get created, which the backstop below then keeps off a model turn.
       */
      const index = contents.indexOf(content);
      const next = contents[index + 1];
      const parts = missing.map((part: any) => ({
        functionResponse: {
          id: part.functionCall.id,
          name: part.functionCall.name,
          response: { content: MISSING_TOOL_RESULT },
        },
      }));

      if (next && next.role === "user") next.parts.push(...parts);
      else contents.splice(index + 1, 0, { role: "user", parts });
    }
  }

  /**
   * The conversation must not end on a model turn — the invariant, enforced.
   *
   * Every branch above is written to keep it, and each was fixed at its own
   * source. This is the backstop for the one nobody has thought of yet: every
   * refusal here is the same flat 400, the condition is cheap to test, and a
   * conversation left in that state is a request that cannot succeed.
   *
   * The rule the endpoint applies, measured against it directly:
   *
   *   user,model                          -> 400
   *   user,model,user (any content)       -> 200
   *   user,model[call] (no result)        -> 400
   *   user,model[call],user               -> 200
   *
   * So an *empty* model turn is dropped, and any other model turn is closed with
   * a user turn — which is what makes the request servable. The closing turn is
   * deliberately bare: it is not a question, and dressing it up as one would
   * have the model answer something the caller never asked.
   *
   * That last pair is the shape an agent hits most often. A model turn whose
   * tool calls have no results is what a client sends when it hands back a call
   * it wants run — and Gemini refuses it for the same reason it refuses any
   * other model-final conversation. The closing turn is inert: the request still
   * carries the call, and a model that runs tools still sees it.
   */
  const last = contents[contents.length - 1];
  if (last?.role === "model") {
    const parts = last.parts ?? [];
    const isEmpty = parts.every(
      (part: any) =>
        !part.functionCall &&
        !part.functionResponse &&
        (typeof part.text !== "string" || part.text === "")
    );

    if (isEmpty) contents.pop();
    else contents.push({ role: "user", parts: [{ text: PAD_TEXT }] });
  }

  /**
   * And the conversation must exist at all.
   *
   * A request whose every turn was a system message, or an empty assistant turn,
   * translates to no `contents` — and the endpoint answers that with a different
   * 400 of its own: `GenerateContentRequest.contents: contents is not specified`.
   * It is the same class of failure as the one above and arrives the same way,
   * so it is handled in the same place rather than left for the caller to read
   * as a malformed request.
   */
  if (contents.length === 0) {
    contents.push({ role: "user", parts: [{ text: PAD_TEXT }] });
  }

  const result: any = {
    contents,
    /**
     * Carried for `BaseExecutor.execute` to read, not for the wire.
     *
     * Gemini selects streaming by *method name in the URL*
     * (`streamGenerateContent` vs `generateContent`), so `transformRequest`
     * deletes this before sending and the endpoint never sees it. But `execute`
     * picks the method by reading `body.stream` — so dropping it here made every
     * Gemini-format request take the non-streaming path no matter what the
     * caller asked for. The upstream then returned one JSON body, the SSE
     * transformer found no frames in it, and a streaming client got `[DONE]` and
     * nothing else: "thinking…" and then silence, with no error and no tokens.
     */
    stream: canonical.stream ?? false,
  };

  // System instruction (separate field in Gemini)
  const system = [canonical.system, ...extraSystem].filter(Boolean).join("\n\n");
  if (system) {
    result.systemInstruction = { parts: [{ text: system }] };
  }

  // Generation config
  const generationConfig: any = {};
  if (canonical.max_tokens) generationConfig.maxOutputTokens = canonical.max_tokens;
  if (canonical.temperature !== undefined) generationConfig.temperature = canonical.temperature;
  if (canonical.top_p !== undefined) generationConfig.topP = canonical.top_p;

  // Parameters OpenAI spells differently. They are in _passthrough because this
  // translator's own field list does not cover them, and forwarding them under
  // their OpenAI names would just be ignored by Gemini.
  const extra = (canonical._passthrough ?? {}) as Record<string, any>;

  if (extra.stop) {
    generationConfig.stopSequences = Array.isArray(extra.stop) ? extra.stop : [extra.stop];
  }
  if (extra.response_format?.type === "json_object") {
    generationConfig.responseMimeType = "application/json";
  } else if (extra.response_format?.type === "json_schema" && extra.response_format.json_schema?.schema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = extra.response_format.json_schema.schema;
  }

  if (Object.keys(generationConfig).length > 0) {
    result.generationConfig = generationConfig;
  }

  // Tools (Gemini function calling)
  if (canonical.tools) {
    result.tools = [
      {
        function_declarations: canonical.tools.map((t: any) => ({
          name: t.function.name,
          description: t.function.description,
          parameters: sanitizeGeminiSchema(t.function.parameters),
        })),
      },
    ];

    /**
     * Which calling mode to declare.
     *
     * A caller that named one gets it. A caller that named none gets `AUTO` —
     * unless the Code Assist transport is configured to validate instead, see
     * `VALIDATED_TOOL_MODE`. The difference only shows on a request carrying no
     * `tool_choice` at all, which is what a plain chat client sends.
     */
    const mode = toolCallingMode(canonical.tool_choice) ?? (validatedToolMode() ? { mode: "VALIDATED" } : null);
    if (mode) {
      result.toolConfig = { functionCallingConfig: mode };
    }
  }

  return result;
}

/**
 * Whether to declare `VALIDATED` instead of `AUTO` when the caller named no mode.
 *
 * `VALIDATED` is not a calling mode like the others — it tells the backend to
 * *validate* the arguments a model produces against the declared schema, and it
 * is what the reference implementation declares on every Code Assist request.
 * It also makes the backend strict about the schema itself: `default` and
 * `examples` are rejected under it, which is why the reference strips both.
 *
 * Defaults to off, and deliberately. Every comparison against the live endpoint
 * — a plain tool schema, a schema carrying `default`/`examples`/`uniqueItems`,
 * and a prompt with and without a `tool_choice` — produced identical results
 * either way, so this is a behaviour worth being able to turn on and measure
 * rather than one to switch on a router that is already serving traffic.
 *
 * Read from the environment per call rather than cached: it is a debugging
 * switch, read once per request, and a cached value would survive the config
 * edit that changed it.
 */
function validatedToolMode(): boolean {
  return /^(1|true|yes)$/i.test(process.env.BROUTER_VALIDATED_TOOL_MODE ?? "");
}

/**
 * Append a turn, merging into the previous one when the role repeats.
 *
 * Converting tool results into user turns readily produces two user entries in a
 * row, and Gemini expects the conversation to alternate.
 */
function pushContent(contents: any[], role: string, parts: any[]): void {
  const last = contents[contents.length - 1];
  if (last && last.role === role) {
    last.parts.push(...parts);
    return;
  }
  contents.push({ role, parts });
}

/**
 * A thought signature the caller carried back itself.
 *
 * An OpenAI-shaped request has no field for one, so the usual case is that there
 * is nothing here and the cached value is used. But a client that *is*
 * Gemini-aware — or a router relaying for one — has a conventional place to put
 * it: `extra_content.google.thought_signature`, which is where the reference
 * implementation reads it from and where it is written back on the response.
 * A few clients flatten it to the top level instead.
 *
 * When one is present it wins over the cache: it is the value the client is
 * actually replaying, and the cache could hold a stale one under a recycled id.
 */
function signatureFromClient(toolCall: any): string | undefined {
  for (const value of [
    toolCall?.extra_content?.google?.thought_signature,
    toolCall?.function?.extra_content?.google?.thought_signature,
    toolCall?.thoughtSignature,
    toolCall?.thought_signature,
  ]) {
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

/** Tool arguments are a JSON string and may be malformed; never throw over it. */
function safeParseArgs(args: unknown): Record<string, unknown> {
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
 * Fields Gemini's function-declaration `Schema` actually accepts.
 *
 * Gemini validates tool parameters against a protobuf-backed OpenAPI *subset*,
 * not full JSON Schema, and rejects the whole request with a flat
 * `Invalid JSON payload received. Unknown name "<field>" at ...: Cannot find
 * field` the moment it meets a key it does not model. VS Code agent clients
 * routinely decorate their tool schemas with keys outside that subset — a
 * vendor `encrypted` flag, `$schema`, `additionalProperties`, `$ref`,
 * `definitions`, `exclusiveMinimum`, and so on — so forwarding the schema raw
 * turned every tool-using request from such a client into a 400. Keep only what
 * Gemini knows and drop the rest.
 */
const GEMINI_SCHEMA_FIELDS = new Set([
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "default",
  "enum",
  "items",
  "properties",
  "required",
  "propertyOrdering",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "pattern",
  "example",
  "anyOf",
]);

/**
 * Keys that only survive when the request is not declaring `VALIDATED`.
 *
 * The backend rejects both under that mode, which is why the reference
 * implementation strips them. Removing them costs a model nothing — a default is
 * a hint the caller's own tool implements anyway — so they are dropped rather
 * than being allowed to fail the whole request. See `VALIDATED_TOOL_MODE`.
 */
const VALIDATED_INCOMPATIBLE_SCHEMA_FIELDS = new Set(["default", "example"]);

/**
 * Recursively strip a JSON Schema down to what Gemini accepts.
 *
 * Beyond dropping unknown keys, two shapes that valid JSON Schema produces but
 * Gemini cannot read are rewritten rather than discarded, to preserve the
 * caller's intent:
 *  - `type: ["string", "null"]` (the JSON Schema idiom for a nullable field)
 *    collapses to `type: "string"` + `nullable: true`; Gemini takes a single
 *    type only.
 *  - `const: X` becomes `enum: [X]`, since Gemini has no `const`.
 */
function sanitizeGeminiSchema(schema: any): any {
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  if (!schema || typeof schema !== "object") return schema;

  const out: Record<string, any> = {};

  for (const [key, value] of Object.entries(schema)) {
    if (!GEMINI_SCHEMA_FIELDS.has(key)) continue;
    if (validatedToolMode() && VALIDATED_INCOMPATIBLE_SCHEMA_FIELDS.has(key)) continue;

    if (key === "properties" && value && typeof value === "object") {
      const props: Record<string, any> = {};
      for (const [name, sub] of Object.entries(value)) props[name] = sanitizeGeminiSchema(sub);
      out.properties = props;
    } else if (key === "items") {
      out.items = sanitizeGeminiSchema(value);
    } else if (key === "anyOf") {
      out.anyOf = Array.isArray(value) ? value.map(sanitizeGeminiSchema) : value;
    } else {
      out[key] = value;
    }
  }

  // JSON Schema's nullable idiom: type is an array containing "null".
  if (Array.isArray(out.type)) {
    if (out.type.includes("null")) out.nullable = true;
    out.type = out.type.find((t: any) => t !== "null");
  }

  // `const` is not in Gemini's vocabulary; the equivalent is a one-value enum.
  if ("const" in schema && out.enum === undefined) {
    out.enum = [(schema as any).const];
  }

  return out;
}

function toolCallingMode(choice: CanonicalRequest["tool_choice"]): any {
  if (!choice) return null;
  if (choice === "auto") return { mode: "AUTO" };
  if (choice === "none") return { mode: "NONE" };
  if (choice === "required") return { mode: "ANY" };
  if (typeof choice === "object" && (choice as any).function?.name) {
    return { mode: "ANY", allowedFunctionNames: [(choice as any).function.name] };
  }
  return null;
}

/**
 * Gemini's finish reasons in OpenAI's vocabulary.
 *
 * Lowercasing the raw value produced "max_tokens", "safety" and "recitation",
 * none of which an OpenAI client recognises — a truncated reply looked like a
 * clean stop, so clients never knew to continue.
 */
export function mapFinishReason(reason: string | undefined, hasToolCalls: boolean): string {
  if (hasToolCalls) return "tool_calls";
  switch ((reason || "").toUpperCase()) {
    case "":
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    default:
      return "stop";
  }
}

/**
 * Gemini → Canonical (for responses)
 */
export function fromGemini(response: any): any {
  const candidate = response.candidates?.[0];
  if (!candidate) {
    /**
     * No candidate usually means the prompt itself was blocked, and returning an
     * empty choices array leaves the client with a 200 and nothing to read.
     * Surface the reason as a normal content-filtered completion instead.
     */
    const blocked = response.promptFeedback?.blockReason;
    return {
      id: "gemini-" + Date.now(),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: response.modelVersion || "gemini",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: blocked ? `[blocked: ${blocked}]` : null,
          },
          finish_reason: blocked ? "content_filter" : "stop",
        },
      ],
      usage: {
        prompt_tokens: response.usageMetadata?.promptTokenCount || 0,
        completion_tokens: 0,
        total_tokens: response.usageMetadata?.totalTokenCount || 0,
      },
    };
  }

  const content = candidate.content;
  let text = "";
  let reasoning = "";
  const toolCalls: any[] = [];

  for (const part of content?.parts || []) {
    /**
     * A thinking model's reasoning. Gemini marks it `thought: true` with a
     * `text` body; kept out of `content` so the model's scratchpad is not
     * returned as the answer, and surfaced as `reasoning_content` for the
     * clients that show it. The streaming transformer already does this
     * (see transformGeminiStream); the non-streaming path folded any
     * `part.text` — thought or not — straight into the reply.
     */
    if (part.thought && part.text) {
      reasoning += part.text;
      continue;
    }
    if (part.text) {
      text += part.text;
    }
    if (part.functionCall) {
      const id = `call_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      // Kept so the call can be replayed on the next turn; Gemini 3.x rejects a
      // replayed functionCall that has lost its signature. See thoughtSignatures.
      rememberThoughtSignature(id, part.functionCall.name, part.thoughtSignature);
      toolCalls.push({
        id,
        type: "function",
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
        /**
         * Also handed to the client, in the conventional place, so a caller that
         * understands it can carry the signature itself instead of relying on
         * this router's cache. The cache remains the path for every ordinary
         * OpenAI client, which has nowhere to put this.
         */
        ...(part.thoughtSignature
          ? { extra_content: { google: { thought_signature: part.thoughtSignature } } }
          : {}),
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

  /**
   * `promptTokenCount` includes the cached prefix, so `cachedContentTokenCount`
   * is a breakdown of it rather than an extra. The canonical object reports
   * both: the total in `prompt_tokens` (the OpenAI convention) plus the cached
   * share in the details, which is what lets a Claude client be answered with
   * Anthropic's own split.
   */
  const promptTotal = response.usageMetadata?.promptTokenCount || 0;
  const cached = response.usageMetadata?.cachedContentTokenCount || 0;
  const usage = {
    prompt_tokens: promptTotal,
    completion_tokens: response.usageMetadata?.candidatesTokenCount || 0,
    total_tokens: response.usageMetadata?.totalTokenCount || 0,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };

  return {
    id: "gemini-" + Date.now(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: response.modelVersion || "gemini",
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapFinishReason(candidate.finishReason, toolCalls.length > 0),
      },
    ],
    usage,
  };
}

/**
 * Parse Gemini response usage
 */
export function parseGeminiUsage(response: any): {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
} {
  const promptTotal = response.usageMetadata?.promptTokenCount || 0;
  const meta = response.usageMetadata ?? {};

  /**
   * Gemini reports cached prefix tokens as `cachedContentTokenCount` and has no
   * separate write count (an explicit cache is created out of band).
   *
   * The Code Assist backend behind `geminicli` serves **Claude** models too
   * (`claude-sonnet-4-6`, `claude-opus-4-6-thinking`) under the same Gemini
   * envelope. If that backend reports a Claude model's cache under Anthropic's
   * own names rather than `cachedContentTokenCount`, this parser used to drop it
   * entirely — the same blind spot DeepSeek had (cached tokens billed as fresh
   * input, cache columns stuck at 0). The alternative spellings are read here
   * only when the Gemini field is absent, so a normal Gemini reply is unchanged,
   * and `promptTokenCount` is treated as total (both families' Gemini envelope
   * counts the cached prefix inside the prompt) unless the reply says otherwise.
   */
  const cached = meta.cachedContentTokenCount ?? 0;
  const altRead = meta.cache_read_input_tokens ?? meta.cached_tokens ?? 0;
  const altWrite = meta.cache_creation_input_tokens ?? 0;
  const read = cached || altRead;
  const write = cached ? 0 : altWrite;
  // `promptTokenCount` includes the cached prefix; an Anthropic-shaped
  // `input_tokens`-style prompt would not, but under `usageMetadata` the Gemini
  // field name is what is present, and it is a total.
  const promptIncludesCache = meta.promptTokenCount !== undefined;
  return {
    // Fresh input only: `promptTokenCount` includes the cached prefix, and the
    // usage row must not bill those tokens at the full input rate.
    promptTokens: Math.max(0, promptTotal - (promptIncludesCache ? read : 0)),
    completionTokens: meta.candidatesTokenCount || 0,
    cacheReadTokens: read,
    cacheWriteTokens: write,
  };
}
