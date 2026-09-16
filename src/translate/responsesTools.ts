import type { CanonicalTool, ToolIdentity } from "../types.js";

/**
 * The tool declarations a Responses request carries, flattened to the function
 * shape every other dialect understands.
 *
 * Codex does not send one flat function list. It sends three shapes the chat
 * dialect has no field for, and before this each was silently discarded:
 *
 *  - `custom` — a freeform tool (`apply_patch`, `exec`). It carries a grammar
 *    rather than a JSON schema, and the model answers with a raw string. See
 *    `convertResponsesCustomToolToOpenAIChat` in CLIProxyAPI, which does the
 *    same flattening for the same reason.
 *  - `namespace` — a wrapper whose children are namespaced tools. Codex hides
 *    most of its own toolset behind `functions`.
 *  - `additional_tools` — an *input item* rather than a `tools` entry, which is
 *    how Codex Desktop (its "Responses Lite" mode) delivers a second batch.
 *
 * Dropping them had two visible consequences, both of which read as the endpoint
 * being broken rather than the request being wrong:
 *
 *  - the request went out with no tools at all while `tool_choice` still said
 *    `auto`, which is refused outright — "A tool_choice was set on the request
 *    but no tools were specified";
 *  - a model with no callable schema writes the call out as prose instead, which
 *    is the `< | DSML | invoke>` block: the call was never a tool call because
 *    there was no tool to call.
 */

/** The flattened tools, plus the identity each one has to be answered with. */
export interface ResponsesTools {
  tools: CanonicalTool[];
  identities: ToolIdentity[];
}

/**
 * Flatten every tool a Responses request declares.
 *
 * Deduplicated by flattened name, first occurrence winning: Codex can deliver
 * the same tool through both `tools` and `additional_tools`, and namespacing can
 * collapse two declarations onto one name. A chat dialect requires unique tool
 * names and strict upstreams reject the whole request otherwise, so the top-level
 * declaration is treated as authoritative over the `additional_tools` copy.
 */
export function responsesTools(body: any): ResponsesTools {
  const tools: CanonicalTool[] = [];
  const identities: ToolIdentity[] = [];
  const seen = new Set<string>();

  const emit = (tool: any, namespaceName: string): void => {
    // An absent type is a function: the field is optional on OpenAI's own schema.
    const kind = typeof tool?.type === "string" ? tool.type.trim() : "";
    if (kind !== "" && kind !== "function" && kind !== "custom") return;

    const localName = responsesToolName(tool);
    if (!localName) return;

    const wireName = qualifyToolName(namespaceName, localName);
    if (seen.has(wireName)) return;
    seen.add(wireName);

    tools.push({
      type: "function",
      function: {
        name: wireName,
        description: responsesToolDescription(tool),
        parameters:
          kind === "custom"
            ? // A freeform tool has no schema of its own. One string argument is
              // the shape that carries its payload through a chat dialect, and it
              // mirrors what Codex does for `apply_patch` on the function path.
              {
                type: "object",
                properties: { input: { type: "string" } },
                required: ["input"],
              }
            : // A tool declared without a schema still needs an object here, or
              // upstreams that validate the body reject the request.
              (tool?.parameters ?? { type: "object", properties: {} }),
      },
    });

    identities.push({
      wireName,
      localName,
      ...(namespaceName ? { namespace: namespaceName } : {}),
      custom: kind === "custom",
    });
  };

  const scan = (list: any): void => {
    if (!Array.isArray(list)) return;
    for (const tool of list) {
      if (tool?.type === "namespace") {
        const namespaceName = typeof tool.name === "string" ? tool.name.trim() : "";
        if (Array.isArray(tool.tools)) {
          for (const child of tool.tools) emit(child, namespaceName);
        }
        continue;
      }
      emit(tool, "");
    }
  };

  scan(body?.tools);

  // Codex Desktop delivers a second batch as input items rather than as `tools`.
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item?.type === "additional_tools") scan(item.tools);
    }
  }

  return { tools, identities };
}

/**
 * Resolve a tool name the caller chose — a `tool_choice` — to the name that was
 * actually sent upstream.
 *
 * An exact wire name wins. Otherwise the namespace is restored when exactly one
 * declared tool carries that local name; an ambiguous name is left alone rather
 * than dispatched to a guess, which is the same rule CLIProxyAPI's
 * `canonicalResponsesToolName` applies.
 */
export function resolveToolChoiceName(name: string, identities: ToolIdentity[]): string {
  if (!name || identities.some((identity) => identity.wireName === name)) return name;
  const matches = identities.filter((identity) => identity.localName === name);
  return matches.length === 1 ? matches[0].wireName : name;
}

/** The identity behind a name the model answered with, if it declared one. */
export function identityFor(name: string, identities: ToolIdentity[]): ToolIdentity | undefined {
  if (!name) return undefined;
  return (
    identities.find((identity) => identity.wireName === name) ??
    identities.find((identity) => identity.localName === name)
  );
}

/**
 * Pull the freeform payload out of the `{"input": "…"}` wrapper.
 *
 * A custom tool travels upstream as a function with one string argument, so its
 * payload comes back wrapped. Codex's `custom_tool_call.input` is the raw string,
 * and a patch whose grammar expects `*** Begin Patch` is refused outright if it
 * arrives as `{"input":"*** Begin Patch…"}` instead.
 *
 * Anything that is not the wrapper is passed through: a model that already
 * answered in freeform has nothing to unwrap.
 */
export function unwrapCustomToolInput(argumentsJson: string | undefined): string {
  const raw = argumentsJson ?? "";
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "input" in parsed) {
      const input = (parsed as { input?: unknown }).input;
      return typeof input === "string" ? input : JSON.stringify(input ?? "");
    }
  } catch {
    // Not JSON at all — pass it through rather than destroying the payload.
  }
  return raw;
}

/** A canonical name back from its namespace-qualified spelling. */
export function qualifyToolName(namespaceName: string, childName: string): string {
  if (!namespaceName || childName.startsWith("mcp__")) return childName;
  // Already qualified, by the caller or by the MCP server that owns the name.
  if (childName.startsWith(namespaceName)) return childName;
  return namespaceName.endsWith("__") ? `${namespaceName}${childName}` : `${namespaceName}__${childName}`;
}

/** A tool's name, from either the Responses or the chat-completions spelling. */
function responsesToolName(tool: any): string {
  for (const candidate of [tool?.name, tool?.function?.name]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

function responsesToolDescription(tool: any): string | undefined {
  const description = tool?.description ?? tool?.function?.description;
  return typeof description === "string" && description ? description : undefined;
}
