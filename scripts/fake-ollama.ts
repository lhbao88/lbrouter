/**
 * A stand-in for a local OpenAI-compatible server, so the dashboard can be
 * driven end to end without installing Ollama. Listens on 11434 like Ollama.
 */
import { createServer } from "node:http";

const MODELS = ["llama3.2:3b", "qwen2.5-coder:7b", "nomic-embed-text"];

const server = createServer((req, res) => {
  console.log(`[fake-ollama] ${req.method} ${req.url}`);
  res.setHeader("Content-Type", "application/json");

  if (req.url?.endsWith("/models")) {
    res.end(
      JSON.stringify({
        object: "list",
        data: MODELS.map((id) => ({ id, object: "model", owned_by: "library" })),
      })
    );
    return;
  }

  if (req.url?.endsWith("/chat/completions")) {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      res.end(
        JSON.stringify({
          id: "chatcmpl-fake",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "OK" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
        })
      );
    });
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: { message: `no route for ${req.url}` } }));
});

server.listen(11434, "127.0.0.1", () => {
  console.log("[fake-ollama] listening on http://127.0.0.1:11434");
});
