import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";
import { ACTIVEPIECES_ORIGIN } from "../services/activepieces.js";
import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";

class ActivepiecesError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Stateless transcript: each request owns its upstream chat, including branches
 * and concurrent requests with identical opening messages. No cross-client cache. */
export function activepiecesPrompt(body: any): string {
  if (body?.tools?.length || body?.functions?.length || body?.response_format) {
    throw new ActivepiecesError(400, "Activepieces supports text chat only; caller tools and structured output are unsupported.");
  }
  if (!Array.isArray(body?.messages) || !body.messages.length) throw new ActivepiecesError(400, "Activepieces needs messages.");
  const transcript = body.messages.map((message: any) => {
    if (!message || !["system", "developer", "user", "assistant"].includes(message.role) || message.tool_calls?.length) {
      throw new ActivepiecesError(400, "Activepieces supports text messages without tool calls.");
    }
    let text = message.content;
    if (Array.isArray(text)) {
      if (text.some((part: any) => part?.type !== "text" || typeof part.text !== "string")) {
        throw new ActivepiecesError(400, "Activepieces does not support image, audio or file inputs through brouter.");
      }
      text = text.map((part: any) => part.text).join("\n");
    }
    if (typeof text !== "string") throw new ActivepiecesError(400, "Activepieces requires text content.");
    return { role: message.role, content: text };
  });
  return "Answer the final user turn in the following conversation transcript. Preserve its context and instructions. Do not use tools or change any workspace data.\n" + JSON.stringify(transcript);
}

export class ActivepiecesExecutor extends BaseExecutor {
  private async api(path: string, credentials: ConnectionCredentials, proxy: ProxyConfig | null, signal: AbortSignal, body?: unknown): Promise<any> {
    const token = credentials.accessToken;
    if (!token) throw new ActivepiecesError(401, "Sign in to Activepieces again.");
    const response = await proxyFetch(`${ACTIVEPIECES_ORIGIN}/api/v1/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    }, proxy);
    if (!response.ok) {
      await response.body?.cancel();
      throw new ActivepiecesError(response.status,
        response.status === 401 ? "Activepieces session expired. Re-sign in to this connection." :
        response.status === 402 ? "Activepieces has insufficient credits." :
        `Activepieces request failed (HTTP ${response.status}).`);
    }
    return response.json();
  }

  async fetchModels(credentials: ConnectionCredentials, proxy: ProxyConfig | null): Promise<ModelInfo[]> {
    const project = credentials.providerSpecificData?.projectId;
    if (typeof project !== "string" || !project) throw new Error("Re-sign in to Activepieces to select a project.");
    const data = await this.api(`ai-providers/model-options?surface=chat&projectId=${encodeURIComponent(project)}`, credentials, proxy, AbortSignal.timeout(30_000));
    return (data.credits?.tiers ?? []).map((tier: any) => ({ id: tier.id, name: `Activepieces ${tier.label}` }));
  }

  async execute(model: string, body: any, credentials: ConnectionCredentials, proxy: ProxyConfig | null, baseUrlOverride?: string): Promise<Response> {
    let conversationId: string | undefined;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]);
    try {
      if (baseUrlOverride?.trim()) throw new ActivepiecesError(400, "Activepieces uses a fixed Cloud endpoint.");
      const prompt = activepiecesPrompt(body);
      const projectId = credentials.providerSpecificData?.projectId;
      if (typeof projectId !== "string" || !projectId) throw new ActivepiecesError(401, "Re-sign in to Activepieces to select a project.");
      const conversation = await this.api("agents/conversations", credentials, proxy, signal, {
        title: "brouter chat", projectId, modelName: model,
      });
      if (typeof conversation.id !== "string" || !conversation.id) throw new ActivepiecesError(502, "Activepieces returned no conversation id.");
      conversationId = conversation.id;
      const path = `agents/conversations/${encodeURIComponent(conversationId!)}`;
      await this.api(`${path}/messages`, credentials, proxy, signal, { content: prompt });
      // Returning only completed text avoids exposing internal agent tools or
      // speculative text that Activepieces may revise while the job runs.
      const run = async (): Promise<string> => {
        for (;;) {
          await delay(1000, undefined, { signal });
          const state = await this.api(path, credentials, proxy, signal);
          if (["FAILED", "ERROR", "CANCELLED"].includes(state.status)) throw new ActivepiecesError(502, "Activepieces chat failed or was cancelled.");
          const messages = Array.isArray(state.messages) ? state.messages : [];
          const assistant = messages.filter((m: any) => m.role === "assistant");
          if (state.status === "IDLE" && assistant.length) {
            const text = assistant.map((m: any) => typeof m.content === "string" ? m.content :
              Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "text").map((p: any) => p.text ?? "").join("") : "").join("\n");
            if (!text) throw new ActivepiecesError(502, "Activepieces completed without a text answer.");
            return text;
          }
        }
      };
      let cancellation: Promise<void> | undefined;
      const cancel = () => cancellation ??= (async () => {
        abort.abort();
        await this.api(`${path}/cancel`, credentials, proxy, AbortSignal.timeout(5000), {}).catch(() => {});
      })();
      const id = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      if (body.stream === true) {
        let cancelled = false;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const heartbeat = setInterval(() => { if (!cancelled) controller.enqueue(encoder.encode(": waiting for Activepieces\n\n")); }, 10_000);
            void (async () => {
              try {
                const content = await run();
                if (cancelled) return;
                for (const [delta, finish] of [[{ role: "assistant", content }, null], [{}, "stop"]] as const) {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`));
                }
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              } catch (error) {
                await cancel();
                if (!cancelled) {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: error instanceof ActivepiecesError ? error.message : "Activepieces chat failed or timed out.", type: "activepieces_error" } })}\n\n`));
                  controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                }
              } finally {
                clearInterval(heartbeat);
                if (!cancelled) controller.close();
              }
            })();
          },
          async cancel() { cancelled = true; await cancel(); },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
      }
      const content = await run();
      return Response.json({ id, object: "chat.completion", created, model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });
    } catch (error) {
      const timedOut = signal.aborted;
      abort.abort();
      if (conversationId) await this.api(`agents/conversations/${encodeURIComponent(conversationId)}/cancel`, credentials, proxy, AbortSignal.timeout(5000), {}).catch(() => {});
      return Response.json({ error: { message: error instanceof ActivepiecesError ? error.message : "Activepieces request failed or timed out.", type: "activepieces_error" } },
        { status: error instanceof ActivepiecesError ? error.status : timedOut ? 504 : 502 });
    }
  }
}
