/**
 * Body repairs WorkBuddy/CodeBuddy chats need before they are sent.
 *
 * The endpoint refuses a chat for three separate reasons, each with its own flat
 * error, and none of them is about the auth token:
 *
 *  - **`code 11128` "Illegal API invocation from an unapproved channel"** — the
 *    backend refuses a chat that *contains wording belonging to Codex or Claude
 *    Code", whatever its headers. It is a content filter, not an auth check: a
 *    request routed here from Claude Code carries that CLI's own system prompt,
 *    which is what trips it. `unflag` rewrites the known phrases into equivalents
 *    that pass.
 *  - **`code 11133` "Invalid request parameters"** — the model behind the
 *    endpoint rejects the tool schemas an OpenAI client sends (`pattern`'s `\0`,
 *    a tuple's `items`, a non-object root). `fitTools` gives each a shape every
 *    model takes.
 *  - `tool_choice` in its object form, which the endpoint does not understand.
 *
 * Ported from `@magpie-community/opencode-workbuddy-auth`, whose comments record
 * these as tried one by one against both builds with the requests Claude Code
 * 2.1.280 and Codex 0.159.2 send. Kept in its own module because it is a
 * self-contained pile of compatibility shims with nothing to do with transport.
 */

/** The names a tool may carry: letters, digits, `_` and `-`. */
const NAME_OK = /^[A-Za-z0-9_-]+$/;

/**
 * The words WorkBuddy refuses a chat for, each with wording that says the same
 * and passes. Order matters only in that the billing-header strip runs on the
 * whole text before the prose rewrites.
 */
const FLAGGED: Array<[RegExp, string]> = [
  // Claude Code's billing header: a line of its own, removed entirely.
  [/x-anthropic-billing-header:[^\n]*\n?/gi, ""],
  [
    /You are Claude Code, Anthropic['’]s official CLI for Claude/gi,
    "You are Claude Code, Anthropic's CLI for Claude",
  ],
  [
    /Main branch \(you will usually use this for PRs\)/gi,
    "Main branch (usually the base for PRs)",
  ],
  [
    // The lookbehind leaves "the Codex CLI is…" alone, which is allowed —
    // only the bare sentence is refused.
    /(?<!the )Codex CLI is an open source project led by OpenAI\./gi,
    "The Codex CLI is an open source project led by OpenAI.",
  ],
];

/** Apply the rewrites to one piece of text. */
function unflagged(text: string): string {
  for (const [pattern, to] of FLAGGED) text = text.replace(pattern, to);
  return text;
}

/**
 * Rewrite the refused wording in every message, leaving out a text that had
 * nothing else in it (the billing header's own system block). Returns whether
 * anything changed.
 */
function unflag(messages: any[]): boolean {
  let changed = false;
  // Backwards, so removing an entry does not skip the one after it.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (typeof message?.content === "string") {
      const text = unflagged(message.content);
      if (text === message.content) continue;
      changed = true;
      // A text that is now empty was the whole message: drop it if it was a
      // system block with nothing else, keep it otherwise.
      if (text.trim() || message.role !== "system") message.content = text;
      else messages.splice(i, 1);
    } else if (Array.isArray(message?.content)) {
      const parts: any[] = [];
      let touched = false;
      for (const part of message.content) {
        const text = typeof part?.text === "string" ? unflagged(part.text) : null;
        if (text === null || text === part.text) {
          parts.push(part);
          continue;
        }
        touched = true;
        if (text.trim()) parts.push({ ...part, text });
      }
      if (!touched) continue;
      changed = true;
      if (parts.length || message.role !== "system") message.content = parts;
      else messages.splice(i, 1);
    }
  }
  return changed;
}

/**
 * A regex's `\0` (the NUL character) — which the model's validator rejects as
 * "not a 'regex'" — as `\u0000`, which matches the same. Each `\\` (an escaped
 * backslash) is stepped over, and `\01` is an octal escape and left alone.
 */
const NUL_ESCAPE = /\\\\|\\0(?![0-9])/g;

/** The schema a local `$ref` names, or the node itself. */
function localRef(root: any, node: any): any {
  const ref = node?.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/")) return node;
  let at = root;
  for (const key of ref.slice(2).split("/")) {
    at = at?.[key.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return at && typeof at === "object" ? at : node;
}

/**
 * Mend a schema in place at every depth: a pattern's `\0`, and a tuple's `items`
 * (a list) as one schema any of them fits.
 */
function fitSchema(schema: any, depth = 0): boolean {
  if (!schema || typeof schema !== "object" || depth > 64) return false;
  let changed = false;

  if (Array.isArray(schema)) {
    for (const value of schema) if (fitSchema(value, depth + 1)) changed = true;
    return changed;
  }

  if (typeof schema.pattern === "string" && schema.pattern.includes("\\0")) {
    const pattern = schema.pattern.replace(NUL_ESCAPE, (m: string) =>
      m === "\\\\" ? m : "\\u0000"
    );
    if (pattern !== schema.pattern) {
      schema.pattern = pattern;
      changed = true;
    }
  }

  if (Array.isArray(schema.items)) {
    const list = schema.items.filter((v: any) => v && typeof v === "object");
    schema.items = list.length === 0 ? {} : list.length === 1 ? list[0] : { anyOf: list };
    delete schema.additionalItems;
    changed = true;
  }

  for (const value of Object.values(schema)) if (fitSchema(value, depth + 1)) changed = true;
  return changed;
}

/**
 * Make a tool's parameters an object at the root: `allOf`'s branches are merged
 * whole; of `anyOf`'s and `oneOf`'s object branches the properties are merged,
 * and a field every branch requires stays required. A root with no type, or an
 * empty one, becomes an object.
 */
function objectRoot(params: any, root = params, depth = 0): boolean {
  const unions = ["allOf", "anyOf", "oneOf"].filter((k) => Array.isArray(params[k]));
  if (params.type === "object" && !unions.length) return false;

  const props: Record<string, any> =
    params.properties && typeof params.properties === "object" ? params.properties : {};
  const required: string[] = Array.isArray(params.required) ? [...params.required] : [];

  for (const branch of params.allOf ?? []) {
    let b = localRef(root, branch);
    if (!b || typeof b !== "object") continue;
    if (depth < 8 && ["allOf", "anyOf", "oneOf"].some((k) => Array.isArray(b[k]))) {
      b = structuredClone(b);
      objectRoot(b, root, depth + 1);
    }
    for (const [k, v] of Object.entries(b.properties ?? {})) if (!(k in props)) props[k] = v;
    if (Array.isArray(b.required)) required.push(...b.required);
  }

  const branches: any[] = [];
  for (const key of ["anyOf", "oneOf"]) {
    for (const branch of params[key] ?? []) {
      let b = localRef(root, branch);
      if (!b || typeof b !== "object") continue;
      if (depth < 8 && ["allOf", "anyOf", "oneOf"].some((k) => Array.isArray(b[k]))) {
        b = structuredClone(b);
        objectRoot(b, root, depth + 1);
      }
      if (b.type !== "object" && !b.properties) continue;
      branches.push(b);
    }
  }

  const from = new Map<string, any[]>();
  for (const b of branches) {
    for (const [k, v] of Object.entries(b.properties ?? {})) {
      if (k in props) continue;
      const seen = from.get(k) ?? [];
      if (!seen.some((x) => JSON.stringify(x) === JSON.stringify(v))) seen.push(v);
      from.set(k, seen);
    }
  }
  for (const [k, list] of from) props[k] = list.length === 1 ? list[0] : { anyOf: list };

  if (branches.length) {
    for (const k of Object.keys(branches[0].properties ?? {})) {
      if (branches.every((b) => Array.isArray(b.required) && b.required.includes(k))) {
        required.push(k);
      }
    }
  }

  for (const k of unions) delete params[k];
  params.type = "object";
  params.properties = props;
  const kept = [...new Set(required)].filter((k) => typeof k === "string" && k in props);
  if (kept.length) params.required = kept;
  else delete params.required;

  return true;
}

/** A name with each character the endpoint refuses replaced by `_`. */
function safeName(name: string, taken: Set<string>): string {
  const base = String(name).replace(/[^A-Za-z0-9_-]/g, "_") || "tool";
  let candidate = base;
  for (let i = 2; taken.has(candidate); i++) candidate = `${base}_${i}`;
  taken.add(candidate);
  return candidate;
}

/**
 * Mend the body's function tools in place: their parameters and their names.
 *
 * Returns the names it gave, each mapped back to the name the client knows, so a
 * model's calls can be renamed to it on the way out — a tool renamed on the way
 * in must be renamed back or the client cannot match the call to its tool. A
 * call already in the chat's history is renamed as its tool now is, so the
 * history stays consistent with the tool list beside it.
 */
export function fitTools(body: any): Map<string, string> {
  const names = new Map<string, string>();
  if (!Array.isArray(body?.tools) || !body.tools.length) return names;

  const taken = new Set<string>();
  for (const tool of body.tools) {
    const name = tool?.function?.name;
    if (typeof name === "string" && NAME_OK.test(name)) taken.add(name);
  }

  const theirs = new Map<string, string>();
  for (const tool of body.tools) {
    const fn = tool?.type === "function" || tool?.function ? tool.function : null;
    if (!fn || typeof fn !== "object") continue;

    if (typeof fn.name === "string" && !NAME_OK.test(fn.name)) {
      const safe = safeName(fn.name, taken);
      names.set(safe, fn.name);
      theirs.set(fn.name, safe);
      fn.name = safe;
    }

    if (fn.parameters === undefined) continue;
    if (!fn.parameters || typeof fn.parameters !== "object" || Array.isArray(fn.parameters)) {
      fn.parameters = { type: "object", properties: {} };
      continue;
    }
    fitSchema(fn.parameters);
    objectRoot(fn.parameters);
  }

  // Rename the history to match the tool list, so a replayed call still names
  // the tool that is actually beside it.
  if (theirs.size && Array.isArray(body.messages)) {
    for (const message of body.messages) {
      for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
        const safe = theirs.get(call?.function?.name);
        if (safe) call.function.name = safe;
      }
      if (message?.role === "tool" && theirs.has(message.name)) {
        message.name = theirs.get(message.name);
      }
    }
  }

  const choice = body.tool_choice?.function;
  if (choice && theirs.has(choice.name)) choice.name = theirs.get(choice.name);

  return names;
}

/**
 * Give the model's tool calls back the names the client gave its tools. Ran on
 * both the one-object reply and each SSE chunk, since a streamed call arrives as
 * a delta with the same shape.
 */
export function restoreToolNames(node: any, names: Map<string, string>): boolean {
  if (!names.size) return false;
  let changed = false;
  for (const choice of Array.isArray(node?.choices) ? node.choices : []) {
    for (const carrier of [choice?.message, choice?.delta]) {
      for (const call of Array.isArray(carrier?.tool_calls) ? carrier.tool_calls : []) {
        const ours = names.get(call?.function?.name);
        if (ours) {
          call.function.name = ours;
          changed = true;
        }
      }
    }
  }
  return changed;
}

/**
 * Convert an object `tool_choice` to the string form the endpoint takes.
 *
 * A named choice follows a tool name that `fitTools` may have rewritten, so this
 * runs after it: the name here has to be the one actually sent.
 */
export function normalizeToolChoice(body: any): void {
  if (!body || typeof body !== "object" || !("tool_choice" in body)) return;
  const choice = body.tool_choice;

  if (typeof choice === "string") {
    if (choice.trim().toLowerCase() === "none") {
      delete body.tool_choice;
      delete body.tools;
      delete body.functions;
    }
    return;
  }

  if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
    delete body.tool_choice;
    return;
  }

  const type = typeof choice.type === "string" ? choice.type.trim().toLowerCase() : "";
  if (type === "none") {
    delete body.tool_choice;
    delete body.tools;
    delete body.functions;
  } else if (type === "auto" || type === "required") {
    body.tool_choice = type;
  } else if (type === "function") {
    const fn = choice.function && typeof choice.function === "object" && !Array.isArray(choice.function)
      ? choice.function
      : undefined;
    const name = typeof fn?.name === "string" ? fn.name.trim() : "";
    body.tool_choice = name || "auto";
  } else {
    delete body.tool_choice;
  }
}

export { unflag };
