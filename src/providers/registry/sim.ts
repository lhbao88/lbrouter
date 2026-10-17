import type { RegistryEntry } from "../../types.js";

/**
 * Sim (sim.ai) — the agent workspace, reached through its own chat endpoint.
 *
 * Sim is not a model provider: its `/api/v2/chat` runs an **agent** ("mothership")
 * and answers a turn, which is what this entry exposes as one model. So a
 * connection to it is a single conversational surface rather than a catalogue,
 * and the `model` a reply names is the agent that produced it, not a choice the
 * caller made.
 *
 * Why this and not `/api/v2/workflows/{id}/execute`: that route runs a workflow
 * and takes its inputs keyed by a trigger field name the workflow's author chose,
 * so a router cannot know what to send. `/api/v2/chat` takes a plain `message`
 * and a `conversationId`, returns `tokens`, and streams — which is a chat turn
 * in the shape everything else here already speaks.
 *
 * The workspace is not optional: Sim refuses a chat that names none, and it is a
 * property of the account rather than of the key, so it is carried on the
 * connection's Base URL — see the `baseUrl` note below and the executor, which
 * reads it back out.
 */
export default {
  id: "sim",
  alias: "sim",
  category: "apikey",
  display: {
    name: "Sim",
    icon: "hub",
    color: "#0F172A",
    website: "https://www.sim.ai",
  },
  apiKeyUrl: "https://www.sim.ai",
  /**
   * The workspace is part of the address, so this entry cannot name a fixed
   * endpoint — the user's is asked for on the form.
   */
  needsBaseUrl: true,
  /**
   * The workspace instruction is the whole of what a user has to get right, and
   * it is not discoverable from the API — so it is stated where they paste the key.
   */
  note: "Needs your Sim API key and your workspace id. Put the key in the key field and set this connection's Base URL to https://www.sim.ai/w/<workspaceId> — the workspace id is in the URL when your workspace is open in Sim. This connection is one agent chat, not a catalogue of models: Sim runs its own agent, so there is no model list and no scan. For a plain model call, use the provider whose key Sim would spend instead.",
  transport: {
    /**
     * The workspace-bearing Base URL the user sets replaces this default, which
     * is the bare host with no workspace and therefore refuses every request —
     * deliberately, so a connection that was never configured fails with Sim's
     * own "workspaceId is required" rather than silently running in some
     * default workspace.
     */
    baseUrl: "https://www.sim.ai/api/v2/chat",
    format: "openai",
    /**
     * No model listing exists: Sim serves one agent. A scan would have nothing
     * to read, so none is offered and the single model below is the catalogue.
     */
    executor: "sim",
  },
  /**
   * One entry, because Sim answers with one agent. Named for what it is rather
   * than for a model id, since the reply's `model` field reports the agent
   * Sim chose and the caller cannot select among them.
   */
  models: [{ id: "chat", name: "Sim agent chat" }],
} satisfies RegistryEntry;
