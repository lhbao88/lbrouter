/**
 * Unit checks for the three "value/context" helpers added with the ROI work:
 * `resolveContextWindow`, `estimateInputTokens`, `orderByContextFit`, and
 * `computeValueScore`. All four are pure functions, so no database or fake
 * upstream is needed.
 */
import { resolveContextWindow } from "../src/strategies/contextWindow.js";
import { estimateInputTokens } from "../src/net/promptDelta.js";
import { orderByContextFit } from "../src/strategies/fallback.js";
import { computeValueScore } from "../src/services/valueScore.js";
import type { ResolvedTarget } from "../src/types.js";

let pass = 0;
let fail = 0;
function check(label: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

// ── resolveContextWindow ────────────────────────────────────────────────────

check("exact id beats family rule", resolveContextWindow("gpt-4o") === 128_000, String(resolveContextWindow("gpt-4o")));
check("unknown id returns null", resolveContextWindow("made-up-model-xyz") === null);
check("claude family rule", resolveContextWindow("claude-sonnet-4-5") === 200_000, String(resolveContextWindow("claude-sonnet-4-5")));
check("gemini family rule", resolveContextWindow("gemini-2.5-pro") === 1_048_576, String(resolveContextWindow("gemini-2.5-pro")));
check("discovered value wins over the table", resolveContextWindow("gpt-4o", 5000) === 5000);
check("discovered 0 is ignored (falls to table)", resolveContextWindow("gpt-4o", 0) === 128_000);
check("reasoning family (o1)", resolveContextWindow("o1-preview") === 200_000, String(resolveContextWindow("o1-preview")));
check("gpt-5 family", resolveContextWindow("gpt-5-mini") === 400_000, String(resolveContextWindow("gpt-5-mini")));

// ── estimateInputTokens ─────────────────────────────────────────────────────

const tiny = { messages: [{ role: "user", content: "hi" }] };
const tinyEst = estimateInputTokens(tiny);
check("small prompt has a positive estimate", tinyEst > 0, String(tinyEst));

const big = { messages: [{ role: "user", content: "x".repeat(40_000) }] };
const bigEst = estimateInputTokens(big);
check("large prompt estimates larger than small", bigEst > tinyEst, `${bigEst} vs ${tinyEst}`);
check("~40k chars ≈ ~10k tokens", bigEst >= 8_000 && bigEst <= 12_000, String(bigEst));

check("a body with no messages estimates 0", estimateInputTokens({}) === 0);

// ── orderByContextFit ───────────────────────────────────────────────────────

function target(model: string, contextWindow: number | null): ResolvedTarget {
  return {
    provider: "p",
    model,
    connection: {} as any,
    proxy: null,
    contextWindow,
  };
}

const smallFirst = [target("small", 4_000), target("large", 200_000)];
const reordered = orderByContextFit(smallFirst, 10_000);
check(
  "a too-small member is moved behind a larger one",
  reordered[0].model === "large" && reordered[1].model === "small",
  reordered.map((t) => t.model).join(",")
);

const unknownFirst = [target("unknown", null), target("large", 200_000)];
const unknownOrdered = orderByContextFit(unknownFirst, 10_000);
check(
  "an unknown window is never moved",
  unknownOrdered[0].model === "unknown" && unknownOrdered[1].model === "large",
  unknownOrdered.map((t) => t.model).join(",")
);

const allFit = [target("a", 200_000), target("b", 128_000)];
check("no reorder when everything fits", orderByContextFit(allFit, 10_000)[0].model === "a");

// ── computeValueScore ───────────────────────────────────────────────────────

const cheap = computeValueScore({
  successRate: 95,
  avgLatencyMs: 800,
  priceInputPerMTokensMicros: 100_000, // $0.10/M
  priceOutputPerMTokensMicros: 200_000,
});
const dear = computeValueScore({
  successRate: 95,
  avgLatencyMs: 800,
  priceInputPerMTokensMicros: 5_000_000, // $5/M
  priceOutputPerMTokensMicros: 10_000_000,
});
check("a cheaper model scores higher than a dear one", (cheap ?? 0) > (dear ?? 0), `${cheap} vs ${dear}`);
check("score is within 0–100", (cheap ?? 0) >= 0 && (cheap ?? 0) <= 100, String(cheap));

check(
  "no success rate → null (never scored)",
  computeValueScore({ successRate: null, avgLatencyMs: 0, priceInputPerMTokensMicros: 100_000, priceOutputPerMTokensMicros: 100_000 }) === null
);
check(
  "no price → null (free is not 'value')",
  computeValueScore({ successRate: 95, avgLatencyMs: 0, priceInputPerMTokensMicros: 0, priceOutputPerMTokensMicros: 0 }) === null
);

console.log(`\n${pass} passing, ${fail} failing`);
if (fail > 0) process.exit(1);
