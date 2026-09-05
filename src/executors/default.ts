import { BaseExecutor } from "./base.js";

/**
 * Default executor for OpenAI-compatible providers
 * Handles: OpenAI, OpenRouter, Groq, DeepSeek, GLM
 */
export class DefaultExecutor extends BaseExecutor {
  // Inherits everything from BaseExecutor
  // OpenAI-compatible providers need no transformation
}
