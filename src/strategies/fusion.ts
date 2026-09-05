import type { ResolvedTarget, FusionTuning } from "../types.js";
import { executeFallback, type FallbackResult } from "./fallback.js";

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

/**
 * Fusion strategy: parallel panel + judge picks best
 */
export async function executeFusion(
  targets: ResolvedTarget[],
  judgeTarget: ResolvedTarget,
  body: any,
  tuning?: FusionTuning,
  inboundFormat: "openai" = "openai"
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
  const panelPromises = targets.map(async (target) => {
    const startTime = Date.now();
    try {
      const result = await executeFallback([target], body, inboundFormat);
      const responseJson = await result.response.json();
      return {
        target,
        response: responseJson,
        latencyMs: Date.now() - startTime,
        error: null,
      };
    } catch (error: any) {
      return {
        target,
        response: null,
        latencyMs: Date.now() - startTime,
        error: error.message,
      };
    }
  });

  // Wait for quorum with grace period
  const quorumResults: Array<{
    target: ResolvedTarget;
    response: any;
    latencyMs: number;
  }> = [];
  const startTime = Date.now();

  for (const promise of panelPromises) {
    const result = await Promise.race([
      promise,
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              target: null,
              response: null,
              latencyMs: config.panelHardTimeoutMs,
              error: "timeout",
            }),
          config.panelHardTimeoutMs
        )
      ),
    ]);

    if ((result as any).response) {
      quorumResults.push(result as any);
    }

    // Check if quorum reached
    if (quorumResults.length >= config.minPanel) {
      // Wait for stragglers
      const elapsed = Date.now() - startTime;
      const remaining = config.stragglerGraceMs - elapsed;

      if (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, remaining));

        // Collect stragglers
        for (const p of panelPromises) {
          const settled = await Promise.race([
            p,
            new Promise((resolve) => setTimeout(() => resolve(null), 100)),
          ]);
          if (
            settled &&
            (settled as any).response &&
            !quorumResults.some((r) => r.target.connection.id === (settled as any).target.connection.id)
          ) {
            quorumResults.push(settled as any);
          }
        }
      }

      break;
    }
  }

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

  // Execute judge
  const judgeBody = {
    ...body,
    messages: [{ role: "user", content: judgePrompt }],
    stream: false,
  };

  try {
    const judgeResult = await executeFallback([judgeTarget], judgeBody, inboundFormat);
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
 * Build judge prompt from panel results
 */
function buildJudgePrompt(
  originalMessages: any[],
  panelResults: Array<{ target: ResolvedTarget; response: any; latencyMs: number }>
): string {
  const lastUserMsg = [...originalMessages].reverse().find((m) => m.role === "user");
  const userQuery = lastUserMsg?.content || "(no query)";

  const answers = panelResults
    .map((result, i) => {
      const text = result.response.choices?.[0]?.message?.content || "(empty)";
      return `ANSWER_${i + 1} (from ${result.target.provider}/${result.target.model}, ${result.latencyMs}ms):\n${text}`;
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
