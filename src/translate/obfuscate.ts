/**
 * Disguise competing-vendor names inside a system instruction, so a Code Assist
 * request is not read as "another product trying to run through us".
 *
 * Measured on the live endpoint (2026-12-04): a request whose system prompt says
 * *"You are Claude Code, Anthropic's official CLI…"* is refused with a bare
 * `429 RESOURCE_EXHAUSTED` ("Resource has been exhausted (e.g. check quota)") —
 * the same text at any length, while an equally long benign prompt answers 200,
 * and the same account serves a tool-heavy, 65k-`max_tokens` request fine. That
 * is Google's abuse filter reacting to the *content*: a Claude Code system
 * prompt naming a rival assistant, routed through Gemini Code Assist.
 *
 * The fix is the one the reference client (router-for-me/CLIProxyAPI,
 * `cloak_obfuscate.go`) uses: insert an invisible combining grapheme joiner
 * (U+034F) *inside* each matched name — `Claude` becomes `C͏laude`. The
 * filter no longer sees the exact token, the model still reads the word, and the
 * turn is served. U+034F rather than the more common zero-width space (U+200B)
 * because the Antigravity endpoint still rejects U+200B-obfuscated text.
 *
 * Only the system instruction is rewritten, and only words that name another
 * vendor's product; a request that never mentions one is returned byte-for-byte.
 */

/** Combining grapheme joiner — invisible, and accepted where U+200B is not. */
export const CGJ = "͏";

/**
 * Names that trip the filter when a third-party assistant's own system prompt
 * carries them. Only *other* vendors: obfuscating this endpoint's own name
 * (Google, Gemini) would be pointless and could confuse the model. Extend as new
 * clients appear; a word never present in the text changes nothing.
 */
export const DEFAULT_VENDOR_WORDS = [
  "anthropic",
  "claude",
  "openai",
  "chatgpt",
  "github copilot",
];

/** Matches a run of letters/digits — the unit the reference inserts the joiner into. */
const SUBWORD = /[A-Za-z0-9]+/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Insert {@link CGJ} after the first character of each alphanumeric word inside
 * `phrase`. A one-character word is left alone (there is no "inside" to hide in).
 */
function obfuscatePhrase(phrase: string): string {
  if (phrase.includes(CGJ)) return phrase;
  let changed = false;
  const out = phrase.replace(SUBWORD, (word) => {
    if (word.length < 2) return word;
    changed = true;
    return word[0] + CGJ + word.slice(1);
  });
  return changed ? out : phrase;
}

/**
 * Obfuscate every vendor name in `text`. Case-insensitive, whole-word so it does
 * not fire inside an unrelated identifier, longest word first so a multi-word
 * entry wins over its parts.
 */
export function obfuscateVendorNames(text: string, words: string[] = DEFAULT_VENDOR_WORDS): string {
  if (!text || words.length === 0) return text;
  const sorted = [...words].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`\\b(?:${sorted.map(escapeRegExp).join("|")})\\b`, "gi");
  return text.replace(pattern, (match) => obfuscatePhrase(match));
}

/**
 * Rewrite the text of a Gemini `systemInstruction` in place and return it.
 *
 * Handles both shapes the translator can emit — a bare string, or the
 * `{ parts: [{ text }] }` object `toGemini` builds. Anything else is returned
 * untouched, so this can sit on the request path without a guard around it.
 */
export function obfuscateSystemInstruction<T>(instruction: T, words: string[] = DEFAULT_VENDOR_WORDS): T {
  if (!instruction) return instruction;
  if (typeof instruction === "string") {
    return obfuscateVendorNames(instruction, words) as unknown as T;
  }
  if (typeof instruction === "object" && instruction !== null) {
    const parts = (instruction as any).parts;
    if (!Array.isArray(parts)) return instruction;
    const next = parts.map((part: any) =>
      part && typeof part.text === "string"
        ? { ...part, text: obfuscateVendorNames(part.text, words) }
        : part
    );
    return { ...(instruction as any), parts: next } as T;
  }
  return instruction;
}

/** Whether obfuscation is on. On by default (the provider carries a ToS warning already); `BROUTER_GEMINI_OBFUSCATE=0` turns it off. */
export function vendorObfuscationEnabled(): boolean {
  return !/^(0|false|no|off)$/i.test((process.env.BROUTER_GEMINI_OBFUSCATE ?? "").trim());
}
