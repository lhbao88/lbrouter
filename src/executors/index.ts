import { BaseExecutor } from "./base.js";
import { DefaultExecutor } from "./default.js";
import { CodexExecutor } from "./codex.js";
import { CopilotExecutor } from "./copilot.js";
import { GeminiCliExecutor } from "./geminicli.js";
import { GrokCliExecutor } from "./grokcli.js";
import { CodeBuddyExecutor } from "./codebuddy.js";
import { MiniMaxCodeExecutor } from "./minimaxcode.js";
import { ZcodeExecutor } from "./zcode.js";
import { ClineExecutor } from "./cline.js";
import { FactoryExecutor } from "./factory.js";
import { CommandCodeExecutor } from "./commandcode.js";
import { SimExecutor } from "./sim.js";
import { PerchExecutor } from "./perch.js";
import { ActivepiecesExecutor } from "./activepieces.js";
import { CloudflareExecutor } from "./cloudflare.js";
import { PROVIDERS } from "../providers/index.js";

/**
 * Executors that need behaviour beyond the OpenAI-compatible default, keyed by
 * the `transport.executor` name in the registry entry.
 */
const SPECIALISED: Record<string, new (provider: string) => BaseExecutor> = {
  codex: CodexExecutor,
  copilot: CopilotExecutor,
  geminicli: GeminiCliExecutor,
  grokcli: GrokCliExecutor,
  codebuddy: CodeBuddyExecutor,
  minimaxcode: MiniMaxCodeExecutor,
  zcode: ZcodeExecutor,
  cline: ClineExecutor,
  factory: FactoryExecutor,
  commandcode: CommandCodeExecutor,
  sim: SimExecutor,
  perch: PerchExecutor,
  activepieces: ActivepiecesExecutor,
  cloudflare: CloudflareExecutor,
};

const cache = new Map<string, BaseExecutor>();

/**
 * Get executor instance for a provider
 */
export function getExecutor(provider: string): BaseExecutor {
  if (!cache.has(provider)) {
    // PROVIDERS is keyed by registry id; an unknown provider throws in the
    // constructor, which is where that error belongs.
    const name = PROVIDERS[provider]?.executor;
    const Executor = (name && SPECIALISED[name]) || DefaultExecutor;
    cache.set(provider, new Executor(provider));
  }

  return cache.get(provider)!;
}

export { BaseExecutor } from "./base.js";
export { DefaultExecutor } from "./default.js";
export { CodexExecutor } from "./codex.js";
export { CopilotExecutor } from "./copilot.js";
export { GeminiCliExecutor } from "./geminicli.js";
export { GrokCliExecutor } from "./grokcli.js";
export { CodeBuddyExecutor } from "./codebuddy.js";
export { MiniMaxCodeExecutor } from "./minimaxcode.js";
export { ZcodeExecutor } from "./zcode.js";
export { ClineExecutor } from "./cline.js";
export { FactoryExecutor } from "./factory.js";
export { CommandCodeExecutor } from "./commandcode.js";
export { SimExecutor } from "./sim.js";
export { CloudflareExecutor } from "./cloudflare.js";

