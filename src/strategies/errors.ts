import type { ErrorClassification } from "../types.js";
import { isPassExhausted } from "./comboMemory.js";

/**
 * Whether the next target serves the *same model* or a *different* one.
 *
 * It decides how much of a 4xx is worth retrying, and the two cases genuinely
 * differ:
 *
 *  - `same-model` is the ordinary direct case. Every target is another key of
 *    the same provider serving the same model, so a 400 or 404 is a property of
 *    the request or the model and will be identical on the next key. Retrying
 *    wastes a round trip and records a failure against a connection that is
 *    fine, which damps its balancing weight.
 *  - `distinct-models` is a combo. Each member is a different model, often on a
 *    different provider, so a 404 on the first says nothing about the second —
 *    it is exactly the situation fallback exists for. Only errors that are
 *    plainly about the request itself (auth, a malformed body) still stop the
 *    chain, because those repeat identically on every member.
 */
export type FallbackScope = "same-model" | "distinct-models";

/**
 * Classify error and determine if should fallback + cooldown duration
 */
export function classifyError(
  status: number,
  responseBody?: any,
  headers?: Headers,
  scope: FallbackScope = "same-model"
): ErrorClassification {
  // Retry-After header parsing
  let retryAfter: string | null = null;
  if (headers) {
    const retryAfterHeader = headers.get("Retry-After");
    if (retryAfterHeader) {
      const seconds = parseInt(retryAfterHeader, 10);
      if (isFinite(seconds)) {
        retryAfter = new Date(Date.now() + seconds * 1000).toISOString();
      } else {
        // Try parsing as date
        const date = new Date(retryAfterHeader);
        if (!isNaN(date.getTime())) {
          retryAfter = date.toISOString();
        }
      }
    }
  }

  /**
   * Rate limit.
   *
   * Most 429s are a momentary throttle that clears within a minute, so they get
   * a 1-minute cooldown. But some providers answer 429 for an exhausted
   * allowance — "insufficient balance", an out-of-quota plan — which will not
   * clear in a minute. Those get an hour, matching the `402` path, so a combo
   * does not put the member first again the moment the minute lapses.
   *
   * A server-named `Retry-After` wins. Google Code Assist also *tells us* when a
   * limit resets, in `error.details` — a `RetryInfo` with `retryDelay` or a
   * metadata `quotaResetDelay` — and for an ordinary rate limit that is under a
   * second, where a flat minute was far too long. Honouring it keeps a single
   * throttled call from parking the account for a whole minute.
   */
  if (status === 429) {
    const detailDelay = googleRetryDelayMs(responseBody);
    const waitMs = retryAfter ? 0 : detailDelay ?? (isPassExhausted(errorText(responseBody)) ? 3_600_000 : 60_000);
    return {
      shouldFallback: true,
      cooldownMs: waitMs,
      retryAfter,
    };
  }

  /**
   * A rejected credential → no fallback, in either scope.
   *
   * The same credential is rejected wherever the request goes, so retrying it
   * changes nothing.
   */
  if (status === 401) {
    return {
      shouldFallback: false,
      cooldownMs: 0,
      retryAfter: null,
    };
  }

  /**
   * A 403 is mostly auth, but not always.
   *
   * Some providers report a valid key that simply is not entitled to a
   * particular *model* this way — a free tier that does not include `gpt-4o`,
   * a subscription-only model, a plan gate worded as "action plan limited".
   * That is a property of the model, not the credential, so inside a combo of
   * different models the next member is genuinely worth trying. Across sibling
   * keys of one model it is not: the same key tier, or another one of the same
   * tier, will refuse identically — and retrying an auth failure there only
   * burns a slot.
   */
  if (status === 403) {
    return {
      shouldFallback: scope === "distinct-models",
      cooldownMs: 0,
      retryAfter: null,
    };
  }

  /**
   * 410 Gone — the model was retired upstream, permanently.
   *
   * NVIDIA and Ollama Cloud answer a removed model this way rather than with a
   * 404. Like a 404 it will never be there again on this provider, so a combo
   * should move on; unlike a 404 there is nothing worth retrying even on
   * another key of the same model, because the whole model is gone. Retrying it
   * forever is the "corpse burns a fallback slot on every request" failure, so
   * the model is also retired out of the connection's own list (see
   * `retireReportedModel`), and this branch only decides the one request in
   * front of it.
   */
  if (status === 410) {
    return {
      shouldFallback: true,
      cooldownMs: 0,
      retryAfter: null,
    };
  }

  /**
   * A 404 is about the *model*, and that is scope-dependent.
   *
   * Against the next key of the same provider it is a dead end — the id does
   * not exist there either. Across a combo, where the next member is a
   * different model on a different provider, it is the single most valuable
   * case to retry: this is precisely the "first model is unavailable, use the
   * second" behaviour a combo implies, and stopping here instead is what made a
   * combo with a stale first member look like a combo that ignored its
   * fallbacks.
   */
  if (status === 404) {
    return {
      shouldFallback: scope === "distinct-models",
      cooldownMs: 0,
      retryAfter: null,
    };
  }

  /**
   * A 400 is the request, not the model — unless the body says otherwise.
   *
   * A malformed payload, an unsupported parameter or a tool_choice with no
   * tools fails identically on every member, so a combo must not burn through
   * all of them. But two kinds of 400 are about the *model* rather than the
   * request, and in a combo the next member may well be fine:
   *
   *  - the model is missing ("model not found", "not supported"), which some
   *    gateways spell as a 400 instead of a 404; and
   *  - the prompt is too long for this model's context window. The window is a
   *    property of the model, so a combo of different models is exactly where
   *    trying the next one pays off — a 270k-token member and a 1M-token member
   *    accept very different requests.
   *
   * Both are scoped to `distinct-models`. Across keys of one model neither
   * helps: the same model rejects the same request every time.
   */
  if (status === 400) {
    return {
      shouldFallback:
        scope === "distinct-models" &&
        (looksLikeMissingModel(responseBody, headers) ||
          looksLikeContextLimit(responseBody, headers)),
      cooldownMs: 0,
      retryAfter: null,
    };
  }

  // 422 is a schema/validation failure on the body — identical everywhere.
  if (status === 422) {
    return {
      shouldFallback: false,
      cooldownMs: 0,
      retryAfter: null,
    };
  }

  /**
   * Payment required. Two very different things wear this status code.
   *
   * An *exhausted pass* — "Pass allowance used up", "insufficient balance", a
   * lapsed free tier — will not clear in a few minutes; it clears when the
   * period rolls over or the operator tops up. The member should be demoted out
   * of the combo's way for a long while (and, separately, remembered across
   * requests — see `comboMemory`), so the cooldown here is measured in hours,
   * not minutes. A bare `402` with no such wording is treated as a gateway's
   * transient billing error and kept on the old five-minute cooldown.
   */
  if (status === 402) {
    return {
      shouldFallback: true,
      cooldownMs: isPassExhausted(errorText(responseBody)) ? 3_600_000 : 300_000, // 1h vs 5 min
      retryAfter: null,
    };
  }

  // Server errors → fallback with short cooldown
  if (status >= 500 && status < 600) {
    /**
     * A *per-model* capacity refusal does not bench the account.
     *
     * Gemini Code Assist answers `503 No capacity available for model X` for one
     * model while the same account serves another a moment later — and even an
     * id that answered 200 a minute ago can 503 on the next call. The request
     * still falls through to the next target, but a 30s account cooldown for a
     * shortage that is the *model's*, not the account's, took every other model
     * on the connection out of rotation with it. A plain 503 (the account or the
     * gateway is down) keeps its cooldown.
     */
    const capacityBlip = status === 503 && /no capacity|capacity available|overloaded/i.test(errorText(responseBody));
    return {
      shouldFallback: true,
      cooldownMs: capacityBlip ? 0 : status === 503 ? 30_000 : 10_000, // 503: 30s, others: 10s
      retryAfter,
    };
  }

  // 408 Request Timeout → fallback
  if (status === 408) {
    return {
      shouldFallback: true,
      cooldownMs: 5_000,
      retryAfter: null,
    };
  }

  // Unknown error → no fallback
  return {
    shouldFallback: false,
    cooldownMs: 0,
    retryAfter: null,
  };
}

/**
 * Whether a 400 is really "this model is not available here".
 *
 * Gateways disagree about how to report a model they do not serve — OpenAI
 * answers 404, others fold it into a 400 with `model not supported`, `the model
 * does not exist`, or `unknown model`. The distinction matters inside a combo:
 * a body-shaped 400 repeats on every member, while a model-shaped one is worth
 * the next member's chance.
 *
 * Both halves are required. "model" alone appears in plenty of request errors
 * ("model is required", "model must be a string"), and treating those as a
 * missing model would march a malformed request through every member.
 */
function looksLikeMissingModel(responseBody?: any, headers?: Headers): boolean {
  const text = errorText(responseBody);
  if (!text) return false;
  if (!/model/i.test(text)) return false;
  return /not\s*found|does\s*not\s*exist|no\s*such|not\s*supported|unsupported|unknown|not\s*available|does\s*not\s*have\s*access|invalid\s*model/i.test(
    text
  );
}

/**
 * Whether a 400 says the prompt is too long for this model.
 *
 * Providers word this differently — "maximum context length is N tokens",
 * "context_length_exceeded", "the prompt is too long", "reduce the length of the
 * messages", "input exceeds" — so a couple of well-chosen patterns cover the
 * common ones. The check is deliberately narrow: it must read as a *length*
 * complaint about the input, not just mention tokens, or an unrelated 400 that
 * happens to contain the word "tokens" would march a doomed request through
 * every combo member.
 */
function looksLikeContextLimit(responseBody?: any, headers?: Headers): boolean {
  const text = errorText(responseBody);
  if (!text) return false;
  /**
   * A per-model output cap is the other face of "this window is too small".
   *
   * Some upstreams reject a large `max_completion_tokens`/`max_tokens` with a
   * 400 that names the model — "max_completion_tokens is limited to 32768 for
   * deepseek-v4.1-flash-1017". The caller did nothing wrong and the request is
   * valid; only *this* model's ceiling is too low, and a combo member with a
   * larger one can serve the same request. Treated like a context limit so the
   * chain advances instead of dying on the first member (before this, a 400
   * with no "model not found" wording stopped the whole combo).
   */
  if (/(max(imum)?[_ ]?(completion[_ ]?)?tokens?)[^.]{0,60}(limit|exceed|max|at most|<=|≤)|\b(limit|maximum)\b[^.]{0,40}max(imum)?[_ ]?(completion[_ ]?)?tokens?/i.test(text)) {
    return true;
  }
  return (
    /context[_ ]length[_ ]exceeded|maximum context length|max(imum)?[_ ]?tokens/i.test(text) ||
    /(prompt|input|messages?|request)[^.]{0,40}(too (long|large|big)|exceed(s|ed)?)/i.test(text) ||
    /reduce the length of (the )?(messages|prompt|input|conversation)/i.test(text)
  );
}

/** The error body as text, whether it arrived as a string, an object or a JSON blob. */
function errorText(responseBody?: any): string {
  if (!responseBody) return "";
  return typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody);
}

/**
 * The reset delay Google names in a 429, in milliseconds, when it gives one.
 *
 * Code Assist puts it in `error.details`: a `RetryInfo` whose `retryDelay` is a
 * protobuf Duration string ("0.628s"), or an `ErrorInfo` whose `metadata` carries
 * `quotaResetDelay` ("628.916725ms"). Both describe a *per-model throttle* that
 * clears in well under a second — far shorter than the flat minute a bare 429
 * got. `>= 0` only; an unparseable or absent value returns undefined so the
 * caller falls back to its own default.
 */
function googleRetryDelayMs(responseBody?: any): number | undefined {
  if (!responseBody) return undefined;
  let payload: any;
  try {
    payload = typeof responseBody === "string" ? JSON.parse(responseBody) : responseBody;
  } catch {
    return undefined;
  }
  const details: any[] = Array.isArray(payload?.error?.details) ? payload.error.details : [];

  /** A Duration ("12.5s", "0.628s") or a Go duration ("628.916725ms", "1.2s"). */
  const parse = (raw: unknown): number | undefined => {
    if (typeof raw !== "string") return undefined;
    const s = raw.trim().toLowerCase();
    const duration = s.match(/^(\d+(?:\.\d+)?)s$/);
    if (duration) return Math.round(parseFloat(duration[1]) * 1000);
    const go = s.match(/^(\d+(?:\.\d+)?)(ms|µs|us|ns)$/);
    if (go) {
      const n = parseFloat(go[1]);
      const unit = go[2] === "ms" ? 1 : go[2] === "ns" ? 1e-6 : 1e-3;
      return Math.round(n * unit);
    }
    return undefined;
  };

  for (const d of details) {
    if (!d || typeof d !== "object") continue;
    const direct = parse(d.retryDelay);
    if (direct !== undefined) return direct;
    const viaMeta = parse(d.metadata?.quotaResetDelay);
    if (viaMeta !== undefined) return viaMeta;
  }
  return undefined;
}

/**
 * Check if connection is in cooldown
 */
export function isInCooldown(cooldownUntil: string | null): boolean {
  if (!cooldownUntil) return false;
  return new Date(cooldownUntil).getTime() > Date.now();
}

/**
 * Calculate cooldown until timestamp
 */
export function calculateCooldownUntil(cooldownMs: number): string {
  return new Date(Date.now() + cooldownMs).toISOString();
}

/**
 * Resolve a classification into the timestamp to store, or null for no cooldown.
 *
 * A Retry-After header wins over the computed duration, which is why a 429 with
 * that header reports `cooldownMs: 0` — callers must not read that as "no
 * cooldown", or a rate-limited connection stays in rotation.
 */
export function resolveCooldownUntil(
  classification: ErrorClassification
): string | null {
  if (classification.retryAfter) return classification.retryAfter;
  if (classification.cooldownMs > 0) {
    return calculateCooldownUntil(classification.cooldownMs);
  }
  return null;
}
