import type { RegistryEntry } from "../../types.js";

export default {
  id: "glm",
  alias: "glm",
  category: "apikey",
  display: {
    name: "GLM (智谱AI)",
    icon: "language",
    color: "#1E40AF",
    website: "https://open.bigmodel.cn",
  },
  apiKeyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
  transport: {
    baseUrl: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    format: "openai",
  },
  models: [
    { id: "glm-4-plus", name: "GLM-4 Plus" },
    { id: "glm-4-flash", name: "GLM-4 Flash" },
    { id: "glm-4-air", name: "GLM-4 Air" },
    { id: "glm-4", name: "GLM-4" },
  ],
} satisfies RegistryEntry;
