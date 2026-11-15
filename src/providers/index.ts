import openai from "./registry/openai.js";
import anthropic from "./registry/anthropic.js";
import gemini from "./registry/gemini.js";
import geminicli from "./registry/geminicli.js";
import openrouter from "./registry/openrouter.js";
import cline from "./registry/cline.js";
import factory from "./registry/factory.js";
import commandcode from "./registry/commandcode.js";
import sim from "./registry/sim.js";
import perch from "./registry/perch.js";
import activepieces from "./registry/activepieces.js";
import requesty from "./registry/requesty.js";
import chutes from "./registry/chutes.js";
import deepinfra from "./registry/deepinfra.js";
import novita from "./registry/novita.js";
import nebius from "./registry/nebius.js";
import groq from "./registry/groq.js";
import together from "./registry/together.js";
import fireworks from "./registry/fireworks.js";
import mistral from "./registry/mistral.js";
import moonshot from "./registry/moonshot.js";
import sambanova from "./registry/sambanova.js";
import nvidia from "./registry/nvidia.js";
import cloudflare from "./registry/cloudflare.js";
import cerebras from "./registry/cerebras.js";
import githubmodels from "./registry/githubmodels.js";
import modelscope from "./registry/modelscope.js";
import deepseek from "./registry/deepseek.js";
import glm from "./registry/glm.js";
import zai from "./registry/zai.js";
import xai from "./registry/xai.js";
import grokcli from "./registry/grokcli.js";
import qwen from "./registry/qwen.js";
import copilot from "./registry/copilot.js";
import codex from "./registry/codex.js";
import claudecode from "./registry/claudecode.js";
import codebuddy from "./registry/codebuddy.js";
import workbuddy from "./registry/workbuddy.js";
import workbuddyai from "./registry/workbuddyai.js";
import minimaxcode from "./registry/minimaxcode.js";
import minimaxcodecn from "./registry/minimaxcodecn.js";
import zcode from "./registry/zcode.js";
import zcodebigmodel from "./registry/zcodebigmodel.js";
import custom from "./registry/custom.js";
import customAnthropic from "./registry/customAnthropic.js";
import customResponses from "./registry/customResponses.js";
import type { ModelInfo, ProviderOAuthConfig, RegistryEntry } from "../types.js";
import { buildTransport, type ResolvedTransport } from "./schema.js";

const REGISTRY: RegistryEntry[] = [
  openai,
  anthropic,
  gemini,
  geminicli,
  openrouter,
  cline,
  factory,
  commandcode,
  sim,
  perch,
  activepieces,
  requesty,
  chutes,
  deepinfra,
  novita,
  nebius,
  groq,
  together,
  fireworks,
  mistral,
  moonshot,
  sambanova,
  nvidia,
  cloudflare,
  cerebras,
  githubmodels,
  modelscope,
  deepseek,
  glm,
  zai,
  xai,
  grokcli,
  qwen,
  copilot,
  codex,
  claudecode,
  codebuddy,
  workbuddy,
  workbuddyai,
  minimaxcode,
  minimaxcodecn,
  zcode,
  zcodebigmodel,
  // Last so it sits at the bottom of the provider picker — it is the fallback
  // for anything the registry does not cover.
  custom,
  customAnthropic,
  customResponses,
];

// Build PROVIDERS map (transport config by id)
export const PROVIDERS: Record<string, ResolvedTransport> = {};
for (const entry of REGISTRY) {
  PROVIDERS[entry.id] = buildTransport(entry);
}

// Build PROVIDER_MODELS map (models by alias)
export const PROVIDER_MODELS: Record<string, ModelInfo[]> = {};
for (const entry of REGISTRY) {
  PROVIDER_MODELS[entry.alias] = entry.models;
}

// Build PROVIDER_OAUTH map (oauth config by id)
export const PROVIDER_OAUTH: Record<string, ProviderOAuthConfig> = {};
for (const entry of REGISTRY) {
  if (entry.oauth) {
    PROVIDER_OAUTH[entry.id] = entry.oauth;
  }
}

// Registry lookup helpers
export function getRegistryEntry(id: string): RegistryEntry | null {
  return REGISTRY.find((e) => e.id === id) || null;
}

export function getRegistryByAlias(alias: string): RegistryEntry | null {
  return REGISTRY.find((e) => e.alias === alias) || null;
}

/** Accepts either a registry id ("openai") or an alias ("oai"). */
export function resolveProviderKey(key: string): RegistryEntry | null {
  return getRegistryEntry(key) || getRegistryByAlias(key);
}

export { REGISTRY };
