/**
 * Factory's Anthropic route serves a subscription's models only to droid.
 *
 * The request that comes out of another agent — Claude Code, Codex, a plain
 * OpenAI client — is refused on the same model, effort, endpoint and headers
 * where droid's own is answered; the body is the only difference. What Factory
 * looks for is droid's opening line in the system prompt, so a request from
 * anywhere else has to be given it, and the other client's identity block —
 * which Factory refuses — has to come out.
 *
 * Ported from `@magpie-community/opencode-factory-auth` (`anthropicBody`,
 * `CLAUDE_IDENTITIES`), which records this as magpie issues #242 and #506: the
 * same account's models "answered Droid every time and refused Codex, Grok Build
 * and Claude Code every time" on identical requests but for the body.
 *
 * The caller's instructions, tools and history are left untouched — only the
 * fixed client metadata is adapted, which is the whole point: this is a
 * compatibility shim, not a rewrite of what the user asked for.
 */

/** The line droid opens every request's system prompt with. */
export const DROID_LINE = "You are Droid, an AI software engineering agent built by Factory.";

/**
 * The identity blocks other agents open with, which Factory refuses wholesale.
 *
 * Matched as a whole line (or a line followed by more text), so a *quoted* one
 * inside a user's message is not rewritten — only the client's own preamble is.
 */
const CLIENT_IDENTITIES = [
  "You are Claude Code, Anthropic's CLI for Claude.",
  "You are Claude Code, Anthropic's CLI for Claude, running within the Claude Agent SDK.",
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
];

/** The identity a block opens with, or `null` for a block that opens with none. */
function identityIn(text: string): string | null {
  for (const line of CLIENT_IDENTITIES) {
    if (text === line || text.startsWith(line + "\n")) return line;
  }
  return null;
}

/**
 * Replace a client's identity line with droid's, keeping whatever followed it.
 *
 * A block that is *only* the identity becomes droid's line; a block that carries
 * the agent's instructions after it keeps them, with only the first line
 * swapped.
 */
function adaptBlockText(text: string): string {
  const identity = identityIn(text);
  return identity ? DROID_LINE + text.slice(identity.length) : text;
}

/**
 * Shape an Anthropic Messages body so Factory serves it.
 *
 * Returns the body it was given when nothing needed changing, so a request that
 * already looks like droid's — and one with no system prompt to adapt — goes
 * through byte for byte.
 */
export function adaptFactoryBody(body: any): any {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return body;

  // `system` is a string or an array of blocks; anything else is left alone.
  if (body.system != null && typeof body.system !== "string" && !Array.isArray(body.system)) {
    return body;
  }

  let changed = false;
  const blocks: any[] =
    typeof body.system === "string" ? [{ type: "text", text: body.system }] : [...(body.system ?? [])];

  const kept: any[] = [];
  for (const block of blocks) {
    if (block?.type !== "text" || typeof block.text !== "string") {
      kept.push(block);
      continue;
    }
    // A block of pure whitespace carries nothing.
    if (block.text.trim() === "") {
      changed = true;
      continue;
    }
    const adapted = adaptBlockText(block.text);
    if (adapted !== block.text) {
      changed = true;
      kept.push({ ...block, text: adapted });
    } else {
      kept.push(block);
    }
  }

  // Droid's line has to be *first*: Factory reads the opening, so a request
  // whose identity arrives later is moved up rather than duplicated.
  const at = kept.findIndex((b) => b?.type === "text" && String(b.text).startsWith(DROID_LINE));
  if (at < 0) {
    kept.unshift({ type: "text", text: DROID_LINE });
    changed = true;
  } else if (at > 0) {
    kept.unshift(...kept.splice(at, 1));
    changed = true;
  }

  // Drop duplicate identity-only blocks; a block that also carries instructions
  // is kept, since it is not only an identity.
  for (let i = kept.length - 1; i > 0; i--) {
    if (kept[i]?.type === "text" && kept[i].text === DROID_LINE) {
      kept.splice(i, 1);
      changed = true;
    }
  }

  if (!changed) return body;

  return { ...body, system: kept };
}
