import type { RegistryEntry } from "../../types.js";

export default {
  id: "groq",
  alias: "groq",
  category: "apikey",
  display: {
    name: "Groq",
    icon: "flash_on",
    color: "#F55036",
    website: "https://console.groq.com",
  },
  apiKeyUrl: "https://console.groq.com/keys",
  transport: {
    baseUrl: "https://api.groq.com/openai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.groq.com/openai/v1/models",
  },
  models: [
    { id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B" },
    { id: "llama-3.1-8b-instant", name: "Llama 3.1 8B Instant" },
    { id: "mixtral-8x7b-32768", name: "Mixtral 8x7B" },
    { id: "gemma2-9b-it", name: "Gemma 2 9B" },
  ],
} satisfies RegistryEntry;
