/**
 * Regressions for the request/response translate layer.
 *
 * `translateRequest` runs on *every* request, including openai→openai, so a
 * defect here is not an edge case for exotic providers — it silently rewrites
 * ordinary traffic. Everything asserted below was broken: eleven common OpenAI
 * parameters were dropped on the floor, conversations were reordered, Claude
 * rejected every request for a missing max_tokens, and Gemini could not accept
 * a single request because the executor put `model` in the body.
 */
import { translateRequest, translateResponse, parseUsage } from "../src/translate/index.js";
import { fromOpenAI, toOpenAI, contentToText } from "../src/translate/openai.js";
import { fromClaudeRequest, toClaude, fromClaude, toClaudeMessage } from "../src/translate/claude.js";
import { toGemini, fromGemini } from "../src/translate/gemini.js";
import { clearThoughtSignatures, rememberThoughtSignature, thoughtSignatureFor } from "../src/translate/thoughtSignatures.js";
import { DEFAULT_THOUGHT_SIGNATURE } from "../src/translate/defaultThoughtSignature.js";
import { getExecutor } from "../src/executors/index.js";

let pass = 0;
let fail = 0;
function check(label: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

const basic = {
  model: "gpt-4o",
  messages: [
    { role: "system", content: "You are terse." },
    { role: "user", content: "Hi" },
  ],
};

// ── Passthrough: unknown parameters must survive openai → openai ────────────
// This is the headline defect. A client asking for JSON got prose, a client
// pinning a seed got non-determinism, and nothing anywhere reported a problem.

const rich = {
  ...basic,
  response_format: { type: "json_object" },
  stop: ["\n\n"],
  seed: 42,
  n: 1,
  user: "u-1",
  max_completion_tokens: 512,
  reasoning_effort: "high",
  presence_penalty: 0.5,
  frequency_penalty: 0.25,
  parallel_tool_calls: false,
  logprobs: true,
};

const outOpenAI = translateRequest(rich, "openai", "openai");
const expectedKept = [
  "response_format", "stop", "seed", "n", "user", "max_completion_tokens",
  "reasoning_effort", "presence_penalty", "frequency_penalty",
  "parallel_tool_calls", "logprobs",
];
const dropped = expectedKept.filter((k) => !(k in outOpenAI));
check("openai→openai keeps every unknown parameter", dropped.length === 0, dropped.join(", ") || "none dropped");
check("passthrough values are verbatim", outOpenAI.seed === 42 && outOpenAI.response_format?.type === "json_object");

// A stray `messages` in the passthrough bag must never override the translated
// one, which is why the spread comes first in toOpenAI.
const spoofed = fromOpenAI(basic);
(spoofed as any)._passthrough = { messages: [{ role: "user", content: "INJECTED" }], model: "evil" };
const spoofOut = toOpenAI(spoofed);
check("translated fields win over passthrough", spoofOut.model === "gpt-4o" && spoofOut.messages.at(-1).content === "Hi", JSON.stringify(spoofOut.messages));

/**
 * The provider-level reasoning default, which is what stops a chat request to a
 * CLI backend coming back as one short sentence: those hosts pick their own
 * (heavy) level when the request says nothing, and the thinking eats the reply.
 * The caller's own choice must still win, so the check is as much about what is
 * *not* overwritten as about what is sent.
 */
const reasonedOut = translateRequest(basic, "openai", "openai", "low");
check("a provider default reasoning level reaches the wire", reasonedOut.reasoning_effort === "low", JSON.stringify(reasonedOut.reasoning_effort));
check(
  "and a caller's own effort is left alone",
  translateRequest({ ...basic, reasoning_effort: "high" }, "openai", "openai", "low").reasoning_effort === "high"
);
check(
  "as is one arriving through the passthrough bag",
  translateRequest(rich, "openai", "openai", "low").reasoning_effort === "high",
  JSON.stringify(translateRequest(rich, "openai", "openai", "low").reasoning_effort)
);
check("no default means no field", translateRequest(basic, "openai", "openai").reasoning_effort === undefined);

// ── Conversation order ─────────────────────────────────────────────────────
// Hoisting a mid-conversation system message to the front claims the caller
// said it before turn one, which changes the meaning of the conversation.

const midSystem = {
  model: "gpt-4o",
  messages: [
    { role: "system", content: "Lead" },
    { role: "user", content: "one" },
    { role: "assistant", content: "two" },
    { role: "system", content: "From now on, be terse." },
    { role: "user", content: "three" },
  ],
};

const orderOut = translateRequest(midSystem, "openai", "openai");
check(
  "mid-conversation system message keeps its position",
  JSON.stringify(orderOut.messages.map((m: any) => m.role)) ===
    JSON.stringify(["system", "user", "assistant", "system", "user"]),
  JSON.stringify(orderOut.messages.map((m: any) => m.role))
);
check("leading system message is not duplicated", orderOut.messages.filter((m: any) => m.content === "Lead").length === 1);

// System content may arrive as content parts; String() on that yields
// "[object Object]" as the system prompt.
const partsSystem = fromOpenAI({
  model: "m",
  messages: [
    { role: "system", content: [{ type: "text", text: "Part A" }, { type: "text", text: " Part B" }] },
    { role: "user", content: "hi" },
  ],
});
check("system content parts flatten to text", partsSystem.system === "Part A Part B", String(partsSystem.system));
check("contentToText handles a bare string", contentToText("plain") === "plain");
check("contentToText handles null", contentToText(null) === "");

// ── Claude ─────────────────────────────────────────────────────────────────

const claudeOut = toClaude(fromOpenAI(basic));
// The Messages API rejects a request with no max_tokens; most clients omit it.
check("claude always sends max_tokens", typeof claudeOut.max_tokens === "number" && claudeOut.max_tokens > 0, String(claudeOut.max_tokens));
check("claude respects an explicit max_tokens", toClaude(fromOpenAI({ ...basic, max_tokens: 99 })).max_tokens === 99);
check("claude lifts the system prompt out of messages", claudeOut.system === "You are terse." && claudeOut.messages.length === 1);

const claudeInbound = {
  model: "claude-test",
  system: [{ type: "text", text: "Be precise." }],
  max_tokens: 99,
  messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
  tools: [{ name: "weather", input_schema: { type: "object" } }],
};
const claudeInboundOut = translateRequest(claudeInbound, "claude", "openai");
check("anthropic request translates to OpenAI", claudeInboundOut.messages[1]?.content === "Hi" && claudeInboundOut.tools?.[0]?.function?.name === "weather", JSON.stringify(claudeInboundOut));
check("anthropic system and token cap survive translation", claudeInboundOut.messages[0]?.role === "system" && claudeInboundOut.max_tokens === 99, JSON.stringify(claudeInboundOut));

// -- Anthropic envelope fields must not reach an OpenAI body --------------
// Claude Code attaches `metadata` to *every* request. It is not an OpenAI
// parameter, and a strict upstream (TheHive) rejects the entire body with
// "400 Invalid payload: Missing model name" -- a message that blames `model`
// while the real offender is `metadata`, so the caller goes looking for a
// router bug that is not there.

const claudeEnvelope = {
  ...claudeInbound,
  metadata: { user_id: "u-1" },
  context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
  container: "cntr_01",
  mcp_servers: [{ type: "url", url: "https://mcp.example.test/sse" }],
  output_config: { effort: "high" },
  anthropic_beta: ["context-1m-2025-08-07"],
};
const envelopeOut = translateRequest(claudeEnvelope, "claude", "openai");
const envelopeLeaked = [
  "metadata", "context_management", "container", "mcp_servers",
  "output_config", "anthropic_beta",
].filter((k) => k in envelopeOut);
check("anthropic-only envelope fields never reach an OpenAI body", envelopeLeaked.length === 0, envelopeLeaked.join(", ") || "none leaked");

// Everything else in the bag still travels: `top_k` is not an OpenAI field
// either, but providers that do honour it exist, so it is left alone.
const claudeExtras = translateRequest({ ...claudeInbound, stop_sequences: ["END"], top_k: 5 }, "claude", "openai");
check("other anthropic extras survive, minus the envelope", claudeExtras.stop?.[0] === "END" && claudeExtras.top_k === 5, JSON.stringify(claudeExtras));

// The OpenAI surface has its own `metadata`, declared by OpenAI clients rather
// than inherited from Claude, and it is still theirs to send.
check("OpenAI-declared metadata still survives openai -> openai", translateRequest({ ...basic, metadata: { a: "b" } }, "openai", "openai").metadata?.a === "b");

// -- Claude Desktop's Auto mode review field --------------------------------
// A 3P session routed through a gateway sends `safeguards` and expects the
// provider's verdict in `safeguard_results`. Anthropic's gateway contract says
// both must be passed through unchanged. `safeguards` used to land in the
// passthrough bag, which `toClaude` does not restore — so a claude→claude
// round trip dropped it, the session read the empty answer as a lost verdict,
// and Auto mode stopped the turn at the first action that needed a check.
const safeguardBody = {
  ...claudeInbound,
  safeguards: { mode: "auto", rules: [{ allow: "Read" }], nested: { deep: [1, 2] } },
};
const guardClaude = translateRequest(safeguardBody, "claude", "claude");
check(
  "safeguards reach an Anthropic upstream unchanged",
  JSON.stringify(guardClaude.safeguards) === JSON.stringify(safeguardBody.safeguards),
  JSON.stringify(guardClaude.safeguards)
);
const guardOpenAI = translateRequest(safeguardBody, "claude", "openai");
check(
  "safeguards never reach a non-Anthropic upstream",
  guardOpenAI.safeguards === undefined,
  JSON.stringify(guardOpenAI.safeguards)
);
check(
  "a request without safeguards gains no empty field",
  !("safeguards" in translateRequest(claudeInbound, "claude", "claude"))
);

// The answer side: a verdict the provider returned must survive the round trip
// through the canonical shape and land back on the message a Claude client
// inspects — the non-streaming path builds its own object, so it drops it too.
const verdict = [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: { t1: { outcome: "not_flagged" } } } }];
const upstreamReply = { id: "msg_1", model: "claude-test", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, safeguard_results: verdict };
const backToClient = toClaudeMessage(fromClaude(upstreamReply), "claude-test");
check(
  "a non-streamed verdict reaches the Claude client",
  JSON.stringify(backToClient.safeguard_results) === JSON.stringify(verdict),
  JSON.stringify(backToClient.safeguard_results)
);
check(
  "no verdict means no stray field on the reply",
  !("safeguard_results" in toClaudeMessage(fromClaude({ ...upstreamReply, safeguard_results: undefined }), "m"))
);
const claudePublic = toClaudeMessage({ id: "chatcmpl_1", model: "m", choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 3 } });
check("OpenAI response becomes an Anthropic message", claudePublic.type === "message" && claudePublic.content[0]?.text === "Hello" && claudePublic.stop_reason === "end_turn", JSON.stringify(claudePublic));

// A raw system role inside messages is a 400 from Claude.
const claudeMid = toClaude(fromOpenAI(midSystem));
check("claude has no system role in messages", claudeMid.messages.every((m: any) => m.role !== "system"), JSON.stringify(claudeMid.messages.map((m: any) => m.role)));
check("claude folds the late system turn into the prompt", claudeMid.system.includes("Lead") && claudeMid.system.includes("be terse"), claudeMid.system);

const toolConvo = {
  model: "gpt-4o",
  messages: [
    { role: "user", content: "weather?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Hanoi"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "31C" },
  ],
  tools: [{ type: "function", function: { name: "get_weather", description: "", parameters: { type: "object" } } }],
};

const claudeTools = toClaude(fromOpenAI(toolConvo));
check("claude never emits a tool role", claudeTools.messages.every((m: any) => m.role === "user" || m.role === "assistant"), JSON.stringify(claudeTools.messages.map((m: any) => m.role)));
const resultBlock = claudeTools.messages.at(-1)?.content?.[0];
check("tool result becomes a tool_result block on a user turn", resultBlock?.type === "tool_result" && resultBlock.tool_use_id === "call_1", JSON.stringify(resultBlock));
const useBlock = claudeTools.messages[1]?.content?.find((b: any) => b.type === "tool_use");
check("assistant tool call becomes a tool_use block", useBlock?.name === "get_weather" && (useBlock.input as any)?.city === "Hanoi", JSON.stringify(useBlock));

// Models do emit malformed argument JSON. Throwing here aborts inside the
// translator, and the router charges the failure to a healthy connection.
let threw = false;
let badArgs: any;
try {
  badArgs = toClaude(fromOpenAI({
    model: "m",
    messages: [{ role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{not json" } }] }],
  }));
} catch {
  threw = true;
}
check("malformed tool arguments do not throw", !threw);
check("malformed tool arguments degrade to {}", JSON.stringify(badArgs?.messages?.[0]?.content?.[0]?.input) === "{}", JSON.stringify(badArgs?.messages?.[0]?.content?.[0]?.input));

// OpenAI's `stop` has a different name in the Messages API and is rejected
// under its own.
const claudeStop = toClaude(fromOpenAI({ ...basic, stop: "END" }));
check("stop becomes stop_sequences for claude", JSON.stringify(claudeStop.stop_sequences) === '["END"]', JSON.stringify(claudeStop.stop_sequences));
check("openai-only params are not forwarded to claude", !("response_format" in toClaude(fromOpenAI(rich))));

// Data URLs say image/jpg; Claude only knows image/jpeg.
const claudeImg = toClaude(fromOpenAI({
  model: "m",
  messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/jpg;base64,QUJD" } }] }],
}));
check("jpg media type is normalized for claude", claudeImg.messages[0].content[0].source.media_type === "image/jpeg", claudeImg.messages[0].content[0].source.media_type);

// finish_reason: clients switch on these strings, and Claude's vocabulary is
// not OpenAI's, so a truncated reply looked like a clean stop.
check("claude max_tokens → length", fromClaude({ content: [], stop_reason: "max_tokens" }).choices[0].finish_reason === "length");
check("claude tool_use → tool_calls", fromClaude({ content: [], stop_reason: "tool_use" }).choices[0].finish_reason === "tool_calls");
check("claude end_turn → stop", fromClaude({ content: [], stop_reason: "end_turn" }).choices[0].finish_reason === "stop");

const claudeResp = fromClaude({
  id: "msg_1", model: "claude-x", stop_reason: "tool_use",
  content: [
    { type: "thinking", thinking: "hmm" },
    { type: "text", text: "here" },
    { type: "tool_use", id: "tu_1", name: "f", input: { a: 1 } },
  ],
  usage: { input_tokens: 5, output_tokens: 7 },
});
check("claude thinking blocks are surfaced", claudeResp.choices[0].message.reasoning_content === "hmm");
check("claude tool_use becomes an OpenAI tool call", claudeResp.choices[0].message.tool_calls?.[0]?.function?.arguments === '{"a":1}');
check("claude usage is mapped", claudeResp.usage.total_tokens === 12);

// A null/non-object Claude body (an upstream that returned nothing) must yield a
// completion object rather than throwing "Cannot read properties of null".
check("fromClaude survives a null body", fromClaude(null).choices[0].message.content === null);
check("fromClaude survives a non-object body", fromClaude("boom").choices[0].finish_reason === "stop");

// toClaudeMessage must surface a refusal, which arrives on its own field with
// content usually null — otherwise the /v1/messages client sees a blank turn.
const refusalMsg = toClaudeMessage({ id: "c1", model: "m", choices: [{ message: { role: "assistant", content: null, refusal: "I can't help with that." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
check("a refusal becomes a visible Anthropic text block", refusalMsg.content.some((b: any) => b.type === "text" && /can't help/.test(b.text)), JSON.stringify(refusalMsg.content));

// ── Gemini ─────────────────────────────────────────────────────────────────

const gemOut = toGemini(fromOpenAI(basic));
check("gemini lifts the system prompt to systemInstruction", gemOut.systemInstruction?.parts?.[0]?.text === "You are terse.");
check("gemini has no system role in contents", gemOut.contents.every((c: any) => c.role !== "system"));

const gemMid = toGemini(fromOpenAI(midSystem));
check("gemini folds the late system turn into systemInstruction", gemMid.systemInstruction.parts[0].text.includes("be terse"), gemMid.systemInstruction.parts[0].text);

const gemTools = toGemini(fromOpenAI(toolConvo));
const gemCall = gemTools.contents[1]?.parts?.find((p: any) => p.functionCall);
check("gemini keeps the assistant's function call", gemCall?.functionCall?.name === "get_weather", JSON.stringify(gemTools.contents[1]));
const gemResult = gemTools.contents.at(-1)?.parts?.find((p: any) => p.functionResponse);
check("tool result becomes a functionResponse", gemResult?.functionResponse?.name === "get_weather", JSON.stringify(gemTools.contents.at(-1)));

/**
 * Both halves of a tool exchange must carry their id.
 *
 * Gemini does not need one, but this endpoint also serves Claude models, and
 * Claude rejects a replayed call that lost it — `messages.1.content.0.tool_use.id:
 * Field required` — which is a 400 on the second turn of every tool exchange.
 * Gemini ignores the field, so carrying it is free and is what makes one payload
 * work for both.
 */
check(
  "the replayed function call carries its id",
  gemCall?.functionCall?.id === "call_1",
  JSON.stringify(gemCall)
);
check(
  "and so does the function response that answers it",
  gemResult?.functionResponse?.id === "call_1",
  JSON.stringify(gemResult)
);
// The two ids must pair: a response quoting a different call than the one it
// answers is refused just as flatly.
check(
  "the call and its response quote the same id",
  gemCall?.functionCall?.id === gemResult?.functionResponse?.id
);
check("gemini roles are only user/model", gemTools.contents.every((c: any) => c.role === "user" || c.role === "model"), JSON.stringify(gemTools.contents.map((c: any) => c.role)));
check("gemini never emits empty parts", gemTools.contents.every((c: any) => c.parts.length > 0));

/**
 * The `VALIDATED` tool mode, which is off by default.
 *
 * It is what the reference implementation declares on every Code Assist request,
 * and it makes the backend strict about the schema as well as the arguments —
 * `default` and `example` are refused under it. Every comparison against the
 * live endpoint produced identical results either way, so it is a switch to be
 * measured rather than a behaviour to assume. Both sides are asserted so the
 * default cannot drift unnoticed.
 */
{
  const withDefault = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "f", description: "d",
      parameters: { type: "object", properties: { a: { type: "string", default: "x" } } } } }],
  };

  delete process.env.BROUTER_VALIDATED_TOOL_MODE;
  const off: any = toGemini(fromOpenAI(withDefault));
  check("no tool_choice leaves toolConfig unset by default", off.toolConfig === undefined, JSON.stringify(off.toolConfig));
  check(
    "and a schema's `default` is preserved",
    off.tools[0].function_declarations[0].parameters.properties.a.default === "x",
    JSON.stringify(off.tools[0].function_declarations[0].parameters)
  );

  process.env.BROUTER_VALIDATED_TOOL_MODE = "1";
  try {
    const on: any = toGemini(fromOpenAI(withDefault));
    check(
      "enabling it declares VALIDATED when the caller named no mode",
      on.toolConfig?.functionCallingConfig?.mode === "VALIDATED",
      JSON.stringify(on.toolConfig)
    );
    check(
      "and `default` is stripped, which that mode rejects",
      on.tools[0].function_declarations[0].parameters.properties.a.default === undefined,
      JSON.stringify(on.tools[0].function_declarations[0].parameters)
    );

    // A caller's own choice still wins: the switch only fills silence.
    const chosen: any = toGemini(fromOpenAI({ ...withDefault, tool_choice: "none" }));
    check(
      "a caller's own tool_choice is not overridden by the switch",
      chosen.toolConfig?.functionCallingConfig?.mode === "NONE",
      JSON.stringify(chosen.toolConfig)
    );
  } finally {
    delete process.env.BROUTER_VALIDATED_TOOL_MODE;
  }
}

/**
 * A turn's calls must ALL be answered, even the ones the client skipped.
 *
 * Claude refuses a conversation where a `tool_use` has no `tool_result` in the
 * message that follows — `messages.2: tool_use ids were found without
 * tool_result blocks immediately after` — and refuses the whole request rather
 * than the one call. A client that reports only some of a turn's calls gets a
 * 400 on its next turn; VS Code's agent does exactly that, launching several
 * `search_subagent` calls in parallel and returning the ones that finished.
 */
{
  const parallel = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "explore" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_A", type: "function", function: { name: "search_subagent", arguments: "{}" } },
          { id: "call_B", type: "function", function: { name: "search_subagent", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_A", content: "found src/index.ts" },
    ],
  }));

  const answered = new Set<string>();
  for (const c of parallel.contents as any[]) {
    for (const p of c.parts ?? []) if (p.functionResponse?.id) answered.add(p.functionResponse.id);
  }
  check(
    "an unanswered parallel call gets a result of its own",
    answered.has("call_A") && answered.has("call_B"),
    JSON.stringify([...answered])
  );
  // The client's own result must survive: the filler is only for the gaps.
  const keptResult = (parallel.contents as any[])
    .flatMap((c) => c.parts ?? [])
    .find((p: any) => p.functionResponse?.id === "call_A");
  check(
    "the result the client did send is preserved",
    keptResult?.functionResponse?.response?.content === "found src/index.ts",
    JSON.stringify(keptResult)
  );

  // A call with nothing after it at all is still answered — the filler turn is
  // created, and the backstop keeps it off a model turn.
  const danglingPair = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "f", arguments: "{}" } },
          { id: "c2", type: "function", function: { name: "f", arguments: "{}" } },
        ],
      },
    ],
  }));
  const answeredPair = new Set<string>();
  for (const c of danglingPair.contents as any[]) {
    for (const p of c.parts ?? []) if (p.functionResponse?.id) answeredPair.add(p.functionResponse.id);
  }
  check(
    "a turn whose calls are entirely unanswered is still completed",
    answeredPair.has("c1") && answeredPair.has("c2"),
    JSON.stringify([...answeredPair])
  );
  check(
    "and the conversation still ends on a user turn",
    (danglingPair.contents as any[]).at(-1)?.role === "user",
    JSON.stringify((danglingPair.contents as any[]).map((c: any) => c.role))
  );
}

/**
 * The conversation must not end on a model turn.
 *
 * Gemini refuses that outright — `400 Requests ending with a model turn are not
 * supported.` — and two ordinary shapes produced it. Both are asserted here
 * because the failure is invisible in the reply: the client just gets a 400
 * whose message describes the conversation's *shape* rather than anything the
 * caller did.
 */
{
  const lastRole = (body: any) => {
    const g = toGemini(fromOpenAI(body));
    return g.contents.at(-1)?.role;
  };

  // A trailing system turn used to be hoisted into `systemInstruction`, which
  // left `contents` ending on the model's previous reply.
  check(
    "a trailing system turn keeps the conversation ending on a user turn",
    lastRole({
      model: "m",
      messages: [
        { role: "user", content: "review" },
        { role: "assistant", content: "I will review." },
        { role: "system", content: "Now give a short title." },
      ],
    }) === "user"
  );

  // A user turn that translated to no parts used to be dropped entirely, which
  // had the same effect. An empty tool result is the realistic case.
  check(
    "an empty trailing user turn is kept, not dropped",
    lastRole({
      model: "m",
      messages: [
        { role: "user", content: "review" },
        { role: "assistant", content: "I will review." },
        { role: "user", content: "" },
      ],
    }) === "user"
  );

  /**
   * The filler must not be empty text.
   *
   * Gemini treats a content entry as empty — and therefore as no turn at all —
   * when every part is empty, so padding with `{text: ""}` is refused with the
   * very 400 the padding exists to prevent. A space is what the API accepts.
   */
  const padded: any = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "review" },
      { role: "assistant", content: "I will review." },
      { role: "user", content: "" },
    ],
  }));
  const lastParts = padded.contents.at(-1)?.parts ?? [];
  check(
    "the padding part is not empty text",
    lastParts.length > 0 && lastParts.every((p: any) => p.text !== "" && p.text !== undefined),
    JSON.stringify(lastParts)
  );

  /**
   * And it must not be whitespace either.
   *
   * This endpoint serves Claude models through the same Code Assist API, and
   * Claude refuses any text block that is only whitespace — `messages: text
   * content blocks must contain non-whitespace text`. Padding with a space
   * therefore traded Gemini's 400 for Claude's, on half the catalogue. A period
   * is the smallest thing both accept.
   */
  check(
    "the padding part is not whitespace-only",
    lastParts.every((p: any) => typeof p.text !== "string" || p.text.trim() !== ""),
    JSON.stringify(lastParts)
  );

  // Every padded turn in every shape, checked at once: no text part anywhere may
  // be whitespace-only, however the conversation ended.
  const shapes = [
    [{ role: "user", content: "a" }, { role: "assistant", content: "b" }],
    [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "" }],
    [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "system", content: "s" }],
    [{ role: "system", content: "s" }],
    [{ role: "assistant", content: "" }],
  ];
  const whitespace = shapes.flatMap((messages) => {
    const out: any = toGemini(fromOpenAI({ model: "m", messages }));
    return (out.contents as any[]).flatMap((c) =>
      (c.parts ?? []).filter((p: any) => typeof p.text === "string" && p.text.trim() === "")
    );
  });
  check(
    "no shape pads with whitespace-only text",
    whitespace.length === 0,
    JSON.stringify(whitespace)
  );

  // A part the client sent with empty text is dropped rather than forwarded, so
  // the turn falls through to the padding instead of becoming an empty entry.
  const emptyPart: any = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "review" },
      { role: "assistant", content: "I will review." },
      { role: "user", content: [{ type: "text", text: "" }] },
    ],
  }));
  check(
    "an empty text part does not make the trailing turn empty",
    (emptyPart.contents.at(-1)?.parts ?? []).every((p: any) => p.text !== ""),
    JSON.stringify(emptyPart.contents.at(-1))
  );

  // An empty tool result still becomes a real functionResponse turn, not padding.
  const emptyTool: any = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "c0", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c0", content: "" },
    ],
  }));
  check(
    "an empty tool result still closes its call",
    emptyTool.contents.at(-1)?.parts?.[0]?.functionResponse?.name === "f",
    JSON.stringify(emptyTool.contents.at(-1))
  );

  /**
   * A model-final conversation is closed rather than forwarded.
   *
   * Gemini refuses it with the same flat 400, so passing it through would be
   * forwarding a request that cannot succeed. Closing it with a bare user turn
   * is what makes the model's own text the thing being continued, which is what
   * the caller meant by sending it.
   */
  const modelFinal: any = toGemini(fromOpenAI({
    model: "m",
    messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
  }));
  check(
    "a model-final conversation is closed with a user turn",
    lastRole({
      model: "m",
      messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
    }) === "user"
  );
  check(
    "and the model's own text is preserved, not replaced",
    JSON.stringify(modelFinal.contents[1]) === JSON.stringify({ role: "model", parts: [{ text: "hello" }] }),
    JSON.stringify(modelFinal.contents[1])
  );

  /**
   * A model turn whose tool call has no result is the shape an agent hits most:
   * the client hands back a call it wants run. It is refused for the same reason
   * — the conversation ends on the model — so it is closed the same way, and the
   * call must survive the closing.
   */
  const dangling: any = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "c0", type: "function", function: { name: "f", arguments: "{}" } }] },
    ],
  }));
  check(
    "a dangling tool call is closed with a user turn",
    dangling.contents.at(-1)?.role === "user",
    JSON.stringify(dangling.contents.map((c: any) => c.role))
  );
  check(
    "and the tool call itself is still there to be run",
    dangling.contents.some((c: any) => (c.parts ?? []).some((p: any) => p.functionCall?.name === "f")),
    JSON.stringify(dangling.contents)
  );

  // And an assistant turn with nothing in it is still dropped — keeping it would
  // produce the empty parts array Gemini rejects.
  const assistantOnly = toGemini(fromOpenAI({
    model: "m",
    messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "" }],
  }));
  check(
    "an empty assistant turn is still dropped rather than padded",
    assistantOnly.contents.length === 1 && assistantOnly.contents[0].parts.length === 1,
    JSON.stringify(assistantOnly.contents)
  );

  // An empty trailing system turn produces no turn at all, so it must not stop
  // the search for the one that does end the conversation — otherwise the
  // trailing-system fix misses whenever the instruction happens to be blank.
  // That turn is the assistant's, so it gets closed like any other model turn.
  check(
    "an empty trailing system turn does not hide the real last turn",
    lastRole({
      model: "m",
      messages: [
        { role: "user", content: "review" },
        { role: "assistant", content: "I will review." },
        { role: "system", content: "" },
      ],
    }) === "user"
  );

  // A system turn placed after a blank one is still the instruction that ends
  // the conversation, and still has to keep it off a model turn.
  check(
    "a non-empty system turn behind a blank one is still honoured",
    lastRole({
      model: "m",
      messages: [
        { role: "user", content: "review" },
        { role: "assistant", content: "I will review." },
        { role: "system", content: "" },
        { role: "system", content: "Now give a short title." },
      ],
    }) === "user"
  );
}

// Two user turns in a row is what tool-result conversion produces.
const gemMerge = toGemini(fromOpenAI({
  model: "m",
  messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }],
}));
check("gemini merges consecutive same-role turns", gemMerge.contents.length === 1 && gemMerge.contents[0].parts.length === 2, JSON.stringify(gemMerge.contents));

const gemExtras = toGemini(fromOpenAI({ ...basic, stop: ["X"], response_format: { type: "json_object" } }));
check("stop becomes stopSequences for gemini", JSON.stringify(gemExtras.generationConfig.stopSequences) === '["X"]');
check("json response_format becomes responseMimeType", gemExtras.generationConfig.responseMimeType === "application/json");
check("openai-only params are not forwarded to gemini", !("response_format" in gemExtras) && !("seed" in gemExtras));

const gemChoice = toGemini(fromOpenAI({ ...toolConvo, tool_choice: "required" }));
check("tool_choice required becomes mode ANY", gemChoice.toolConfig?.functionCallingConfig?.mode === "ANY", JSON.stringify(gemChoice.toolConfig));

/**
 * `stream` must survive the translation to Gemini, even though the endpoint
 * never receives it.
 *
 * Gemini picks streaming by method name in the URL, and `transformRequest`
 * strips `stream` before sending — but `BaseExecutor.execute` reads `body.stream`
 * to decide *which* method name to build. Dropping it here made every
 * Gemini-format request call `generateContent` regardless of what the client
 * asked for, so a streaming caller got one JSON body where it expected SSE: the
 * transformer found no frames and the client received `[DONE]` alone — no
 * content, no error, no tokens.
 */
check("gemini keeps stream for the executor to route on", toGemini(fromOpenAI({ ...basic, stream: true })).stream === true);
check("gemini stream defaults to false when unset", toGemini(fromOpenAI(basic)).stream === false);

/**
 * Thought signatures must round-trip.
 *
 * A thinking Gemini returns each functionCall with an opaque `thoughtSignature`,
 * and rejects a replayed call that has lost it with a flat `400 INVALID_ARGUMENT`
 * ("Function call is missing a thought_signature"). An OpenAI-shaped client has
 * nowhere to carry the value, so it is cached against the call id this router
 * issued. Without this every second turn of every tool exchange failed, which an
 * agent experienced as the model never learning anything and re-calling the same
 * tool until its turn ran out.
 */
{
  clearThoughtSignatures();
  const first = fromGemini({
    candidates: [{
      content: { parts: [{ thoughtSignature: "SIG-abc123", functionCall: { name: "list_dir", args: {} } }] },
      finishReason: "STOP",
    }],
  });
  const id = first.choices[0].message.tool_calls[0].id;
  check("a signed function call still yields a tool call", !!id && first.choices[0].message.tool_calls[0].function.name === "list_dir");

  const replay = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "list_dir", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: "README.md" },
    ],
  }));
  const replayedCall = replay.contents[1]?.parts?.find((p: any) => p.functionCall);
  check("the captured signature is replayed with its call", replayedCall?.thoughtSignature === "SIG-abc123", JSON.stringify(replayedCall));

  /**
   * A call this router never signed still goes out — and now carries the
   * fallback signature rather than nothing.
   *
   * Sending it unsigned was the earlier behaviour and it is what made a cache
   * miss fatal: the endpoint answers a replayed call with no signature with a
   * flat 400, so a restart or an eviction turned the next turn of every tool
   * exchange into a failure. The fallback is the reference implementation's
   * answer to the same problem. See `DEFAULT_THOUGHT_SIGNATURE`.
   */
  const foreign = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_unknown", type: "function", function: { name: "other", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_unknown", content: "x" },
    ],
  }));
  const foreignCall = foreign.contents[1]?.parts?.find((p: any) => p.functionCall);
  check(
    "an unseen call is sent with the fallback signature rather than dropped",
    !!foreignCall && foreignCall.thoughtSignature === DEFAULT_THOUGHT_SIGNATURE,
    JSON.stringify(foreignCall?.functionCall)
  );

  // Every call in a turn gets it, not just the first: a rebuilt history with an
  // unsigned sibling is refused just as flatly as one with no signatures at all.
  const pairUnsigned = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [
        { id: "unk_1", type: "function", function: { name: "a", arguments: "{}" } },
        { id: "unk_2", type: "function", function: { name: "b", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "unk_1", content: "x" },
      { role: "tool", tool_call_id: "unk_2", content: "y" },
    ],
  }));
  const pairParts = (pairUnsigned.contents[1]?.parts ?? []).filter((p: any) => p.functionCall);
  check(
    "every unsigned call in a turn gets the fallback, not just the first",
    pairParts.length === 2 && pairParts.every((p: any) => p.thoughtSignature === DEFAULT_THOUGHT_SIGNATURE),
    JSON.stringify(pairParts.map((p: any) => !!p.thoughtSignature))
  );

  // A real signature still wins: the fallback is a last resort, never an override.
  rememberThoughtSignature("unk_1", "a", "REAL-SIG");
  const mixed = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [
        { id: "unk_1", type: "function", function: { name: "a", arguments: "{}" } },
        { id: "unk_2", type: "function", function: { name: "b", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "unk_1", content: "x" },
      { role: "tool", tool_call_id: "unk_2", content: "y" },
    ],
  }));
  const mixedParts = (mixed.contents[1]?.parts ?? []).filter((p: any) => p.functionCall);
  check(
    "a captured signature is never overridden by the fallback",
    mixedParts.find((p: any) => p.functionCall.id === "unk_1")?.thoughtSignature === "REAL-SIG" &&
      mixedParts.find((p: any) => p.functionCall.id === "unk_2")?.thoughtSignature === DEFAULT_THOUGHT_SIGNATURE,
    JSON.stringify(mixedParts.map((p: any) => [p.functionCall.id, p.thoughtSignature === DEFAULT_THOUGHT_SIGNATURE ? "FALLBACK" : p.thoughtSignature]))
  );

  clearThoughtSignatures();

  // Cache semantics: a recycled id pointing at a different function must NOT
  // carry the old signature — signing the wrong call is a hard 400, worse than
  // sending none.
  rememberThoughtSignature("call_dup", "list_dir", "SIG-one");
  check("a stored signature is returned for its own call", thoughtSignatureFor("call_dup", "list_dir") === "SIG-one");
  check("a recycled id for a different function is not signed", thoughtSignatureFor("call_dup", "delete_file") === undefined);
  check("an unknown id yields no signature", thoughtSignatureFor("call_nope", "x") === undefined);
  // A name we never recorded must not block resolution: the guard exists only to
  // catch a *conflicting* name, not a missing one.
  rememberThoughtSignature("call_noname", undefined, "SIG-two");
  check("an id with no name recorded still resolves", thoughtSignatureFor("call_noname", "anything") === "SIG-two");
  rememberThoughtSignature("call_empty", "list_dir", undefined);
  check("a call that carried no signature is not stored", thoughtSignatureFor("call_empty", "list_dir") === undefined);
  clearThoughtSignatures();

  /**
   * A signature the caller carried back itself beats the cache.
   *
   * The cache is the path for an ordinary OpenAI client, which has nowhere to
   * put one. But a Gemini-aware client (or a router relaying for one) writes it
   * to `extra_content.google.thought_signature`, and when it does, that is the
   * value actually being replayed — the cache could hold a stale one under a
   * recycled id.
   */
  rememberThoughtSignature("call_cc", "list_dir", "SIG-cached");
  const carried = toGemini(fromOpenAI({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call_cc",
          type: "function",
          function: { name: "list_dir", arguments: "{}" },
          extra_content: { google: { thought_signature: "SIG-from-client" } },
        }],
      },
      { role: "tool", tool_call_id: "call_cc", content: "x" },
    ],
  }));
  const carriedCall = carried.contents[1]?.parts?.find((p: any) => p.functionCall);
  check(
    "a signature carried by the client wins over the cache",
    carriedCall?.thoughtSignature === "SIG-from-client",
    JSON.stringify(carriedCall)
  );
  clearThoughtSignatures();

  // And the reply hands the signature to the client in the same place, so a
  // caller that understands it need not depend on this router's cache at all.
  const handed = fromGemini({
    candidates: [{
      content: { parts: [{ thoughtSignature: "SIG-out", functionCall: { name: "list_dir", args: {} } }] },
      finishReason: "STOP",
    }],
  });
  const handedCall = handed.choices[0].message.tool_calls[0];
  check(
    "the signature is also handed to the client",
    handedCall?.extra_content?.google?.thought_signature === "SIG-out",
    JSON.stringify(handedCall)
  );
  check(
    "an unsigned call carries no extra_content",
    fromGemini({
      candidates: [{ content: { parts: [{ functionCall: { name: "list_dir", args: {} } }] }, finishReason: "STOP" }],
    }).choices[0].message.tool_calls[0]?.extra_content === undefined
  );
  clearThoughtSignatures();
}

// Gemini validates tool parameters against an OpenAPI subset and 400s on any
// field it does not model. VS Code agent clients decorate their schemas with
// keys outside it (a vendor `encrypted` flag, `$schema`, `additionalProperties`,
// …), so the whole schema tree must be pruned before it is forwarded.
const gemDirty = toGemini(fromOpenAI({
  model: "m",
  messages: [{ role: "user", content: "hi" }],
  tools: [{
    type: "function",
    function: {
      name: "edit",
      description: "",
      parameters: {
        type: "object",
        $schema: "http://json-schema.org/draft-07/schema#",
        additionalProperties: false,
        properties: {
          path: { type: "string", encrypted: true },
          mode: { const: "overwrite" },
          note: { type: ["string", "null"] },
          items: { type: "array", items: { type: "object", properties: { k: { type: "string", $ref: "#/x" } } } },
        },
        required: ["path"],
      },
    },
  }],
}));
const gemParams = gemDirty.tools[0].function_declarations[0].parameters;
check("gemini strips unknown top-level schema keys", !("$schema" in gemParams) && !("additionalProperties" in gemParams), JSON.stringify(Object.keys(gemParams)));
check("gemini strips vendor keys from nested property schemas", !("encrypted" in gemParams.properties.path), JSON.stringify(gemParams.properties.path));
check("gemini strips $ref from deeply nested item schemas", !("$ref" in gemParams.properties.items.items.properties.k), JSON.stringify(gemParams.properties.items.items.properties.k));
check("gemini rewrites const as a one-value enum", JSON.stringify(gemParams.properties.mode.enum) === '["overwrite"]', JSON.stringify(gemParams.properties.mode));
check("gemini collapses nullable type arrays", gemParams.properties.note.type === "string" && gemParams.properties.note.nullable === true, JSON.stringify(gemParams.properties.note));
check("gemini keeps the fields it does model", gemParams.type === "object" && JSON.stringify(gemParams.required) === '["path"]', JSON.stringify(gemParams));

check("gemini MAX_TOKENS → length", fromGemini({ candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: "MAX_TOKENS" }] }).choices[0].finish_reason === "length");
check("gemini SAFETY → content_filter", fromGemini({ candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }] }).choices[0].finish_reason === "content_filter");
check(
  "gemini function call → tool_calls finish reason",
  fromGemini({ candidates: [{ content: { parts: [{ functionCall: { name: "f", args: {} } }] }, finishReason: "STOP" }] }).choices[0].finish_reason === "tool_calls"
);

// A blocked prompt returns no candidate at all; an empty choices array leaves
// the client with a 200 and nothing to read.
const gemBlocked = fromGemini({ promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 3 } });
check("a blocked gemini prompt still yields one choice", gemBlocked.choices.length === 1 && gemBlocked.choices[0].finish_reason === "content_filter", JSON.stringify(gemBlocked.choices));

// A thinking Gemini model returns reasoning as parts with `thought: true`; the
// non-streaming parser used to fold those into content, leaking the scratchpad.
const gemThought = fromGemini({
  candidates: [{ content: { parts: [
    { thought: true, text: "let me think…" },
    { text: "the answer is 42" },
  ] }, finishReason: "STOP" }],
});
check("gemini thought parts go to reasoning_content, not content", gemThought.choices[0].message.content === "the answer is 42" && gemThought.choices[0].message.reasoning_content === "let me think…", JSON.stringify(gemThought.choices[0].message));

// ── Executor body shaping ──────────────────────────────────────────────────
// The generateContent endpoint validates against a protobuf schema and rejects
// unknown top-level fields, so `model` in the body was a hard 400 every time.

const gemExec = getExecutor("gemini");
const gemBody = gemExec.transformRequest("gemini-2.0-flash", toGemini(fromOpenAI(basic)), false, {} as any);
check("gemini body carries no model field", !("model" in gemBody), JSON.stringify(Object.keys(gemBody)));
check("gemini body carries no stream field", !("stream" in gemBody), JSON.stringify(Object.keys(gemBody)));
check("gemini body keeps contents", Array.isArray(gemBody.contents) && gemBody.contents.length === 1);
check("gemini streaming lives in the URL, not the body", gemExec.buildUrl("gemini-2.0-flash", true).includes("streamGenerateContent"));

const oaExec = getExecutor("openai");
const oaBody = oaExec.transformRequest("gpt-4o-mini", toOpenAI(fromOpenAI(basic)), true, {} as any);
check("openai body still gets model and stream", oaBody.model === "gpt-4o-mini" && oaBody.stream === true);
check("openai streaming asks for usage", oaBody.stream_options?.include_usage === true);
const oaKept = oaExec.transformRequest("m", { ...toOpenAI(fromOpenAI(basic)), stream_options: { include_usage: false } }, true, {} as any);
check("a caller's own stream_options is respected", oaKept.stream_options.include_usage === false);

const claudeExec = getExecutor("anthropic");
const claudeBody = claudeExec.transformRequest("claude-x", toClaude(fromOpenAI(basic)), false, {} as any);
check("claude body gets model and stream", claudeBody.model === "claude-x" && claudeBody.stream === false);

// ── Response translation dispatch ──────────────────────────────────────────

/**
 * Token counts are read under either spelling.
 *
 * An OpenAI-compatible endpoint is often a thin relay over a non-OpenAI
 * backend, so it can forward the Anthropic pair (`input_tokens`/
 * `output_tokens`) on an otherwise OpenAI-shaped reply. Reading only
 * `prompt_tokens`/`completion_tokens` logged zero tokens for every request to
 * such an endpoint — the counts were in the reply, and nothing looked at them.
 */
const usageFrom = (usage: any) => parseUsage({ usage }, "openai");

check("openai usage is read", usageFrom({ prompt_tokens: 10, completion_tokens: 4 }).promptTokens === 10 && usageFrom({ prompt_tokens: 10, completion_tokens: 4 }).completionTokens === 4);
check("the anthropic spelling is read too", usageFrom({ input_tokens: 12, output_tokens: 5 }).promptTokens === 12 && usageFrom({ input_tokens: 12, output_tokens: 5 }).completionTokens === 5);
check("a genuine zero is not overwritten", usageFrom({ prompt_tokens: 0, input_tokens: 9 }).promptTokens === 0, String(usageFrom({ prompt_tokens: 0, input_tokens: 9 }).promptTokens));
check("missing usage is zero, not a crash", usageFrom(undefined).promptTokens === 0 && usageFrom({}).completionTokens === 0);
check("a non-numeric count does not leak through", usageFrom({ prompt_tokens: "lots" }).promptTokens === 0);

check("openai responses pass through untouched", translateResponse({ id: "x" }, "openai").id === "x");
check("claude responses are converted", translateResponse({ id: "m", content: [{ type: "text", text: "hi" }], usage: {} }, "claude").object === "chat.completion");
check("gemini responses are converted", translateResponse({ candidates: [{ content: { parts: [{ text: "hi" }] } }] }, "gemini").choices[0].message.content === "hi");

// ── Prompt-cache breakpoints (Anthropic cache_control) ──────────────────────
// brouter flattened system/content to text and dropped every cache_control
// marker, so a Claude Code request that had carefully placed its cache
// breakpoints paid full price on every turn. Markers must survive claude→claude
// and must NOT leak to a strict OpenAI/Gemini upstream that would 400 on them.

const cached = {
  model: "claude-sonnet-5",
  max_tokens: 100,
  system: [
    { type: "text", text: "You are a helpful assistant." },
    { type: "text", text: "Big reference doc…", cache_control: { type: "ephemeral" } },
  ],
  tools: [
    {
      name: "get_weather",
      description: "Get weather",
      input_schema: { type: "object" },
      cache_control: { type: "ephemeral" },
    },
  ],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "Here is a long file", cache_control: { type: "ephemeral" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "result", cache_control: { type: "ephemeral" } },
      ],
    },
  ],
};

const cachedCanonical = fromClaudeRequest(cached);
check(
  "cache_control preserved on system block → canonical",
  Array.isArray(cachedCanonical.systemBlocks) &&
    (cachedCanonical.systemBlocks as any[]).some((b) => b.cacheControl)
);
check(
  "cache_control preserved on tool → canonical",
  !!(cachedCanonical.tools as any[])?.[0]?.cacheControl
);

const backToClaude = translateRequest(cached, "claude", "claude");
const sysHasMarker =
  Array.isArray(backToClaude.system) &&
  backToClaude.system.some((b: any) => b.cache_control);
check("cache_control survives claude → claude on system", sysHasMarker);
check(
  "cache_control survives claude → claude on tools",
  !!backToClaude.tools?.[0]?.cache_control
);
const toolResultMsg = (backToClaude.messages as any[]).find(
  (m) => Array.isArray(m.content) && m.content.some((c: any) => c.type === "tool_result")
);
check(
  "cache_control survives claude → claude on tool_result",
  !!toolResultMsg?.content?.find((c: any) => c.type === "tool_result")?.cache_control
);
const userMsg = (backToClaude.messages as any[]).find(
  (m) => m.role === "user" && Array.isArray(m.content) && m.content.some((c: any) => c.type === "text")
);
check(
  "cache_control survives claude → claude on a user text block",
  !!userMsg?.content?.some((c: any) => c.cache_control)
);

// The leak guard: no cache_control anywhere in an OpenAI or Gemini body.
const toOpenAiBody = translateRequest(cached, "claude", "openai");
check(
  "cache_control never leaks into an OpenAI body",
  !JSON.stringify(toOpenAiBody).includes("cache_control")
);
const toGeminiBody = translateRequest(cached, "claude", "gemini");
check(
  "cache_control never leaks into a Gemini body",
  !JSON.stringify(toGeminiBody).includes("cache_control")
);

// ── Cache-token usage parsing ───────────────────────────────────────────────
// Providers report cache tokens apart from the prompt count in four different
// spellings; each must be read into the canonical cacheReadTokens/Write fields.
check(
  "claude usage: cache_read/creation read",
  (() => {
    const u = parseUsage(
      { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 40 } },
      "claude"
    );
    return u.cacheReadTokens === 90 && u.cacheWriteTokens === 40;
  })()
);
check(
  "openai usage: prompt_tokens_details.cached_tokens read",
  parseUsage({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } } }, "openai")
    .cacheReadTokens === 80
);
check(
  "gemini usage: cachedContentTokenCount read",
  parseUsage({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 70 } }, "gemini")
    .cacheReadTokens === 70
);
check(
  "responses usage: input_tokens_details.cached_tokens read",
  parseUsage({ usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 60 } } }, "openai-responses")
    .cacheReadTokens === 60
);

// ── Cache accounting normalisation ──────────────────────────────────────────
// `promptTokens` means fresh input in every dialect. OpenAI's `prompt_tokens`
// includes the cached prefix; an Anthropic-shaped `input_tokens` does not.
check(
  "openai usage: cached tokens are taken out of the prompt count",
  parseUsage({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } } }, "openai")
    .promptTokens === 20
);
check(
  "claude usage: input_tokens is already fresh, not reduced again",
  (() => {
    const u = parseUsage(
      { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 40 } },
      "claude"
    );
    return u.promptTokens === 10;
  })()
);
check(
  "a flat cached_tokens spelling is a breakdown too",
  parseUsage({ usage: { prompt_tokens: 50, completion_tokens: 1, cached_tokens: 30 } }, "openai").promptTokens === 20
);
check(
  "gemini usage: cachedContentTokenCount is taken out of the prompt count",
  parseUsage({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 70 } }, "gemini")
    .promptTokens === 30
);
/**
 * The Code Assist envelope behind `geminicli` serves Claude models too. If that
 * backend reports their cache under Anthropic's names rather than
 * `cachedContentTokenCount`, the Gemini parser must still see it — the same
 * blind spot DeepSeek had, where cached tokens were billed as fresh input and
 * the cache columns read 0.
 */
check(
  "gemini usage: an Anthropic-shaped cache read is still read",
  parseUsage(
    { usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 5, cache_read_input_tokens: 900 } },
    "gemini"
  ).cacheReadTokens === 900
);
check(
  "gemini usage: an Anthropic-shaped cache write is still read",
  parseUsage(
    { usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 5, cache_creation_input_tokens: 100 } },
    "gemini"
  ).cacheWriteTokens === 100
);
check(
  "gemini usage: cachedContentTokenCount still wins over the alternatives",
  (() => {
    const u = parseUsage(
      { usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 5, cachedContentTokenCount: 900, cache_read_input_tokens: 5 } },
      "gemini"
    );
    return u.cacheReadTokens === 900 && u.promptTokens === 100;
  })()
);
check(
  "responses usage: cached tokens are taken out of the prompt count",
  parseUsage({ usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 60 } } }, "openai-responses")
    .promptTokens === 40
);

/**
 * DeepSeek's spelling: flat `prompt_cache_hit_tokens` (the cached prefix) and
 * `prompt_cache_miss_tokens` (the fresh remainder), with `prompt_tokens` the
 * sum of both. Its cache is implicit, so a miss is the write.
 *
 * This used to read as fully-fresh input with no cache at all — the cached
 * share billed at the full input rate, and the write column 0 on every
 * request even though DeepSeek reports the misses prominently.
 */
check(
  "deepseek usage: prompt_cache_hit_tokens read as cache read",
  parseUsage({ usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 } }, "openai")
    .cacheReadTokens === 900
);
check(
  "deepseek usage: prompt_cache_miss_tokens read as cache write",
  parseUsage({ usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 } }, "openai")
    .cacheWriteTokens === 100
);
check(
  "deepseek usage: prompt count is the fresh (miss) share",
  parseUsage({ usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 } }, "openai")
    .promptTokens === 100
);
check(
  "deepseek usage: a fully-missed prompt has no cache read",
  (() => {
    const u = parseUsage({ usage: { prompt_tokens: 500, completion_tokens: 5, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 500 } }, "openai");
    return u.cacheReadTokens === 0 && u.cacheWriteTokens === 500 && u.promptTokens === 500;
  })()
);
check(
  "anthropic cache_creation still wins over a missing miss count",
  parseUsage({ usage: { prompt_tokens: 10, completion_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 40 } }, "openai")
    .cacheWriteTokens === 40
);

/**
 * The Codex backend's own spelling.
 *
 * Taken from the Codex client's session log for a real turn — the count is
 * `cached_input_tokens` at the top level, not OpenAI's documented
 * `input_tokens_details.cached_tokens`. Both parsers have to read it, or a
 * perfectly cached conversation reports no cache at all.
 */
const codexTurnUsage = {
  input_tokens: 24191,
  cached_input_tokens: 13184,
  cache_write_input_tokens: 0,
  output_tokens: 410,
  reasoning_output_tokens: 0,
  total_tokens: 24601,
};
check(
  "codex usage: cached_input_tokens read by the stream parser",
  (() => {
    const u = parseUsage({ usage: codexTurnUsage }, "openai-responses");
    return u.cacheReadTokens === 13184 && u.promptTokens === 24191 - 13184 && u.completionTokens === 410;
  })(),
  JSON.stringify(parseUsage({ usage: codexTurnUsage }, "openai-responses"))
);
check(
  "codex usage: and by the chat parser the stream path uses",
  (() => {
    const u = parseUsage({ usage: codexTurnUsage }, "openai");
    return u.cacheReadTokens === 13184 && u.promptTokens === 24191 - 13184;
  })(),
  JSON.stringify(parseUsage({ usage: codexTurnUsage }, "openai"))
);

// ── Automatic cache breakpoints (OpenAI client → Anthropic upstream) ────────
/**
 * A prefix long enough to clear the smallest minimum this table knows
 * (~1k tokens for Haiku, 2k for Sonnet): a short fixture would now be left
 * unmarked on purpose, and these tests are about *where* the marks go.
 */
const BIG_SYSTEM = "Stable project instructions. ".repeat(400);
const autoBody = {
  model: "claude-sonnet-4-20250514",
  messages: [
    { role: "system", content: BIG_SYSTEM },
    { role: "user", content: "First turn" },
    { role: "assistant", content: "Answer" },
    { role: "user", content: "Second turn" },
  ],
  tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
};
const autoClaude = translateRequest(autoBody, "openai", "claude", undefined, { autoCache: true });
check(
  "auto-cache marks the last tool",
  autoClaude.tools?.at(-1)?.cache_control?.type === "ephemeral",
  JSON.stringify(autoClaude.tools?.at(-1)?.cache_control)
);
check(
  "auto-cache promotes the system string into a marked block",
  Array.isArray(autoClaude.system) && autoClaude.system.at(-1)?.cache_control?.type === "ephemeral",
  JSON.stringify(autoClaude.system)
);
check(
  "auto-cache marks the final content block of the last turn",
  (() => {
    const last = autoClaude.messages.at(-1);
    return Array.isArray(last?.content) && last.content.at(-1)?.cache_control?.type === "ephemeral";
  })(),
  JSON.stringify(autoClaude.messages.at(-1))
);
check(
  "auto-cache stays within Anthropic's four breakpoints",
  (JSON.stringify(autoClaude).match(/"cache_control"/g) ?? []).length <= 4
);
check(
  "the message mark is placed before the system and tool marks",
  (() => {
    // Anthropic allows four breakpoints. Ordering the auto marks message-first
    // leaves the newest region marked if a caller later adds its own ttl mark,
    // and drops a tool mark rather than the message one.
    const out = translateRequest(autoBody, "openai", "claude", undefined, { autoCache: true });
    const positions = JSON.stringify(out).match(/"cache_control"/g) ?? [];
    const msg = out.messages.at(-1);
    const msgMarked = Array.isArray(msg.content) && !!msg.content.at(-1)?.cache_control;
    const sysMarked = Array.isArray(out.system) && !!out.system.at(-1)?.cache_control;
    const toolMarked = !!out.tools?.at(-1)?.cache_control;
    return msgMarked && sysMarked && toolMarked && positions.length === 3;
  })()
);
check(
  "auto-cache is off by default",
  !JSON.stringify(translateRequest(autoBody, "openai", "claude")).includes("cache_control")
);
const oneShot = translateRequest({ model: "m", messages: [{ role: "user", content: "once" }] }, "openai", "claude", undefined, { autoCache: true });
check(
  "a single-turn request is not marked (a write with no read never pays)",
  !JSON.stringify(oneShot).includes("cache_control")
);
const callerMarked = {
  model: "m",
  system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: "hi" }],
};
check(
  "a caller's own breakpoints are left exactly as sent",
  (() => {
    const out = translateRequest(callerMarked, "claude", "claude", undefined, { autoCache: true });
    return (JSON.stringify(out).match(/"cache_control"/g) ?? []).length === 1;
  })()
);
check(
  "a breakpoint already on a Claude block stops any automatic mark being added",
  (() => {
    // The body is OpenAI-shaped (a `system` field), but its whole point is
    // that the caller's system *message* carries a breakpoint.
    const marked = {
      role: "system",
      content: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
    };
    const out = translateRequest({ ...callerMarked, messages: [marked, ...callerMarked.messages] }, "openai", "claude", undefined, { autoCache: true });
    return (JSON.stringify(out).match(/"cache_control"/g) ?? []).length === 1;
  })()
);

// A prefix under the model's minimum is never marked: a write with no read.
const tinyBody = {
  model: "claude-sonnet-4-20250514",
  messages: [
    { role: "system", content: "short system" },
    { role: "user", content: "First turn" },
    { role: "assistant", content: "Answer" },
    { role: "user", content: "Second turn" },
  ],
};
check(
  "a prefix below the model's minimum is not marked on Sonnet",
  !JSON.stringify(translateRequest(tinyBody, "openai", "claude", undefined, { autoCache: true })).includes("cache_control")
);
check(
  "the same prefix is marked on Haiku, whose minimum is lower",
  (() => {
    const haiku = {
      model: "claude-haiku-4-5",
      system: "Stable instructions. ".repeat(250),
      messages: tinyBody.messages,
    };
    return JSON.stringify(translateRequest(haiku, "openai", "claude", undefined, { autoCache: true })).includes("cache_control");
  })()
);
check(
  "a long prefix is still left unmarked on Opus, whose minimum is higher",
  (() => {
    // ~3.6k tokens: above Haiku/Sonnet's minimum, below Opus's 4k.
    const opusBody = { model: "claude-opus-4-5", system: "Stable instructions. ".repeat(450), messages: tinyBody.messages };
    return !JSON.stringify(translateRequest(opusBody, "openai", "claude", undefined, { autoCache: true })).includes("cache_control");
  })()
);

// A long TTL moves only the stable tools/system marks, never the growing tail.
check(
  "a long TTL marks system and tools for an hour, the tail stays short",
  (() => {
    const out = translateRequest(autoBody, "openai", "claude", undefined, { autoCache: true, cacheTtlLong: true });
    const toolTtl = out.tools?.at(-1)?.cache_control?.ttl;
    const sysTtl = Array.isArray(out.system) ? out.system.at(-1)?.cache_control?.ttl : undefined;
    const tailTtl = Array.isArray(out.messages.at(-1)?.content)
      ? out.messages.at(-1).content.at(-1)?.cache_control?.ttl
      : undefined;
    return toolTtl === "1h" && sysTtl === "1h" && tailTtl === undefined;
  })()
);
check(
  "the default TTL leaves every mark on the five-minute cache",
  (() => {
    const out = translateRequest(autoBody, "openai", "claude", undefined, { autoCache: true });
    return !JSON.stringify(out).includes('"1h"');
  })()
);
// The leak guard: a breakpoint on a Claude-format caller never reaches Gemini.
check(
  "a Claude caller's breakpoints never leak into a Gemini body",
  (() => {
    const out = translateRequest(callerMarked, "claude", "gemini", undefined, { autoCache: true });
    return !JSON.stringify(out).includes("cache_control");
  })()
);

// ── Cache usage survives the reply in both directions ───────────────────────
const claudeWithCache = fromClaude({
  id: "msg_1",
  model: "claude",
  stop_reason: "end_turn",
  content: [{ type: "text", text: "hi" }],
  usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 900, cache_creation_input_tokens: 40 },
});
// A usage object that breaks the write down by TTL: the hour part is kept
// apart so billing can charge it at 2x rather than 1.25x.
check(
  "a split cache_creation is read as an hour part inside the total",
  (() => {
    const u = parseUsage({
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 400,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 300 },
      },
    }, "claude");
    return u.cacheWriteTokens === 400 && u.cacheWrite1hTokens === 300;
  })()
);
check(
  "no breakdown means every write is the five-minute one",
  (() => {
    const u = parseUsage({ usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 50 } }, "claude");
    return u.cacheWriteTokens === 50 && u.cacheWrite1hTokens === 0;
  })()
);
check(
  "claude reply carries the cache halves into canonical usage",
  claudeWithCache.usage.prompt_tokens === 950 &&
    claudeWithCache.usage.prompt_tokens_details?.cached_tokens === 900 &&
    claudeWithCache.usage.cache_creation_input_tokens === 40,
  JSON.stringify(claudeWithCache.usage)
);
const cacheRoundTrip = toClaudeMessage(claudeWithCache, "claude");
check(
  "a Claude client is told the uncached input, not the total",
  cacheRoundTrip.usage.input_tokens === 10,
  JSON.stringify(cacheRoundTrip.usage)
);
check(
  "and the cached halves are reported separately",
  cacheRoundTrip.usage.cache_read_input_tokens === 900 && cacheRoundTrip.usage.cache_creation_input_tokens === 40,
  JSON.stringify(cacheRoundTrip.usage)
);

// ── Degenerate input ───────────────────────────────────────────────────────
// The translator sits in front of everything; it must not be the thing that
// throws on a body a client got slightly wrong.

for (const [label, body] of [
  ["no messages", { model: "m" }],
  ["messages not an array", { model: "m", messages: "oops" }],
  ["empty messages", { model: "m", messages: [] }],
  ["only system messages", { model: "m", messages: [{ role: "system", content: "s" }] }],
  ["null content", { model: "m", messages: [{ role: "user", content: null }] }],
] as Array<[string, any]>) {
  for (const format of ["openai", "claude", "gemini"] as const) {
    let ok = true;
    try {
      translateRequest(body, "openai", format);
    } catch (e: any) {
      ok = false;
      console.log(`      ${format}: ${e.message}`);
    }
    check(`${label} survives translation to ${format}`, ok);
  }
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exit(fail > 0 ? 1 : 0);
