import type { RegistryEntry } from "../../types.js";

/**
 * Qwen, through Alibaba Cloud Model Studio's OpenAI-compatible endpoint.
 *
 * API key only, and not by choice: Qwen Code's device-code sign-in was withdrawn
 * on 15 April 2026 and its own docs now say the flow is no longer selectable, so
 * there is nothing left to implement against.
 */
export default {
  id: "qwen",
  alias: "qwn",
  category: "apikey",
  display: {
    name: "Qwen",
    icon: "cloud",
    color: "#615CED",
    website: "https://www.alibabacloud.com/en/product/modelstudio",
  },
  apiKeyUrl: "https://modelstudio.alibabacloud.com/",
  /**
   * The region caveat is the one that actually bites: a key only works against
   * the endpoint of the region it was created in, and a mismatch is a 401 that
   * looks exactly like a bad key.
   */
  note: "Uses a Model Studio API key. The default endpoint is Singapore — for Beijing or US keys, set this connection's Base URL to that region (a key from another region returns 401). Qwen Code's account sign-in was retired on 15 April 2026 and cannot be offered.",
  transport: {
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
  },
  models: [
    { id: "qwen3.8-max", name: "Qwen3.8 Max" },
    { id: "qwen3.7-plus", name: "Qwen3.7 Plus" },
    { id: "qwen3.8-flash", name: "Qwen3.8 Flash" },
    { id: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
    // Stable aliases, for a key whose plan has not been moved to the new ids.
    { id: "qwen-plus", name: "Qwen Plus" },
    { id: "qwen-turbo", name: "Qwen Turbo" },
  ],
} satisfies RegistryEntry;
