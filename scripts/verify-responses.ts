/**
 * Regressions for the OpenAI Responses format (`POST /responses`), which is the
 * only dialect the ChatGPT Codex backend speaks.
 *
 * Every assertion here covers something that was broken outright: the format was
 * aliased to plain chat completions at all four dispatch points, so a `codex`
 * connection authenticated successfully and then failed every request —
 * `messages` where `input` was required (a 400), `output` never mapped back to
 * `choices` (a client sees an empty reply), `input_tokens` never read (zero usage
 * logged), and typed SSE events forwarded verbatim (an unreadable stream).
 */
import { createServer, type Server } from "node:http";
import { translateRequest, translateResponse, parseUsage, getStreamTransformer } from "../src/translate/index.js";
import { toResponses, fromResponses, parseResponsesUsage, fromResponsesRequest } from "../src/translate/responses.js";
import { assembleCompletion, transformOpenAIToResponsesStream } from "../src/translate/stream.js";
import { fromOpenAI, toOpenAI } from "../src/translate/openai.js";
import { getExecutor } from "../src/executors/index.js";
import { decodeJwtPayload } from "../src/executors/codex.js";
import { getRegistryEntry, PROVIDERS } from "../src/providers/index.js";
import { enabledModels } from "../src/services/models.js";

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

const R = (body: any) => translateRequest(body, "openai", "openai-responses");

// ────────────────────────────────────────────────────────────────────────────────
// 1. Request shape
// ────────────────────────────────────────────────────────────────────────────────

const simple = R({
  model: "gpt-5-codex",
  messages: [
    { role: "system", content: "You are terse." },
    { role: "user", content: "Hi" },
  ],
  max_tokens: 100,
  temperature: 0.4,
});

check("messages become input", Array.isArray(simple.input), JSON.stringify(simple.input).slice(0, 60));
check("no messages field survives", simple.messages === undefined);
check("the system prompt becomes instructions", simple.instructions === "You are terse.", String(simple.instructions));
check("the system message is not left in input", !JSON.stringify(simple.input).includes("system"));
check("max_tokens becomes max_output_tokens", simple.max_output_tokens === 100, String(simple.max_output_tokens));
check("max_tokens itself is not sent", simple.max_tokens === undefined);
check("temperature survives", simple.temperature === 0.4);
check("the user turn uses input_text", simple.input[0]?.content?.[0]?.type === "input_text", JSON.stringify(simple.input[0]));

/**
 * The part type depends on the speaker: replaying an assistant turn as
 * `input_text` is a 400 on the whole request, which breaks every conversation
 * after the first reply.
 */
const withHistory = R({
  model: "gpt-5-codex",
  messages: [
    { role: "user", content: "one" },
    { role: "assistant", content: "two" },
    { role: "user", content: "three" },
  ],
});
check(
  "an assistant turn uses output_text",
  withHistory.input[1]?.content?.[0]?.type === "output_text",
  JSON.stringify(withHistory.input[1])
);
check("conversation order is preserved", withHistory.input.map((i: any) => i.role).join(",") === "user,assistant,user");

// A mid-conversation system message has no role to occupy here.
const midSystem = R({
  model: "m",
  messages: [
    { role: "system", content: "lead" },
    { role: "user", content: "a" },
    { role: "system", content: "now be terse" },
    { role: "user", content: "b" },
  ],
});
check("a mid-conversation system turn folds into instructions", midSystem.instructions === "lead\n\nnow be terse", String(midSystem.instructions));
check("no system role reaches input", midSystem.input.every((i: any) => i.role !== "system"));

// ────────────────────────────────────────────────────────────────────────────────
// 2. Tools
// ────────────────────────────────────────────────────────────────────────────────
// The tool shape is flat here. Sending OpenAI's nested {function:{...}} is
// "Missing required parameter: tools[0].name".

const tooled = R({
  model: "m",
  messages: [{ role: "user", content: "weather?" }],
  tools: [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Look up weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    },
  ],
  tool_choice: { type: "function", function: { name: "get_weather" } },
});
check("tools are flattened", tooled.tools?.[0]?.name === "get_weather", JSON.stringify(tooled.tools?.[0]).slice(0, 80));
check("the nested function object is gone", tooled.tools?.[0]?.function === undefined);
check("tool parameters survive", tooled.tools?.[0]?.parameters?.properties?.city?.type === "string");
check("tool_choice is flattened", tooled.tool_choice?.name === "get_weather" && tooled.tool_choice?.type === "function", JSON.stringify(tooled.tool_choice));
check("a string tool_choice passes through", R({ model: "m", messages: [], tool_choice: "required" }).tool_choice === "required");

// A tool with no schema still has to declare one, or the endpoint refuses it.
const bareTool = R({
  model: "m",
  messages: [],
  tools: [{ type: "function", function: { name: "noop" } }],
});
check("a schemaless tool gets an empty object schema", bareTool.tools[0].parameters?.type === "object", JSON.stringify(bareTool.tools[0]));

// ── Codex's own tool shapes ───────────────────────────────────────────────
/**
 * Codex declares nothing like a flat function list. From its Rust source
 * (`codex-rs/tools/src/responses_api.rs`) the wire types are `function`,
 * `custom` (freeform, with a grammar instead of a schema) and `namespace` (a
 * wrapper), and it delivers a second batch as `additional_tools` input items.
 * Filtering to `type === "function"` discarded all of the rest, and the request
 * then went out with a `tool_choice` and an empty tool list — refused outright
 * with "A tool_choice was set on the request but no tools were specified".
 */
const CODEX_TOOLS = [
  { type: "function", name: "wait", description: "Wait for a command",
    parameters: { type: "object", properties: { cell_id: { type: "string" } } } },
  { type: "custom", name: "apply_patch", description: "The apply_patch tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
    format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } },
];

/**
 * Inbound Responses parsing is `fromResponsesRequest` — not the `R` helper,
 * which translates from *chat* shape and so never looks at these fields.
 * `C` is the canonical request; `CX` is what a chat-dialect provider receives.
 */
const C = (body: any) => fromResponsesRequest(body);
const CX = (body: any) => toOpenAI(fromResponsesRequest(body));

const codexTools = CX({ model: "m", input: "hi", tools: CODEX_TOOLS, tool_choice: "auto" });
check("a custom (freeform) tool survives", codexTools.tools?.some((t: any) => t.function.name === "apply_patch"), JSON.stringify(codexTools.tools?.map((t: any) => t.function.name)));
check(
  "with a single freeform input argument",
  JSON.stringify(codexTools.tools?.find((t: any) => t.function.name === "apply_patch")?.function.parameters) ===
    JSON.stringify({ type: "object", properties: { input: { type: "string" } }, required: ["input"] }),
  JSON.stringify(codexTools.tools?.find((t: any) => t.function.name === "apply_patch")?.function.parameters)
);
check("the ordinary function tool is kept too", codexTools.tools?.some((t: any) => t.function.name === "wait"));
check("so a choice still has tools to choose from", codexTools.tool_choice === "auto");

// A namespace wrapper is flattened to `ns__child`, the same qualification
// CLIProxyAPI applies before handing tools to a chat dialect.
const namespaced = CX({
  model: "m", input: "hi",
  tools: [{ type: "namespace", name: "functions", tools: [
    { type: "custom", name: "exec" },
    { type: "function", name: "wait", parameters: { type: "object", properties: {} } },
  ] }],
  tool_choice: "auto",
});
check("namespace children are flattened", namespaced.tools?.map((t: any) => t.function.name).join(",") === "functions__exec,functions__wait", JSON.stringify(namespaced.tools?.map((t: any) => t.function.name)));

// A choice names the tool the way the client declared it, so it has to be
// resolved onto the qualified name that actually went upstream.
const namespaceChoice = CX({ model: "m", input: "hi",
  tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec" }] }],
  tool_choice: { type: "function", name: "exec" } });
check("a choice is resolved to the qualified name", namespaceChoice.tool_choice?.function?.name === "functions__exec", JSON.stringify(namespaceChoice.tool_choice));

// Codex Desktop delivers a second batch through the input array — the same field
// twice in one literal, once as the string form and once as the array form.
const additional = CX({ model: "m", input: [
  { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
  { type: "additional_tools", tools: [{ type: "custom", name: "exec" }] },
] } as any);
check("additional_tools items are collected", additional.tools?.some((t: any) => t.function.name === "exec"), JSON.stringify(additional.tools?.map((t: any) => t.function.name)));

/**
 * An `input` item with no `type` is a message, not a malformed one.
 *
 * OpenAI's `EasyInputMessage` makes `type` optional, so `{role:"user",
 * content:"hi"}` is a valid entry — and it is what a plain chat-shaped client
 * sends. Requiring the field dropped every such item, leaving `messages` empty
 * and the request answered with "'messages' must be a non-empty array": an error
 * naming a field the caller never sent, about a well-formed request.
 */
const untypedInput = CX({ model: "m", input: [{ role: "user", content: "hello" }] });
check(
  "an input message with no type is still read",
  untypedInput.messages?.length === 1 && untypedInput.messages[0].content === "hello",
  JSON.stringify(untypedInput.messages)
);
const untypedArray = CX({ model: "m", input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }] });
check(
  "and its content parts are parsed",
  untypedArray.messages?.[0]?.content === "hello",
  JSON.stringify(untypedArray.messages)
);
// A role the dialect does not know is still a user turn rather than a dropped one.
const untypedRole = CX({ model: "m", input: [{ role: "developer", content: "be terse" }] });
check("an unknown role falls back to user", untypedRole.messages?.[0]?.role === "user", JSON.stringify(untypedRole.messages));

/**
 * The reported failure, in its two halves. A choice with nothing to choose from
 * is refused by the upstream, so it must not be sent; and a request that
 * declares no tools must not invent one.
 */
const orphanChoice = CX({ model: "m", input: "hi", tool_choice: "auto" });
check("a choice with no tools is dropped", orphanChoice.tool_choice === undefined, JSON.stringify(orphanChoice.tool_choice));
check("and no tools field is fabricated", orphanChoice.tools === undefined, JSON.stringify(orphanChoice.tools));
const emptyTools = CX({ model: "m", input: "hi", tools: [], tool_choice: "auto" });
check("an empty tools array is treated as none", emptyTools.tools === undefined && emptyTools.tool_choice === undefined);
// Tools whose declarations are all unusable must not leave a dangling choice.
const unusable = CX({ model: "m", input: "hi", tools: [{ type: "web_search" }], tool_choice: "auto" });
check("an unrecognised tool type leaves no dangling choice", unusable.tool_choice === undefined, JSON.stringify(unusable.tool_choice));

// The identities have to survive to the response layer, which is what shapes
// the reply — they are carried on the canonical request for exactly that.
check(
  "the declaration identities are carried",
  C({ model: "m", input: "hi", tools: CODEX_TOOLS }).toolIdentities?.length === 2,
  JSON.stringify(C({ model: "m", input: "hi", tools: CODEX_TOOLS }).toolIdentities)
);
check("and say which tool was freeform", C({ model: "m", input: "hi", tools: CODEX_TOOLS }).toolIdentities?.find((i) => i.localName === "apply_patch")?.custom === true);

// ── The reply, which depends on how the tool was declared ─────────────────
const { toResponsesResponse, toResponsesCallItem } = await import("../src/translate/responses.js");

const IDENT = [
  { wireName: "functions__exec", localName: "exec", namespace: "functions", custom: true },
  { wireName: "wait", localName: "wait", custom: false },
];

const customCall = toResponsesCallItem(
  { id: "call_1", function: { name: "functions__exec", arguments: JSON.stringify({ input: "text(\"hi\");" }) } },
  IDENT as any
);
check("a freeform call comes back as custom_tool_call", customCall.type === "custom_tool_call", customCall.type);
check("with the namespace restored", customCall.namespace === "functions" && customCall.name === "exec", JSON.stringify(customCall));
check("and its payload unwrapped to a raw string", customCall.input === "text(\"hi\");", JSON.stringify(customCall.input));
check("with no JSON arguments left on it", customCall.arguments === undefined);

const plainCall = toResponsesCallItem({ id: "call_2", function: { name: "wait", arguments: "{\"cell_id\":\"1\"}" } }, IDENT as any);
check("an ordinary call stays a function_call", plainCall.type === "function_call" && plainCall.name === "wait", JSON.stringify(plainCall));
check("with its arguments intact", plainCall.arguments === "{\"cell_id\":\"1\"}");

// A call for a tool this request never declared is reported as-is rather than
// guessed at — reshaping a hallucinated call would hide it from the client.
const unknownCall = toResponsesCallItem({ id: "call_3", function: { name: "mystery", arguments: "{}" } }, IDENT as any);
check("an undeclared call is passed through", unknownCall.type === "function_call" && unknownCall.name === "mystery", JSON.stringify(unknownCall));

const noIdentities = toResponsesCallItem({ id: "call_4", function: { name: "exec", arguments: "{}" } }, undefined);
check("with no declarations everything is a function_call", noIdentities.type === "function_call", noIdentities.type);

// A model that already answered in freeform has nothing to unwrap.
check(
  "a bare string payload is not destroyed",
  toResponsesCallItem({ id: "c", function: { name: "functions__exec", arguments: "*** Begin Patch" } }, IDENT as any).input === "*** Begin Patch"
);

/**
 * A full tool round trip. The assistant's own call and the result are separate
 * top-level items keyed by call_id — not content of a message, and not a
 * `role:"tool"` turn, both of which are rejected.
 */
const roundTrip = R({
  model: "m",
  messages: [
    { role: "user", content: "weather?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_abc", type: "function", function: { name: "get_weather", arguments: '{"city":"Hanoi"}' } },
      ],
    },
    { role: "tool", tool_call_id: "call_abc", content: "31C" },
  ],
});
const callItem = roundTrip.input.find((i: any) => i.type === "function_call");
const outputItem = roundTrip.input.find((i: any) => i.type === "function_call_output");
check("the assistant's call becomes a function_call item", !!callItem, JSON.stringify(roundTrip.input).slice(0, 140));
check("the call carries call_id, name and arguments", callItem?.call_id === "call_abc" && callItem?.name === "get_weather" && callItem?.arguments === '{"city":"Hanoi"}');
check("the tool result becomes a function_call_output item", outputItem?.call_id === "call_abc" && outputItem?.output === "31C", JSON.stringify(outputItem));
check("no tool role reaches input", roundTrip.input.every((i: any) => i.role !== "tool"));
check("the call precedes its output", roundTrip.input.indexOf(callItem) < roundTrip.input.indexOf(outputItem));
// An assistant turn with no text must not become an empty content array, which
// is itself a validation error.
check(
  "a content-free assistant turn emits no message item",
  !roundTrip.input.some((i: any) => i.type === "message" && i.role === "assistant"),
  JSON.stringify(roundTrip.input.filter((i: any) => i.role === "assistant"))
);

// A custom_tool_call in the history (Codex's apply_patch/exec) must survive the
// inbound parse: dropping it left the model unaware it had called the tool — so
// it called again every turn (the "loops forever" report) — and orphaned the
// function_call_output that answered it, a 400 on a strict backend.
const customReplay = fromResponsesRequest({
  model: "cdx/x",
  input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "patch it" }] },
    { type: "custom_tool_call", call_id: "call_p1", name: "apply_patch", input: "*** Begin Patch\n+hi\n*** End Patch" },
    { type: "function_call_output", call_id: "call_p1", output: "applied" },
  ],
  tools: [{ type: "custom", name: "apply_patch", description: "apply a patch" }],
});
const replayedCall = customReplay.messages.find((m: any) => m.toolCalls)?.toolCalls?.[0];
check("a custom_tool_call in history is kept as an assistant tool call", !!replayedCall, JSON.stringify(customReplay.messages.map((m: any) => m.role)));
check("its raw input is wrapped as the {input} argument the tool was flattened to", replayedCall?.function?.arguments === JSON.stringify({ input: "*** Begin Patch\n+hi\n*** End Patch" }), replayedCall?.function?.arguments);
check("the call id is carried so its output has a matching call", replayedCall?.id === "call_p1", replayedCall?.id);
// The output still parses to a tool result keyed by the same id, so the pair is
// intact end to end.
const replayOut = toOpenAI(customReplay).messages.find((m: any) => m.role === "tool");
check("the function_call_output still lands as a matching tool result", replayOut?.tool_call_id === "call_p1", JSON.stringify(replayOut));

// The freeform result twin: Codex answers a custom_tool_call with a
// custom_tool_call_output, not a function_call_output. Dropping it left the
// call with no result — a downstream backend (Gemini) fills the gap with "{}",
// which is the "every exec call returns {}" report. It must parse to the same
// tool message the function variant does.
const customOutReplay = fromResponsesRequest({
  model: "cdx/x",
  input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "run it" }] },
    { type: "custom_tool_call", call_id: "call_e1", name: "exec", input: "ls -la" },
    { type: "custom_tool_call_output", call_id: "call_e1", output: "total 0\ndrwxr-xr-x" },
  ],
  tools: [{ type: "custom", name: "exec", description: "run a shell command" }],
});
const customOut = customOutReplay.messages.find((m: any) => m.role === "tool");
check("a custom_tool_call_output parses to a tool result", !!customOut, JSON.stringify(customOutReplay.messages.map((m: any) => m.role)));
check("keyed by the same call_id as the call it answers", customOut?.toolCallId === "call_e1", customOut?.toolCallId);
check("carrying the tool's output verbatim", customOut?.content === "total 0\ndrwxr-xr-x", String(customOut?.content));

// A namespaced function_call echoed back as local-name + namespace must be
// re-qualified to the wire name the upstream was given, or it points at a tool
// that was never declared.
const nsReplay = fromResponsesRequest({
  model: "cdx/x",
  input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "run" }] },
    { type: "function_call", call_id: "call_n1", name: "exec", namespace: "functions", arguments: '{"cmd":"ls"}' },
    { type: "function_call_output", call_id: "call_n1", output: "ok" },
  ],
  tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "exec", parameters: { type: "object", properties: { cmd: { type: "string" } } } }] }],
});
const nsCall = nsReplay.messages.find((m: any) => m.toolCalls)?.toolCalls?.[0];
check("a namespaced replayed call is re-qualified to its wire name", nsCall?.function?.name === "functions__exec", nsCall?.function?.name);

// ────────────────────────────────────────────────────────────────────────────────
// 3. Parameters this endpoint validates
// ────────────────────────────────────────────────────────────────────────────────
// Unlike chat completions, /responses answers 400 for unknown parameters — so
// the passthrough bag cannot be forwarded wholesale the way toOpenAI does it.

const noisy = R({
  model: "m",
  messages: [{ role: "user", content: "x" }],
  seed: 42,
  n: 2,
  stop: ["\n"],
  logprobs: true,
  logit_bias: { 1: 1 },
  presence_penalty: 0.5,
  frequency_penalty: 0.5,
  stream_options: { include_usage: true },
  // These it does accept.
  parallel_tool_calls: false,
  prompt_cache_key: "k1",
  metadata: { a: "b" },
  truncation: "auto",
  user: "u-1",
});
for (const dropped of ["seed", "n", "stop", "logprobs", "logit_bias", "presence_penalty", "frequency_penalty", "stream_options"]) {
  check(`${dropped} is not forwarded`, noisy[dropped] === undefined, JSON.stringify(noisy[dropped]));
}
for (const kept of ["parallel_tool_calls", "prompt_cache_key", "metadata", "truncation", "user"]) {
  check(`${kept} is forwarded`, noisy[kept] !== undefined);
}

check("response_format becomes text.format", R({ model: "m", messages: [], response_format: { type: "json_object" } }).text?.format?.type === "json_object");
check("response_format itself is not sent", R({ model: "m", messages: [], response_format: { type: "json_object" } }).response_format === undefined);
const schema = R({
  model: "m",
  messages: [],
  response_format: {
    type: "json_schema",
    json_schema: { name: "out", strict: true, schema: { type: "object", properties: {} } },
  },
});
check("a json_schema is hoisted onto the format", schema.text?.format?.name === "out" && schema.text?.format?.schema?.type === "object", JSON.stringify(schema.text));
check("strict survives the hoist", schema.text?.format?.strict === true);
check("reasoning_effort becomes reasoning.effort", R({ model: "m", messages: [], reasoning_effort: "high" }).reasoning?.effort === "high");
check("an explicit reasoning object wins", R({ model: "m", messages: [], reasoning_effort: "low", reasoning: { effort: "high", summary: "auto" } }).reasoning?.summary === "auto");
check("max_completion_tokens is accepted as the cap", R({ model: "m", messages: [], max_completion_tokens: 55 }).max_output_tokens === 55);

/**
 * A router forwarding someone else's conversation must not opt them into
 * server-side retention. `store:false` is also what the real Codex client sends.
 */
check("store defaults to false", noisy.store === false);
check("an explicit store wins", R({ model: "m", messages: [], store: true }).store === true);

// An image part goes in the same slot as text, under a different type.
const withImage = R({
  model: "m",
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "what is this" },
        { type: "image_url", image_url: { url: "https://example.com/a.png", detail: "low" } },
      ],
    },
  ],
});
check("an image part becomes input_image", withImage.input[0].content[1]?.type === "input_image", JSON.stringify(withImage.input[0].content));
check("the image url is a plain string", withImage.input[0].content[1]?.image_url === "https://example.com/a.png");

// ────────────────────────────────────────────────────────────────────────────────
// 4. Response mapping
// ────────────────────────────────────────────────────────────────────────────────
// The reply has `output`, not `choices`. Passing it through — which is what
// happened — leaves a client reading choices[0] with nothing at all.

const completed = {
  id: "resp_1",
  object: "response",
  created_at: 1730000000,
  model: "gpt-5-codex",
  status: "completed",
  output: [
    { type: "reasoning", summary: [{ type: "summary_text", text: "thinking about it" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello there" }] },
  ],
  usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
};

const chat = translateResponse(completed, "openai-responses");
check("the reply becomes a chat.completion", chat.object === "chat.completion", String(chat.object));
check("output_text becomes message content", chat.choices?.[0]?.message?.content === "Hello there", JSON.stringify(chat.choices?.[0]).slice(0, 100));
check("the response id survives", chat.id === "resp_1");
check("the model survives", chat.model === "gpt-5-codex");
check("created_at becomes created", chat.created === 1730000000);
check("a reasoning summary is surfaced", chat.choices[0].message.reasoning_content === "thinking about it", String(chat.choices[0].message.reasoning_content));
check("usage is remapped to prompt/completion", chat.usage?.prompt_tokens === 11 && chat.usage?.completion_tokens === 7, JSON.stringify(chat.usage));
check("finish_reason is stop", chat.choices[0].finish_reason === "stop");

/**
 * The token counters are named differently between the two dialects, and the
 * dispatcher picks the reader for the format it was told about.
 *
 * Both readers now understand both spellings, so asking the wrong one still
 * yields the right numbers rather than zero. That matters because a format is
 * not always reported accurately end to end: a compatible endpoint can relay a
 * non-OpenAI backend's counts under the Anthropic names on an OpenAI-shaped
 * reply, and the counts were being dropped.
 */
const usage = parseUsage(completed, "openai-responses");
check("usage parses through the dispatcher", usage.promptTokens === 11 && usage.completionTokens === 7, JSON.stringify(usage));
check(
  "and the chat reader also finds them under the other spelling",
  parseUsage(completed, "openai").promptTokens === 11 && parseUsage(completed, "openai").completionTokens === 7,
  JSON.stringify(parseUsage(completed, "openai"))
);

const toolReply = fromResponses({
  id: "resp_2",
  output: [
    { type: "function_call", id: "fc_1", call_id: "call_xyz", name: "get_weather", arguments: '{"city":"Hue"}' },
  ],
  usage: { input_tokens: 3, output_tokens: 4 },
});
check("a function_call becomes tool_calls", toolReply.choices[0].message.tool_calls?.[0]?.function?.name === "get_weather", JSON.stringify(toolReply.choices[0].message));
check("tool_calls carries call_id, not the item id", toolReply.choices[0].message.tool_calls[0].id === "call_xyz");
check("a tool reply finishes as tool_calls", toolReply.choices[0].finish_reason === "tool_calls");
check("a tool-only reply has null content", toolReply.choices[0].message.content === null);

const truncated = fromResponses({
  id: "r",
  status: "incomplete",
  incomplete_details: { reason: "max_output_tokens" },
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "cut" }] }],
  usage: { input_tokens: 1, output_tokens: 2 },
});
check("a truncated reply finishes as length", truncated.choices[0].finish_reason === "length", truncated.choices[0].finish_reason);

const refused = fromResponses({
  output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I cannot" }] }],
});
check("a refusal is surfaced", refused.choices[0].message.refusal === "I cannot", JSON.stringify(refused.choices[0].message));

// Codex declares exec/apply_patch as `custom` tools and returns their calls as
// `custom_tool_call` items whose payload is a raw `input` string, not
// `arguments`. The non-streaming parser used to match only `function_call`, so
// an assembled (non-streamed) Codex reply dropped the call and the agent looped.
const customCallReply = fromResponses({
  id: "resp_c",
  output: [
    { type: "custom_tool_call", id: "ctc_1", call_id: "call_patch", name: "apply_patch", input: "*** Begin Patch\n..." },
  ],
  usage: { input_tokens: 2, output_tokens: 3 },
});
check("a custom_tool_call becomes a tool call", customCallReply.choices[0].message.tool_calls?.[0]?.function?.name === "apply_patch", JSON.stringify(customCallReply.choices[0].message));
check("its raw input is flattened to {input}", JSON.parse(customCallReply.choices[0].message.tool_calls[0].function.arguments).input === "*** Begin Patch\n...");
check("and it carries call_id, not the item id", customCallReply.choices[0].message.tool_calls[0].id === "call_patch");
check("a custom-tool-only reply finishes as tool_calls", customCallReply.choices[0].finish_reason === "tool_calls");

// The same object also arrives wrapped inside a terminal stream event.
check("a wrapped response object is unwrapped", fromResponses({ response: completed }).choices[0].message.content === "Hello there");
check("wrapped usage is read too", parseResponsesUsage({ response: completed }).promptTokens === 11);

// Degenerate replies must not throw — the translator sits in front of everything.
for (const [label, body] of [
  ["an empty object", {}],
  ["no output", { id: "x" }],
  ["output not an array", { output: "oops" }],
  ["a null item", { output: [null] }],
  ["an unknown item type", { output: [{ type: "web_search_call" }] }],
  ["null", null],
] as Array<[string, any]>) {
  let ok = true;
  try {
    fromResponses(body);
    parseResponsesUsage(body);
  } catch (e: any) {
    ok = false;
    console.log(`      ${e.message}`);
  }
  check(`${label} survives mapping`, ok);
}

// ────────────────────────────────────────────────────────────────────────────────
// 5. Streaming
// ────────────────────────────────────────────────────────────────────────────────
// Responses streams typed events. Forwarding them verbatim produced a stream
// that parsed as SSE and contained no content whatsoever.

function sse(events: any[]): Response {
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** Plain `data:` frames, which is how a chat-dialect upstream streams. */
function chatSse(chunks: any[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function collect(response: Response): Promise<{ text: string; usage: any }> {
  const transformer = getStreamTransformer("openai-responses");
  let usage: any = null;
  let text = "";
  for await (const chunk of transformer(response, (u) => (usage = u))) text += chunk;
  return { text, usage };
}

const textStream = await collect(
  sse([
    { type: "response.created", response: { id: "resp_s", model: "gpt-5-codex" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "reasoning" } },
    { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "hmm" },
    { type: "response.output_item.added", output_index: 1, item: { type: "message", role: "assistant" } },
    { type: "response.output_text.delta", output_index: 1, delta: "Hel" },
    { type: "response.output_text.delta", output_index: 1, delta: "lo" },
    { type: "response.completed", response: { id: "resp_s", model: "gpt-5-codex", usage: { input_tokens: 9, output_tokens: 2 } } },
  ])
);

check("the stream is chat.completion.chunk shaped", textStream.text.includes('"object":"chat.completion.chunk"'));
check("no raw response.* event leaks through", !textStream.text.includes("response.output_text.delta"), textStream.text.slice(0, 80));
check("the stream ends with [DONE]", textStream.text.trimEnd().endsWith("data: [DONE]"));
check("streamed usage reaches the sink", textStream.usage?.promptTokens === 9 && textStream.usage?.completionTokens === 2, JSON.stringify(textStream.usage));

/**
 * A freeform call streams to an OpenAI client as an ordinary tool call.
 *
 * Grok and Codex declare their own tools as `custom_tool_call` items, whose
 * payload arrives as `custom_tool_call_input.delta` rather than
 * `function_call_arguments.delta`. Only the latter was recognised, so a call in
 * this shape produced no `tool_calls` chunk at all: the client saw a turn that
 * ended with nothing to act on, and an agent — with no result to work from —
 * would call the same tool again, and again, until its turn limit ran out.
 */
const customCallStream = await collect(
  sse([
    { type: "response.created", response: { id: "resp_c", model: "grok-4.6" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "shell", status: "in_progress", input: "" },
    },
    { type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_1", delta: '{"cmd":"ls' },
    { type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_1", delta: '"}' },
    { type: "response.completed", response: { id: "resp_c", model: "grok-4.6", usage: { input_tokens: 5, output_tokens: 3 } } },
  ])
);

const customCallChunks = customCallStream.text
  .split("\n")
  .filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
  .map((l) => JSON.parse(l.slice(5).trim()))
  .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);

check("a custom_tool_call reaches the client as a tool call", customCallChunks.length > 0, `chunks: ${customCallChunks.length}`);
check(
  "the call is announced with its name",
  customCallChunks.some((c) => c.function?.name === "shell"),
  JSON.stringify(customCallChunks)
);
check(
  "its freeform payload streams as arguments",
  customCallChunks.map((c) => c.function?.arguments ?? "").join("") === '{"cmd":"ls"}',
  JSON.stringify(customCallChunks.map((c) => c.function?.arguments))
);
check(
  "and the turn finishes as a tool call",
  customCallStream.text.includes('"finish_reason":"tool_calls"'),
  customCallStream.text.slice(-160)
);

/**
 * An upstream failure must not be dressed up as a finished answer.
 *
 * `response.failed` used to be appended to the assistant's text as
 * `\n[error] …` and closed with `finish_reason: "stop"`. A client cannot tell
 * that apart from a genuinely short reply — which is exactly what a "the answer
 * stopped halfway" report looks like from the outside — and the non-streaming
 * path folded it into a successful completion, so fallback never tried the next
 * target either.
 */
const failedMidStream = await collect(
  sse([
    { type: "response.created", response: { id: "resp_f", model: "grok-4.6" } },
    { type: "response.output_text.delta", output_index: 0, delta: "I will look at the repo" },
    { type: "response.failed", response: { id: "resp_f", error: { message: "upstream exploded" } } },
  ])
);

check("a failed stream does not append the error to the answer", !failedMidStream.text.includes("[error]"), failedMidStream.text);
check(
  "the error is reported as a stream error instead",
  failedMidStream.text.includes('"error":{"message":"upstream exploded"'),
  failedMidStream.text.slice(-220)
);

let assembleThrew = "";
try {
  await assembleCompletion(
    getStreamTransformer("openai-responses")(
      sse([
        { type: "response.created", response: { id: "resp_f2", model: "grok-4.6" } },
        { type: "response.output_text.delta", output_index: 0, delta: "partial" },
        { type: "response.failed", response: { id: "resp_f2", error: { message: "upstream exploded" } } },
      ])
    )
  );
} catch (error: any) {
  assembleThrew = error.message;
}
check(
  "folding a failed stream back throws, so fallback can advance",
  assembleThrew === "upstream exploded",
  assembleThrew || "(no throw)"
);

/**
 * The freeform half of the streaming path, which Codex cannot use otherwise.
 *
 * A `custom` tool has to come back as a `custom_tool_call` finished by a
 * `custom_tool_call_input.*` event stream carrying a raw string. Sending the
 * `function_call_arguments.*` pair instead leaves Codex waiting on payload
 * events that never arrive, and the call hangs with no text and no result —
 * which is what a streamed tool call did before this.
 */
/**
 * `transformOpenAIToResponsesStream` reads *chat* chunks — the strategy layer
 * normalises every upstream to them — so the fixture is `choices[].delta`, not
 * `response.*` events.
 */
const chatChunk = (delta: any, finishReason: string | null = null) => ({
  id: "c1",
  object: "chat.completion.chunk",
  model: "m",
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});

const customStream = await (async () => {
  // The payload a freeform tool receives: a raw string, not JSON.
  const partOne = '{"input":"text(';
  const partTwo = '\\"hi\\");"}';
  const response = chatSse([
    chatChunk({ tool_calls: [{ index: 0, id: "call_x", function: { name: "functions__exec", arguments: partOne } }] }),
    chatChunk({ tool_calls: [{ index: 0, function: { arguments: partTwo } }] }, "tool_calls"),
  ]);
  let text = "";
  for await (const event of transformOpenAIToResponsesStream(response, "m", IDENT as any)) text += event;
  return text;
})();

check("a freeform call opens as custom_tool_call", customStream.includes('"type":"custom_tool_call"'), customStream.slice(0, 200));
check("with the namespace restored on the item", customStream.includes('"namespace":"functions"'));

/**
 * Every call has to be closed with `response.output_item.done`, and this is the
 * assertion that matters most: Codex's own SSE parser
 * (`codex-rs/codex-api/src/sse/responses.rs`) learns about a call *only* from
 * that event — it reads the item out of it and nothing else. The
 * `custom_tool_call_input.done` event it also sends is in Codex's "unhandled"
 * list, so emitting the payload without closing the item delivers a call the
 * client never sees: the turn's text is shown and then the turn just ends.
 */
const doneEvents = customStream
  .split("\n")
  .filter((l) => l.startsWith("data: ") && l.includes('"response.output_item.done"'))
  .map((l) => JSON.parse(l.slice(6)));
check("the call is closed with output_item.done", doneEvents.length === 1, `${doneEvents.length} done event(s)`);
check(
  "and that item carries the whole call",
  doneEvents[0]?.item?.type === "custom_tool_call" &&
    doneEvents[0]?.item?.input === 'text("hi");' &&
    doneEvents[0]?.item?.name === "exec",
  JSON.stringify(doneEvents[0]?.item)
);
// The index has to agree with the one the item was announced under, or a
// client that pairs added/done by index drops the close.
const addedIndex = customStream
  .split("\n")
  .filter((l) => l.startsWith("data: ") && l.includes('"response.output_item.added"'))
  .map((l) => JSON.parse(l.slice(6)).output_index)[0];
check("its index matches the added event", doneEvents[0]?.output_index === addedIndex, `${doneEvents[0]?.output_index} vs ${addedIndex}`);
check(
  "and its payload streamed as freeform input",
  customStream.includes("response.custom_tool_call_input.delta") && customStream.includes("response.custom_tool_call_input.done")
);
check("not as function-call arguments", !customStream.includes("response.function_call_arguments."), customStream.slice(0, 300));
// The completed item in response.completed must carry the unwrapped payload.
const completedEvents = customStream
  .split("\n")
  .filter((l) => l.startsWith("data: ") && l.includes('"response.completed"'))
  .map((l) => JSON.parse(l.slice(6)));
check(
  "the completed response carries the raw input",
  completedEvents[0]?.response?.output?.[0]?.input === 'text("hi");',
  JSON.stringify(completedEvents[0]?.response?.output?.[0])
);
check("and it is typed as a custom_tool_call", completedEvents[0]?.response?.output?.[0]?.type === "custom_tool_call");

// An ordinary tool still streams as arguments, so the branch is not sticky.
const plainStream = await (async () => {
  const response = chatSse([
    chatChunk({ tool_calls: [{ index: 0, id: "call_y", function: { name: "wait", arguments: '{"cell_id":"1"}' } }] }, "tool_calls"),
  ]);
  let text = "";
  for await (const chunk of transformOpenAIToResponsesStream(response, "m", IDENT as any)) text += chunk;
  return text;
})();
check("an ordinary call still streams arguments", plainStream.includes("response.function_call_arguments.delta"), plainStream.slice(0, 200));
check("and never claims to be custom", !plainStream.includes("custom_tool_call"));
check("it is closed with output_item.done too", plainStream.includes('"response.output_item.done"') && plainStream.includes('"type":"function_call"'));
check("and carries its arguments as a JSON string", plainStream.includes('"arguments":"{\\"cell_id\\":\\"1\\"}"') || plainStream.includes('\\"cell_id\\"'));

const assembled = await assembleCompletion(
  (async function* () {
    yield textStream.text;
  })()
);
check("the streamed text reassembles", assembled.choices[0].message.content === "Hello", String(assembled.choices[0].message.content));
check("the streamed reasoning reassembles", assembled.choices[0].message.reasoning_content === "hmm", String(assembled.choices[0].message.reasoning_content));
check("the reassembled reply finishes as stop", assembled.choices[0].finish_reason === "stop");
check("the model survives reassembly", assembled.model === "gpt-5-codex", String(assembled.model));
// A client grouping deltas by id needs one id for the whole response.
const ids = new Set(
  textStream.text
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)).id)
);
check("every chunk shares one id", ids.size === 1, `${ids.size} distinct id(s)`);
check("a role opener is emitted", textStream.text.includes('"role":"assistant"'));

/**
 * A streamed tool call. The name and id arrive once on the item; only the
 * arguments stream. A client that never gets the name cannot dispatch the call
 * however complete the arguments are.
 */
const toolStream = await collect(
  sse([
    { type: "response.output_item.added", output_index: 0, item: { type: "reasoning" } },
    { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "call_1", name: "get_weather" } },
    { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"ci' },
    { type: "response.function_call_arguments.delta", output_index: 1, delta: 'ty":"Hue"}' },
    { type: "response.completed", response: { usage: { input_tokens: 4, output_tokens: 5 } } },
  ])
);
const toolAssembled = await assembleCompletion(
  (async function* () {
    yield toolStream.text;
  })()
);
const streamedCall = toolAssembled.choices[0].message.tool_calls?.[0];
check("a streamed tool call keeps its name", streamedCall?.function?.name === "get_weather", JSON.stringify(streamedCall));
// The id is brouter's own (see verify-stream, which pairs the minted id with
// the one the events carried); this stream is in Responses shape, so its
// upstream call_id is kept as the suffix.
check(
  "a streamed tool call is given brouter's own id",
  typeof streamedCall?.id === "string" && streamedCall.id.startsWith("toolu_br"),
  String(streamedCall?.id)
);
/**
 * The id is brouter's own, not the upstream's, and the same one the events
 * carried.
 *
 * A provider numbering its calls positionally per turn reuses `call-0-0` for a
 * different tool on the next one; passing that through made two calls share an
 * id in a single conversation, so a result attached to the wrong call and the
 * model re-issued it forever. The stream and the assembly must agree on the
 * minted value or replay breaks.
 */
check("streamed arguments concatenate in order", streamedCall?.function?.arguments === '{"city":"Hue"}', String(streamedCall?.function?.arguments));
check("a streamed tool call finishes as tool_calls", toolAssembled.choices[0].finish_reason === "tool_calls");
/**
 * Responses numbers every output item in one sequence — reasoning included — so
 * forwarding the raw index would leave tool_calls[0] permanently empty and the
 * real call at index 1.
 */
check("the tool index is renumbered from zero", streamedCall !== undefined && toolAssembled.choices[0].message.tool_calls.length === 1, JSON.stringify(toolAssembled.choices[0].message.tool_calls));

const truncatedStream = await collect(
  sse([
    { type: "response.output_text.delta", delta: "cut" },
    { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 1, output_tokens: 1 } } },
  ])
);
check("a truncated stream reports length", truncatedStream.text.includes('"finish_reason":"length"'), truncatedStream.text.slice(-120));

const failedStream = await collect(
  sse([
    { type: "response.output_text.delta", delta: "partial" },
    { type: "response.failed", response: { error: { message: "upstream exploded" } } },
  ])
);
check("a failed stream surfaces the error", failedStream.text.includes("upstream exploded"), failedStream.text.slice(-140));
check("a failed stream still terminates", failedStream.text.trimEnd().endsWith("data: [DONE]"));

// A stream that just stops must still close the response cleanly.
const abrupt = await collect(sse([{ type: "response.output_text.delta", delta: "hi" }]));
check("an abrupt stream still ends with a finish_reason", abrupt.text.includes('"finish_reason":"stop"'));
check("an abrupt stream still ends with [DONE]", abrupt.text.trimEnd().endsWith("data: [DONE]"));

// Nothing at all in, no crash out.
const empty = await collect(new Response("", { headers: { "content-type": "text/event-stream" } }));
check("an empty stream produces a terminating chunk", empty.text.includes('"finish_reason":"stop"') && empty.text.includes("[DONE]"));

// ────────────────────────────────────────────────────────────────────────────────
// 6. assembleCompletion on ordinary OpenAI chunks
// ────────────────────────────────────────────────────────────────────────────────
// It also serves any other upstream that only speaks SSE, so it must handle
// frames split across arbitrary byte boundaries — which is what
// passOpenAIStream yields.

const split = await assembleCompletion(
  (async function* () {
    yield 'data: {"id":"c1","model":"m","choices":[{"delta":{"role":"assistant","content":"He';
    yield 'l"},"index":0}]}\n\ndata: {"id":"c1","choices":[{"delta":{"content":"lo"},"index":0,"finish_reason":"stop"}]}\n\n';
    yield 'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n';
  })()
);
check("a frame split across chunks reassembles", split.choices[0].message.content === "Hello", String(split.choices[0].message.content));
check("reassembly picks up the usage chunk", split.usage?.prompt_tokens === 2, JSON.stringify(split.usage));
check("reassembly keeps the finish reason", split.choices[0].finish_reason === "stop");
check("reassembly of nothing still yields a completion", (await assembleCompletion((async function* () {})())).object === "chat.completion");

// ────────────────────────────────────────────────────────────────────────────────
// 7. The codex executor
// ────────────────────────────────────────────────────────────────────────────────
// The account id is a claim inside the token, not a field in the token response.
// Without the header the backend answers 401 on every request.

const codex = getExecutor("codex");
check("codex resolves to the specialised executor", codex.constructor.name === "CodexExecutor", codex.constructor.name);
check("codex reports the responses format", codex.getFormat() === "openai-responses");
check("codex forces streaming", codex.forcesStream() === true);
check("an ordinary provider does not force streaming", getExecutor("openai").forcesStream() === false);

function jwt(payload: any): string {
  const part = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "none" })}.${part(payload)}.sig`;
}

const idToken = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } });
const headers = codex.buildHeaders({ accessToken: "tok", idToken }, true);
check("the account id is decoded out of the id token", headers["chatgpt-account-id"] === "acct-123", JSON.stringify(headers["chatgpt-account-id"]));
check("the bearer token is still sent", headers.Authorization === "Bearer tok");
check("the registry headers survive", headers.originator === "codex_cli_rs");

const fromAccess = codex.buildHeaders({ accessToken: jwt({ chatgpt_account_id: "acct-flat" }) }, true);
check("a flat claim on the access token is used", fromAccess["chatgpt-account-id"] === "acct-flat", String(fromAccess["chatgpt-account-id"]));

const explicit = codex.buildHeaders(
  { accessToken: "tok", idToken, providerSpecificData: { chatgptAccountId: "acct-stored" } },
  true
);
check("a stored account id wins over the token claim", explicit["chatgpt-account-id"] === "acct-stored");

check("no account id means no header", codex.buildHeaders({ accessToken: "plain-token" }, true)["chatgpt-account-id"] === undefined);
check("a malformed token does not throw", decodeJwtPayload("not-a-jwt") === null);
check("an undefined token does not throw", decodeJwtPayload(undefined) === null);
check("a valid payload decodes", decodeJwtPayload(jwt({ a: 1 }))?.a === 1);

/**
 * The body the backend actually accepts.
 *
 * Every one of these was verified against the live endpoint, and each is a flat
 * 400 on its own: `{"detail":"Store must be set to false"}` when store is absent
 * or true, `{"detail":"Unsupported parameter: session_id"}` when a session id is
 * supplied (which an earlier version of this executor did), and
 * `{"detail":"Unsupported parameter: <name>"}` for each of the rest. They are
 * asserted individually because they fail individually — one survivor is enough
 * to break every request through the connection.
 */
const body = codex.transformRequest(
  "gpt-5.6-luna",
  toResponses(
    fromOpenAI({
      model: "x",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 64,
      temperature: 0.5,
      top_p: 0.9,
      user: "u",
      metadata: { a: "b" },
      service_tier: "auto",
      truncation: "auto",
      max_tool_calls: 4,
      top_logprobs: 0,
      session_id: "leftover",
    } as any)
  ),
  true,
  {}
);
check("store is present and false", body.store === false, String(body.store));
check("no session id is sent", body.session_id === undefined, String(body.session_id));
check("max_output_tokens is dropped", body.max_output_tokens === undefined, String(body.max_output_tokens));
check("temperature is dropped", body.temperature === undefined);
check("top_p is dropped", body.top_p === undefined);
check("user is dropped", body.user === undefined);
check("metadata is dropped", body.metadata === undefined);
check("service_tier is dropped", body.service_tier === undefined);
check("truncation is dropped", body.truncation === undefined);
check("max_tool_calls is dropped", body.max_tool_calls === undefined);
check("top_logprobs is dropped", body.top_logprobs === undefined);
check("the model is set from the target", body.model === "gpt-5.6-luna");
check("stream is set", body.stream === true);
// stream_options is a chat-completions parameter; /responses rejects it.
check("stream_options is not added for responses", body.stream_options === undefined);
// The fields the endpoint does accept have to survive the pruning.
check("the conversation survives", Array.isArray(body.input) && body.input.length === 1, JSON.stringify(body.input));

/**
 * An explicit `store:true` is overridden rather than forwarded.
 *
 * `toResponses` honours a caller's own choice, which is right for every other
 * /responses endpoint; here it is a 400 for the whole request, so not honouring it
 * is the only way to serve the call at all.
 */
const stored = codex.transformRequest(
  "gpt-5.6-luna",
  toResponses(fromOpenAI({ model: "x", messages: [], store: true } as any)),
  true,
  {}
);
check("an explicit store:true is overridden", stored.store === false, String(stored.store));

// ── The catalogue, which is keyed `slug` and gated on a client version ──
{
  const entry = getRegistryEntry("codex")!;
  check("codex advertises a models url", Boolean(PROVIDERS.codex.modelsUrl), String(PROVIDERS.codex.modelsUrl));
  check(
    "the curated list holds no public OpenAI ids",
    entry.models.every((m) => !["gpt-5", "gpt-5-codex", "codex-mini-latest"].includes(m.id)),
    entry.models.map((m) => m.id).join(",")
  );
  check("the curated list leads with a listed model", entry.models[0]?.id === "gpt-5.6-terra", entry.models[0]?.id);
  check(
    "the hidden models are listed but off",
    entry.models.find((m) => m.id === "gpt-reserve")?.enabled === false &&
      entry.models.find((m) => m.id === "codex-auto-review")?.enabled === false
  );
  check(
    "the connection test would not pick a hidden model",
    !["gpt-reserve", "codex-auto-review"].includes(enabledModels(entry.models)[0]?.id ?? ""),
    enabledModels(entry.models)[0]?.id
  );
}

// ────────────────────────────────────────────────────────────────────────────────
// 8. End to end through the router
// ────────────────────────────────────────────────────────────────────────────────
// A fake /responses server that behaves like the real one: SSE only, and a 400
// for a chat-completions body. Before this work every one of these requests hit
// that 400.

function responsesUpstream(): Promise<{ server: Server; port: number; seen: any[] }> {
  const seen: any[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const payload = JSON.parse(raw || "{}");
        seen.push(payload);

        // What the real endpoint does with a chat-completions body.
        if (payload.messages || payload.max_tokens !== undefined || payload.stream === false) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Unsupported parameter", type: "invalid_request_error" } }));
          return;
        }

        /**
         * And what it does with the two fields that broke every codex request:
         * `store` absent or true, and a `session_id` it no longer accepts. Both
         * answer `{"detail": …}` rather than the `{"error":{"message"}}` shape
         * every other provider uses, which is why the executor reads `detail`.
         */
        if (payload.store !== false) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "Store must be set to false" }));
          return;
        }
        if (payload.session_id !== undefined) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "Unsupported parameter: session_id" }));
          return;
        }

        const text = payload.input?.length ? "ROUTED" : "(no input)";
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_e2e", model: payload.model } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: text })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: { id: "resp_e2e", model: payload.model, usage: { input_tokens: 21, output_tokens: 3 } },
          })}\n\n`
        );
        res.end();
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as any).port, seen }));
  });
}

const { server: upstream, port, seen } = await responsesUpstream();

const repos = await import("../src/store/repos.js");
const { executeFallback } = await import("../src/strategies/fallback.js");
const { resolveDirectAll } = await import("../src/strategies/resolve.js");

// A stale fixture from an interrupted run would join the routing pool.
for (const c of repos.getAllConnections()) {
  if (c.label.startsWith("verify-responses")) repos.deleteConnection(c.id);
}

const conn = repos.createConnection({
  provider: "codex",
  label: "verify-responses-e2e",
  authType: "oauth",
  // No expiry and no refresh token, so the OAuth pre-flight leaves it alone.
  credentials: { accessToken: "tok", idToken },
  baseUrl: `http://127.0.0.1:${port}/responses`,
  models: [{ id: "gpt-5-codex", name: "GPT-5 Codex" }],
});

try {
  const targets = resolveDirectAll("codex", "gpt-5-codex").filter((t) => t.connection.id === conn.id);
  check("the codex connection resolves as a target", targets.length === 1, `${targets.length} target(s)`);

  const nonStreaming = await executeFallback(
    targets,
    { model: "gpt-5-codex", messages: [{ role: "user", content: "hi" }], max_tokens: 64 },
    "openai"
  );
  const nonStreamingBody: any = nonStreaming.response ? await nonStreaming.response.json() : null;
  check(
    "a non-streaming client gets a completion",
    nonStreamingBody?.choices?.[0]?.message?.content === "ROUTED",
    JSON.stringify(nonStreamingBody).slice(0, 200)
  );
  check("the reassembled reply is a chat.completion", nonStreamingBody?.object === "chat.completion");
  check("the reassembled reply reports usage", nonStreamingBody?.usage?.prompt_tokens === 21, JSON.stringify(nonStreamingBody?.usage));
  check("the upstream received input, not messages", seen[0]?.input !== undefined && seen[0]?.messages === undefined, Object.keys(seen[0] ?? {}).join(","));
  check("the upstream was asked to stream anyway", seen[0]?.stream === true, String(seen[0]?.stream));
  check("max_tokens was translated, not forwarded", seen[0]?.max_output_tokens === undefined && seen[0]?.max_tokens === undefined, JSON.stringify(seen[0]?.max_output_tokens));
  check("no session id reached the upstream", seen[0]?.session_id === undefined, String(seen[0]?.session_id));
  check("store:false reached the upstream", seen[0]?.store === false, String(seen[0]?.store));

  const streaming = await executeFallback(
    targets,
    { model: "gpt-5-codex", messages: [{ role: "user", content: "hi" }], stream: true },
    "openai"
  );
  const streamedText = streaming.response ? await streaming.response.text() : "";
  check("a streaming client gets chat chunks", streamedText.includes('"object":"chat.completion.chunk"'), streamedText.slice(0, 90));
  check("the streamed content is translated", streamedText.includes("ROUTED"));
  check("no typed responses event reaches the client", !streamedText.includes("response.output_text"));
  check("the streamed reply terminates", streamedText.trimEnd().endsWith("data: [DONE]"));

  // The usage row for a stream is written by the stream's own flush, just after
  // the body closes — give that turn a chance to run before reading it back.
  await new Promise((r) => setTimeout(r, 50));

  // Before the usage mapping every one of these rows said zero tokens.
  const logged = repos.getUsageLogs(100).filter((l) => l.connectionId === conn.id);
  check("both codex requests were logged", logged.length >= 2, `${logged.length} row(s)`);
  check("logged usage is not zero", logged.length > 0 && logged.every((l) => l.promptTokens === 21), logged.map((l) => l.promptTokens).join(",") || "no rows");
  check("logged requests succeeded", logged.every((l) => l.status === 200), logged.map((l) => l.status).join(","));
} finally {
  repos.deleteConnection(conn.id);
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
}

/**
 * ── reasoning items are replayed ──
 *
 * A Codex conversation interleaves `reasoning` items with the calls they
 * produced. They are state, not text: the backend continues from the encrypted
 * blob, and — because the input is hashed as the prompt prefix — dropping them
 * changed the input every turn and stopped the prompt cache from matching. All
 * three legs have to carry them: the `/responses` edge, the canonical shape,
 * and the Responses output.
 */
{
  const reason = (n: number) => ({
    type: "reasoning",
    id: `rs_${n}`,
    summary: [],
    content: null,
    encrypted_content: `BLOB-${n}`,
  });
  const codexBody = {
    model: "gpt-6.1-sol",
    instructions: "You are terse.",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "do it" }] },
      reason(1),
      { type: "custom_tool_call", call_id: "c1", name: "exec", input: "ls" },
      { type: "custom_tool_call_output", call_id: "c1", output: "a.txt" },
      reason(2),
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
    ],
  };

  const canonical = fromResponsesRequest(codexBody);
  const attached = canonical.messages.reduce(
    (n, m) => n + (Array.isArray(m.reasoningItem) ? m.reasoningItem.length : 0),
    0
  );
  check("every reasoning item survives into the canonical request", attached === 2, String(attached));

  /** The edge leg: `/responses` → chat completions, which the strategies read. */
  const edge = toOpenAI(canonical, undefined, { carryReasoning: true });
  check(
    "the edge keeps the items on the body it hands to the strategies",
    JSON.stringify(edge).includes("BLOB-1") && JSON.stringify(edge).includes("BLOB-2")
  );

  const outbound = translateRequest(edge, "openai", "openai-responses", undefined, {
    carryReasoning: true,
  });
  const kinds = outbound.input.map((i: any) => i.type);
  const blobs = outbound.input
    .filter((i: any) => i.type === "reasoning")
    .map((i: any) => i.encrypted_content);
  check("both blobs reach the Responses upstream", blobs.join(",") === "BLOB-1,BLOB-2", blobs.join(","));
  check(
    "and each sits right before the call it produced",
    kinds.indexOf("reasoning") < kinds.indexOf("function_call") &&
      kinds.lastIndexOf("reasoning") > kinds.indexOf("function_call_output"),
    kinds.join(" -> ")
  );

  /**
   * The safety rule: a strict chat-completions upstream rejects unknown
   * fields, so the value must never be sent to one.
   */
  const strict = translateRequest(edge, "openai", "openai", undefined, { carryReasoning: false });
  check("a chat-completions upstream is never sent the blob", !JSON.stringify(strict).includes("BLOB-1"));
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exitCode = fail > 0 ? 1 : 0;
