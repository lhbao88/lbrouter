import type { RegistryEntry } from "../../types.js";

/**
 * Cloudflare Workers AI.
 *
 * The account id is part of the URL, so the user supplies it together with the
 * token as `account_id:api_token` — the form Cloudflare's own REST examples use.
 * The `{account}` placeholder below is filled in by the executor from that key;
 * it is not a Base URL the user can leave blank, and this entry deliberately
 * does not set `needsBaseUrl`.
 *
 * Free plan: 10,000 Neurons a day, reset at midnight UTC; past that a request
 * fails until the reset unless the account is on Workers Paid.
 */
export default {
  id: "cloudflare",
  alias: "cf",
  category: "apikey",
  display: {
    name: "Cloudflare Workers AI",
    icon: "cloud",
    color: "#F38020",
    website: "https://developers.cloudflare.com/workers-ai/",
  },
  apiKeyUrl: "https://dash.cloudflare.com/profile/api-tokens",
  note: "Paste the key as `account_id:api_token`. The token needs the Workers AI Read permission. Free plan: 10,000 Neurons a day, reset at midnight UTC.",
  transport: {
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1/chat/completions",
    format: "openai",
    executor: "cloudflare",
    // Not `/models`: Cloudflare answers that with `405 GET not supported`.
    modelsUrl: "https://api.cloudflare.com/client/v4/accounts/{account}/ai/models/search",
  },
  models: [
    { id: "@cf/meta/llama-3.1-8b-instruct", name: "Llama 3.1 8B Instruct" },
    { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", name: "Llama 3.3 70B FP8 Fast" },
    { id: "@cf/qwen/qwen2.5-coder-32b-instruct", name: "Qwen2.5 Coder 32B" },
  ],
} satisfies RegistryEntry;
