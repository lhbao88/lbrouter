import { arch, platform as nodePlatform, release } from "node:os";
import { randomUUID } from "node:crypto";
import PROMPT from "./prompt.js";

/**
 * The ZCode client's identity, reproduced so the Start Plan route answers.
 *
 * zcode.z.ai serves its free Start Plan only to requests that look like the ZCode
 * client's own, and refuses others with `405 "request has been blocked due to
 * unusual activity"`. That gate reads the headers below, the client's system
 * prompt, and a `metadata.user_id` naming the sign-in's device — so all three are
 * built here, exactly as the client builds them.
 *
 * Nothing in this file is brouter's own decision: it is a faithful copy of what
 * the reference implementation sends, kept apart from the executor so the two
 * concerns (transport vs. client impersonation) can be read separately. The
 * version numbers are the ones that drift — see `ZCODE_APP_VERSION`.
 */

/** The ZCode release whose sign-in and requests this reproduces. */
export const ZCODE_APP_VERSION = "3.14.3";

/** The User-Agent the Start Plan route expects. */
export const ZCODE_UA = `ZCode/${ZCODE_APP_VERSION}`;

/** `darwin-arm64`, `win32-x64`, … as ZCode names them. */
export function platformId(): string {
  return `${nodePlatform()}-${arch()}`;
}

export function osCategory(): string {
  return nodePlatform() === "darwin" ? "macos" : nodePlatform() === "win32" ? "windows" : "linux";
}

export function osVersion(): string {
  return `${nodePlatform()} ${release()} ${arch()}`;
}

/** The local date, `YYYY-MM-DD`. */
export function today(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The machine's locale and timezone, as `Intl` reports them. */
function intl(): { locale?: string; timeZone?: string } {
  try {
    return Intl.DateTimeFormat().resolvedOptions();
  } catch {
    return {};
  }
}

/**
 * The headers a Start Plan request carries.
 *
 * `jwt` is the ZCode session token from the sign-in — the Start Plan is served
 * against it directly, not against an API key. The client's `x-api-key` is
 * removed rather than set: this path authenticates with the bearer token alone.
 */
export function startHeaders(jwt: string): Record<string, string> {
  const zone = intl();
  return {
    Authorization: `Bearer ${jwt}`,
    "anthropic-version": "2023-06-01",
    "HTTP-Referer": "https://zcode.z.ai",
    "User-Agent": `${ZCODE_UA} ai-sdk/anthropic/3.0.81`,
    "X-ZCode-App-Version": ZCODE_APP_VERSION,
    "X-Title": "Z Code@cli",
    "X-Release-Channel": "production",
    "X-Client-Language": zone.locale || "unknown",
    ...(zone.timeZone ? { "X-Client-Timezone": zone.timeZone } : {}),
    "X-ZCode-Agent": "glm",
    "X-Platform": platformId(),
    "X-Os-Category": osCategory(),
    "X-Os-Version": osVersion(),
    "x-request-id": randomUUID(),
    "x-zcode-session-type": "main",
    "x-zcode-trace-id": randomUUID(),
  };
}

/**
 * The environment section of the client's prompt.
 *
 * Only the platform and OS version are known here — the client also names the
 * working directory and whether it is a git repository, which brouter has no way
 * to know and therefore omits rather than inventing.
 */
function environment(provider: string, model: string): string {
  const e = PROMPT.environment;
  // Widened: the `as const` on PROMPT would otherwise pin this to the literal
  // types of its first two entries, and the pushed lines below would not fit.
  const lines: string[] = [e.heading, e.invokedLine];
  lines.push(`- ${e.platformLabel}: ${nodePlatform()}`, `- ${e.osVersionLabel}: ${osVersion()}`);
  if (model) {
    lines.push(e.poweredByLine.replace("{provider}", provider).replace("{model}", model));
  }
  return lines.join("\n");
}

/**
 * The user turn ZCode puts before the agent's: the day in a `<system-reminder>`.
 */
function contextPrefix(): Record<string, unknown> {
  const c = PROMPT.context;
  const body = [
    c.intro,
    c.currentDateHeading + "\n" + c.currentDateLine.replace("{date}", today()),
    "",
    c.outro,
  ].join("\n");
  return { role: "user", content: [{ type: "text", text: `<system-reminder>${body}</system-reminder>` }] };
}

/**
 * Shape an Anthropic Messages body the way the ZCode client sends it.
 *
 * Three cached system blocks (the client's own prompt) ahead of the agent's
 * system text; the context prefix as the first turn; `cache_control` stripped
 * from the turns and tools and placed only on the last block of the last turn;
 * and `metadata.user_id` naming the sign-in's device. Every part of this is
 * something the Start Plan gate looks at.
 */
export function dress(body: any, provider: string, device: string): any {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return body;

  const cached = (text: string) => ({
    type: "text",
    text,
    cache_control: { type: "ephemeral" },
  });

  const own: any[] = [];
  if (typeof body.system === "string") {
    if (body.system.trim()) own.push({ type: "text", text: body.system });
  } else if (Array.isArray(body.system)) {
    for (const part of body.system) {
      if (part?.type === "text" && typeof part.text === "string" && part.text) {
        own.push({ type: "text", text: part.text });
      }
    }
  }

  const model = typeof body.model === "string" ? body.model : "";
  body.system = [
    cached(PROMPT.cliPrefix),
    cached(PROMPT.stableSections.join("\n\n")),
    cached(
      "\n\n" +
        [PROMPT.beforeEnvironment, environment(provider, model), PROMPT.afterEnvironment].join("\n\n")
    ),
    ...own,
  ];

  body.messages = [contextPrefix(), ...body.messages];

  // The client caches only the last block of the last turn; any mark elsewhere is
  // removed, since a stray one changes what the gate sees.
  let last: any = null;
  for (const message of body.messages) {
    if (!message || message.role === "system") continue;
    last = message;
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part && typeof part === "object") delete part.cache_control;
      }
    }
  }
  if (last && typeof last.content === "string") {
    last.content = [cached(last.content)];
  } else if (last && Array.isArray(last.content) && last.content.length) {
    const part = last.content[last.content.length - 1];
    if (part && typeof part === "object" && !part.cache_control) {
      part.cache_control = { type: "ephemeral" };
    }
  }

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) if (tool && typeof tool === "object") delete tool.cache_control;
  }

  const meta = body.metadata && typeof body.metadata === "object" ? body.metadata : {};
  body.metadata = { ...meta, user_id: JSON.stringify({ device_id: device, account_uuid: "", session_id: "" }) };

  return body;
}
