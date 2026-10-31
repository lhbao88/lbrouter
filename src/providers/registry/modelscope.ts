import type { RegistryEntry } from "../../types.js";

/**
 * ModelScope (魔搭) — Alibaba's model hub, with a free API-Inference tier for
 * open models (DeepSeek, Qwen, GLM, MiniMax). OpenAI-compatible, API key only.
 *
 * There are TWO deployments and they are not interchangeable:
 *
 *  - `modelscope.ai` is the INTERNATIONAL entry (its llms.txt says so: use .cn
 *    for mainland China, .ai everywhere else). Default here, because a user
 *    outside China cannot bind the .cn account: that bind page wants an
 *    Alibaba Cloud *China* account (account.aliyun.com, +86 phone).
 *  - `modelscope.cn` is the China entry. Its token works only against
 *    `api-inference.modelscope.cn`.
 *
 * Three traps shape this entry:
 *
 *  - A valid token still fails with `401 Please bind your Alibaba Cloud account
 *    before use.` until the account is linked to an Alibaba Cloud account. Both
 *    sites require it (a 2026 feature-request to drop it was declined). That
 *    message is the provider's own, so the note is worded as the fix.
 *  - The bind page the *China* site sends you to (account.aliyun.com) is the
 *    China Alibaba Cloud login and refuses an international account. The
 *    actionable path for anyone outside China is to register on `.ai` and bind
 *    from there — whether `.ai` now accepts the international account is the one
 *    thing only trying it settles (maintainer said CN-only in Oct 2025; `.ai`
 *    Studios have since deployed to Singapore `alibabacloudcs.com`).
 *  - `GET /v1/models` answers `200` *without any key* — the catalogue is public.
 *    A scan therefore succeeds even when the token is wrong, so a scan proves
 *    nothing about the credentials; only a chat probe does.
 *
 * Cost note: this is NOT unlimited free. Calls are metered in Magicubes —
 * ~0.5 (lightweight) / 1 (standard) / 2 (flagship) per call — against a daily
 * allowance (~200/day on sign-in, +50/day for linking Alibaba Cloud, doubling
 * with the bind). A flagship model therefore burns 2 per call, and `testConnection`
 * spends 2 just to say "OK". Fine for a handful of calls, not for a workload.
 */
export default {
  id: "modelscope",
  alias: "mds",
  category: "apikey",
  display: {
    name: "ModelScope",
    icon: "hub",
    color: "#4C1D95",
    website: "https://modelscope.ai",
  },
  apiKeyUrl: "https://modelscope.ai/my/myaccesstoken",
  note: "Metered free tier in Magicubes (~0.5/1/2 per call by model tier; ~200-400/day, refills daily). Requires binding an Alibaba Cloud account — until then every model answers 401 \"Please bind your Alibaba Cloud account before use\". Bind from modelscope.ai with the INTERNATIONAL account; a modelscope.cn token goes to the China bind page (account.aliyun.com) which refuses international accounts.",
  transport: {
    baseUrl: "https://api-inference.modelscope.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api-inference.modelscope.ai/v1/models",
  },
  // Ids verified against the live .ai catalogue; a scan replaces this list anyway.
  models: [
    { id: "deepseek-ai/DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash" },
    { id: "Qwen/Qwen3.5-35B-A3B", name: "Qwen3.5 35B A3B" },
    { id: "Qwen/Qwen3.5-397B-A17B", name: "Qwen3.5 397B A17B" },
  ],
} satisfies RegistryEntry;
