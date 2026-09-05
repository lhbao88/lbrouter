import type { RegistryEntry } from "../../types.js";

export default {
  id: "gemini",
  alias: "gem",
  category: "apikey",
  display: {
    name: "Google Gemini",
    icon: "google",
    color: "#4285F4",
    website: "https://ai.google.dev",
  },
  apiKeyUrl: "https://aistudio.google.com/apikey",
  transport: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/models/{model}",
    format: "gemini",
    auth: {
      header: "x-goog-api-key",
      scheme: "raw",
    },
    modelsUrl: "https://generativelanguage.googleapis.com/v1beta/models",
  },
  models: [
    { id: "gemini-2.0-flash", name: "Gemini 2.0 Flash" },
    { id: "gemini-2.0-flash-lite", name: "Gemini 2.0 Flash Lite" },
    { id: "gemini-1.5-pro-latest", name: "Gemini 1.5 Pro" },
    { id: "gemini-1.5-flash-latest", name: "Gemini 1.5 Flash" },
  ],
} satisfies RegistryEntry;
