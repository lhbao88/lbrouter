import type { ProviderFormat, ResolvedTarget, FusionTuning } from "../types.js";
import { executeFallback, type FallbackOptions } from "./fallback.js";

export interface FusionResult {
  response: Response;
  selectedTarget: ResolvedTarget;
  panelResults: Array<{ target: ResolvedTarget; response: any; latencyMs: number }>;
  judgeReasoning?: string;
}

const DEFAULT_TUNING: Required<FusionTuning> = {
  minPanel: 2,
  stragglerGraceMs: 8000,
  panelHardTimeoutMs: 90000,
};

interface PanelOutcome {
  target: ResolvedTarget;
  response: any;
  latencyMs: number;
  error: string | null;
}

/**
 * Resolve once `promise` settles, or after `ms`, whichever comes first.
 *
 * The timer is always cleared: a bare `setTimeout` inside `Promise.race` keeps
 * firing after the race is decided, holding the event loop open for the full
 * timeout and delaying shutdown on every fusion request.
 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

/**
 * Fusion strategy: parallel panel + judge picks best
 */
export async function executeFusion(
  targets: ResolvedTarget[],
  judgeTarget: ResolvedTarget,
  body: any,
  tuning?: FusionTuning,
  inboundFormat: ProviderFormat = "openai",
  options: FallbackOptions = {}
): Promise<FusionResult> {
  const config = { ...DEFAULT_TUNING, ...tuning };

  if (targets.length < config.minPanel) {
    throw new Error(
      `Fusion requires at least ${config.minPanel} targets, got ${targets.length}`
    );
  }

  // Fusion doesn't support streaming
  if (body.stream) {
    throw new Error("Fusion strategy does not support streaming");
  }

  // Launch panel in parallel
  const panelPromises: Array<Promise<PanelOutcome>> = targets.map(async (target) => {
    const startTime = Date.now();
    try {
      const result = await executeFallback([target], body, inboundFormat, options);
      const responseJson = (await result.response.json()) as {
        choices?: unknown[];
        error?: { message?: string };
      };
      /**
       * A failing upstream is *returned* by executeFallback, not thrown, so an
       * unchecked member counts `{error:…}` as an answer: the judge is then
       * asked to grade empty strings, and whichever error it picks is handed to
       * the client as a 200. Only a reply carrying a real choice is an answer.
       */
      if (!result.response.ok || !Array.isArray(responseJson?.choices) || responseJson.choices.length === 0) {
        const detail = responseJson?.error?.message ?? `HTTP ${result.response.status}`;
        return { target, response: null, latencyMs: Date.now() - startTime, error: String(detail) };
      }
      return { target, response: responseJson, latencyMs: Date.now() - startTime, error: null };
    } catch (error: any) {
      return { target, response: null, latencyMs: Date.now() - startTime, error: error.message };
    }
  });

  /**
   * Collect answers as they arrive, fastest first.
   *
   * Awaiting the panel in list order would stall on a slow first member for its
   * whole timeout even when the rest had already answered — which is the entire
   * point of running a panel. Racing the outstanding set instead means quorum is
   * reached as soon as any `minPanel` members are done.
   */
  const quorumResults: PanelOutcome[] = [];
  const panelDeadline = Date.now() + config.panelHardTimeoutMs;

  // Each promise is wrapped so that racing them reveals *which* one settled, and
  // it can then be dropped from the pending set by identity. Racing a bare set
  // would hand back only the value, leaving no way to stop re-awaiting it.
  type Settled = { wrapper: Promise<Settled>; outcome: PanelOutcome };
  const pending = new Set<Promise<Settled>>();
  for (const promise of panelPromises) {
    const wrapper: Promise<Settled> = promise.then((outcome) => ({ wrapper, outcome }));
    pending.add(wrapper);
  }

  const collectOne = async (budgetMs: number): Promise<boolean> => {
    if (pending.size === 0 || budgetMs <= 0) return false;
    const settled = await withDeadline(Promise.race([...pending]), budgetMs);
    if (!settled) return false; // budget expired
    pending.delete(settled.wrapper);
    if (settled.outcome.response) quorumResults.push(settled.outcome);
    return true;
  };

  // Phase 1 — gather until quorum, or until every member has answered.
  while (quorumResults.length < config.minPanel && pending.size > 0) {
    const ok = await collectOne(panelDeadline - Date.now());
    if (!ok) break; // hard timeout
  }

  /**
   * Phase 2 — a short grace window for stragglers, measured from the moment
   * quorum was reached. Measuring it from the start of the panel (as before)
   * made the window negative whenever the panel itself took longer than the
   * grace period, so a nearly-finished third answer was always thrown away.
   */
  const graceDeadline = Date.now() + config.stragglerGraceMs;
  while (pending.size > 0 && quorumResults.length >= config.minPanel) {
    const budget = Math.min(graceDeadline, panelDeadline) - Date.now();
    const ok = await collectOne(budget);
    if (!ok) break;
  }

  // Any member still running is left to finish on its own; its usage is already
  // logged by executeFallback, and nothing here awaits it.

  // Check if we have enough results
  if (quorumResults.length < config.minPanel) {
    throw new Error(
      `Fusion quorum failed: only ${quorumResults.length}/${config.minPanel} targets succeeded`
    );
  }

  // If only one result, return it directly
  if (quorumResults.length === 1) {
    return {
      response: new Response(JSON.stringify(quorumResults[0].response), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      selectedTarget: quorumResults[0].target,
      panelResults: quorumResults,
    };
  }

  // Build judge prompt
  const judgePrompt = buildJudgePrompt(body.messages, quorumResults);

  /**
   * The judge is a fresh question, not a continuation of the client's, so the
   * client's own parameters are dropped rather than inherited. Each of these
   * silently breaks judging: a `response_format` schema or a forced `tool_choice`
   * leaves no room for the "ANSWER_N" reply this parses; a small `max_tokens`
   * truncates the decision away; `n > 1` and `stop` distort it. The remaining
   * knobs (model routing, temperature and so on) stay.
   */
  const {
    tools: _tools,
    tool_choice: _toolChoice,
    response_format: _responseFormat,
    max_tokens: _maxTokens,
    max_completion_tokens: _maxCompletionTokens,
    n: _n,
    stop: _stop,
    stream_options: _streamOptions,
    ...judgeRest
  } = body;

  // The judge is sent through the same inbound translator as the original
  // request.  Anthropic input needs `content` blocks/string and does not accept
  // OpenAI-only knobs such as response_format, so build that dialect directly.
  const judgeBody = inboundFormat === "claude"
    ? {
        model: body.model,
        messages: [{ role: "user", content: judgePrompt }],
        stream: false,
        max_tokens: 512,
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
        ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
      }
    : {
        ...judgeRest,
        messages: [{ role: "user", content: judgePrompt }],
        stream: false,
        max_tokens: 512,
      };

  try {
    /**
     * The judge's own tokens are charged to the same combo and client key as the
     * panel. Passing no options here left the judge's spend — a full extra
     * request per fusion call — as an unattributed row in the usage log, so the
     * reported cost of a fusion combo was always short by the judge.
     */
    const judgeResult = await executeFallback([judgeTarget], judgeBody, inboundFormat, options);
    const judgeResponse = (await judgeResult.response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const judgeText = judgeResponse.choices?.[0]?.message?.content || "";

    // Parse judge decision (expects "ANSWER_N" in response)
    const match = judgeText.match(/ANSWER_(\d+)/i);
    const selectedIndex = match ? parseInt(match[1], 10) - 1 : 0;

    if (selectedIndex >= 0 && selectedIndex < quorumResults.length) {
      return {
        response: new Response(JSON.stringify(quorumResults[selectedIndex].response), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
        selectedTarget: quorumResults[selectedIndex].target,
        panelResults: quorumResults,
        judgeReasoning: judgeText,
      };
    }

    // Fallback to first result if judge parsing failed
    return {
      response: new Response(JSON.stringify(quorumResults[0].response), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      selectedTarget: quorumResults[0].target,
      panelResults: quorumResults,
      judgeReasoning: judgeText,
    };
  } catch (error: any) {
    // Judge failed — return first panel result
    console.warn(`[fusion] Judge failed: ${error.message}, using first panel result`);
    return {
      response: new Response(JSON.stringify(quorumResults[0].response), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      selectedTarget: quorumResults[0].target,
      panelResults: quorumResults,
    };
  }
}

/**
 * Flatten a chat `content` value to plain text.
 *
 * Content is a string in the simple case but an array of parts for multimodal
 * requests; interpolating that array into the prompt yields "[object Object]",
 * so the judge would be asked to grade a question it cannot read.
 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (typeof part === "string" ? part : part?.type === "text" ? part.text ?? "" : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Build judge prompt from panel results
 */
function buildJudgePrompt(
  originalMessages: any[],
  panelResults: Array<{ target: ResolvedTarget; response: any; latencyMs: number }>
): string {
  const lastUserMsg = [...(originalMessages ?? [])].reverse().find((m) => m.role === "user");
  const userQuery = textOf(lastUserMsg?.content) || "(no query)";

  const answers = panelResults
    .map((result, i) => {
      const message = result.response?.choices?.[0]?.message;
      // Reasoning models can return an empty `content` alongside their thinking;
      // grading "(empty)" against a real answer would throw the pick.
      const text = textOf(message?.content) || textOf(message?.reasoning_content) || "(empty)";
      /**
       * The address the member was reached by, not the registry id. Every
       * compatible endpoint shares the id `custom`, so a judge shown that
       * cannot tell two gateway members apart — and the label would not match
       * the combo member the user actually wrote.
       */
      const label = result.target.address ?? `${result.target.provider}/${result.target.model}`;
      return `ANSWER_${i + 1} (from ${label}, ${result.latencyMs}ms):\n${text}`;
    })
    .join("\n\n---\n\n");

  return `You are a judge evaluating multiple AI responses to select the best one.

User's query:
${userQuery}

Below are ${panelResults.length} responses from different models:

${answers}

Evaluate all responses and select the best one based on:
- Accuracy and correctness
- Completeness and detail
- Clarity and readability
- Relevance to the query

Respond with ONLY the answer identifier (e.g., "ANSWER_1", "ANSWER_2", etc.) followed by a brief reason (1-2 sentences).

Your decision:`;
}
