/** Seed a throwaway database with providers, keys and unhealthy states. */
import { createConnection, updateConnection, recordConnectionResult } from "../src/store/repos.js";

const CONNS: Array<[string, string | undefined, string, any[]]> = [
  ["custom", "https://api-cdn.thehive.ai/api/v3", "TheHive main", [{ id: "deepseek-ai/deepseek-v4.1-flash", name: "DeepSeek v4.1 Flash" }, { id: "deepseek-ai/deepseek-v4.1-pro", name: "DeepSeek v4.1 Pro" }, { id: "qwen/qwen3-max", name: "Qwen3 Max" }]],
  ["custom", "https://api-cdn.thehive.ai/api/v3", "TheHive backup", [{ id: "deepseek-ai/deepseek-v4.1-flash", name: "DeepSeek v4.1 Flash" }]],
  ["custom", "http://localhost:11434/v1", "Ollama on this machine", [{ id: "llama3.3:70b", name: "Llama 3.3 70B" }, { id: "qwen2.5-coder:32b", name: "Qwen2.5 Coder", enabled: false }]],
  ["openai", undefined, "Work key", [{ id: "gpt-5.6-luna", name: "GPT-5.6 Luna" }, { id: "gpt-4o-mini", name: "GPT-4o mini" }]],
  ["openai", undefined, "Personal key", [{ id: "gpt-5.6-luna", name: "GPT-5.6 Luna" }]],
  ["grokcli", undefined, "Grok Build (OAuth)", [{ id: "grok-4.6", name: "Grok 4.6" }, { id: "grok-4.5", name: "Grok 4.5" }]],
  ["xai", undefined, "xAI console key", [{ id: "grok-4", name: "Grok 4" }, { id: "grok-code-fast-1", name: "Grok Code Fast 1" }]],
  ["groq", undefined, "Groq free", [{ id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B" }, { id: "llama-3.1-8b-instant", name: "Llama 3.1 8B" }]],
  ["anthropic", undefined, "Team key", [{ id: "claude-opus-4-6", name: "Claude Opus 4.6" }]],
];

const created: Record<string, any> = {};
for (const [provider, baseUrl, label, models] of CONNS) {
  const conn = createConnection({
    provider,
    label,
    authType: provider === "grokcli" ? "oauth" : "apikey",
    credentials: provider === "grokcli"
      ? { accessToken: "seed", refreshToken: "seed", expiresAt: new Date(Date.now() + 864e5).toISOString() }
      : { apiKey: "sk-seed-" + label },
    ...(baseUrl ? { baseUrl } : {}),
    models,
  } as any);
  created[label] = conn;
}

updateConnection(created["TheHive backup"].id, { cooldownUntil: new Date(Date.now() + 12 * 60 * 1000).toISOString(), lastError: "429 rate limited by upstream" } as any);
updateConnection(created["Groq free"].id, { enabled: false } as any);
recordConnectionResult(created["Personal key"].id, { ok: false, latencyMs: 900 });
recordConnectionResult(created["Personal key"].id, { ok: false, latencyMs: 1100 });
recordConnectionResult(created["Team key"].id, { ok: true, latencyMs: 640 });
console.log("seeded", Object.keys(created).length, "connections");