/**
 * A "value for money" score shown on the portal's model catalogue.
 *
 * The portal already surfaces the raw numbers a buyer weighs — success rate,
 * latency, and the per-token price split — but nothing turns them into one
 * verdict. A user faced with a dozen cards has to do the division in their
 * head; this collapses it into a 0–100 figure and, for one card, a "best value"
 * badge.
 *
 * The score is deliberately simple and explainable, because a number a user
 * cannot reverse-engineer is worse than no number: quality (success rate, with
 * latency as a mild speed bonus) divided by the blended token price, then
 * squashed onto a 0–100 scale. It is advisory, not billing, and `null` is the
 * honest answer when there is not enough data to say anything — a model that has
 * never served a request, or whose price is unset, must not be crowned.
 */

export interface ValueScoreInput {
  /** Rolling success rate 0–100, or null when the combo has never served a request. */
  successRate: number | null;
  /** Exponential moving average latency, ms. 0 = never measured. */
  avgLatencyMs: number;
  /** Micro-USD per million input tokens. */
  priceInputPerMTokensMicros: number;
  /** Micro-USD per million output tokens. */
  priceOutputPerMTokensMicros: number;
}

/**
 * The blended per-million price, in micro-USD.
 *
 * Coding-agent traffic is input-heavy (a whole conversation re-sent per turn),
 * so input is weighted three times output. A model priced only on one side
 * falls back to that side; both zero means "unpriced", which cannot be scored.
 */
function blendedPriceMicros(input: number, output: number): number | null {
  if (input > 0 && output > 0) return (input * 3 + output) / 4;
  if (input > 0) return input;
  if (output > 0) return output;
  return null;
}

/**
 * A quality figure in 0–100, from success rate and latency.
 *
 * Success rate is the headline; a healthy model that is also fast gets a small
 * bonus, and a slow one a small penalty, so "best value" is not just "cheapest
 * that mostly works". A null success rate yields 0 quality, which the caller
 * treats as "not enough data" rather than "bad".
 */
function qualityScore(successRate: number | null, avgLatencyMs: number): number | null {
  if (successRate === null) return null;
  const base = Math.max(0, Math.min(100, successRate));
  // Latency factor: 1.0 at ~1s, drifting up to +10 at 0ms and down to -20 at 10s.
  const latencyMs = avgLatencyMs > 0 ? avgLatencyMs : 0;
  const latencyFactor = Math.max(-20, Math.min(10, (1000 - latencyMs) / 500));
  return Math.max(0, Math.min(100, base + latencyFactor));
}

/**
 * The value score in 0–100, or null when there is nothing to score.
 *
 * Returns null in exactly two cases: no success rate (the combo has not served
 * traffic, so "best value" would be a guess), or no price (free combos are not
 * "value", they are "free" — the UI already says so). Every caller treats null
 * as "omit the badge and the figure", never as a low score.
 */
export function computeValueScore(opts: ValueScoreInput): number | null {
  const price = blendedPriceMicros(
    opts.priceInputPerMTokensMicros,
    opts.priceOutputPerMTokensMicros
  );
  if (price === null) return null;
  const quality = qualityScore(opts.successRate, opts.avgLatencyMs);
  if (quality === null) return null;

  // Price in micro-USD per million, so a $1/M model is 1,000,000. The 200k
  // divisor maps a $1/M model at quality 100 to score ~50, and a $0.10/M model
  // to ~91 — the cheap model wins, which is the whole point.
  const valuePerDollar = quality / (price / 200_000);
  return Math.max(0, Math.min(100, Math.round(valuePerDollar)));
}
