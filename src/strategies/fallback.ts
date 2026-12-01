import type { ProviderFormat, ResolvedTarget } from "../types.js";
import { getExecutor } from "../executors/index.js";
import { resolveProxyConfig } from "../net/resolveProxy.js";
import { paced, resolvePacing } from "../net/pacing.js";
import {
  translateRequest,
  translateResponse,
  getStreamTransformer,
  parseUsage,
} from "../translate/index.js";
import { assembleCompletion } from "../translate/stream.js";
import type { StreamUsage } from "../translate/index.js";
import { retireReportedModel, noteModelFailure, noteModelSuccess } from "./retire.js";
import {
  classifyError,
  calculateCooldownUntil,
  resolveCooldownUntil,
  type FallbackScope,
} from "./errors.js";
import { updateConnection, logUsage, recordConnectionResult, getConnectionById } from "../store/repos.js";
import { beginLiveRequest, finishLiveRequest } from "../store/liveTraffic.js";
import { ensureFreshConnection, OAuthRefreshError } from "../oauth/refresh.js";
import { getSettings } from "../settings.js";
import { estimateInputTokens } from "../net/promptDelta.js";
import { conversationKey, preferAffineGroups, rememberAffine, forgetAffine } from "./affinity.js";
import {
  demoteExhausted,
  rememberExhausted,
  forgetExhausted,
  isMemberSaturated,
} from "./comboMemory.js";
import {
  applyParamRepair,
  applyRememberedRepairs,
  describeRepair,
  planParamRepair,
  rememberParamRepair,
  repairKeys,
  type ParamRepair,
} from "./paramRecovery.js";

export interface FallbackResult {
  response: Response;
  target: ResolvedTarget;
  attempts: number;
  errors: string[];
  /**
   * The stream's failure, for callers that forward it to their own client.
   *
   * `response` is fielded synchronously, but the body is read later inside the
   * ReadableStream. That stream cannot advance the chain — fallback lives here —
   * so it hands the error back through this box instead, and the caller decides
   * whether to append it as an SSE error event before closing the body. Set
   * before `controller.error`/`close`, so the reader always sees it.
   */
  streamFailure?: { message: string; status: number };
}

export interface FallbackOptions {
  /** Combo name recorded in usage logs, when the call came through a combo. */
  combo?: string | null;
  /** Client API key recorded in usage logs, so spend is attributable. */
  apiKeyId?: string | null;
  /**
   * Client IP recorded on the usage row, so the Usage log can show whether
   * several accounts came from one machine. Absent in tests and any path with
   * no derivable address; the row then keeps NULL.
   */
  clientIp?: string | null;
  /**
   * Whether these targets are the same model behind several keys, or different
   * models sharing a combo. It decides how much of a 4xx is worth retrying —
   * see `FallbackScope`. Derived from the targets themselves when absent, so a
   * caller that does not know cannot get it wrong.
   */
  scope?: FallbackScope;
  /**
   * Headers the client sent that the upstream understands and the translated
   * body cannot carry.
   *
   * `anthropic-beta` is the case that matters: it is a request *header*, not a
   * field, and it gates features that change what a body means — notably a
   * one-hour `cache_control` TTL. The body's `anthropic_beta` is dropped by the
   * translator (an OpenAI upstream has no concept of it and a strict one
   * rejects the field), so without this the client silently got the default
   * five-minute TTL while believing it had asked for an hour.
   */
  extraHeaders?: Record<string, string>;
}

/**
 * Read the scope off the target list when the caller did not state one.
 *
 * Targets that all name the same provider/model are the same model behind
 * several keys — that is what `resolveDirectAll` produces, and what the
 * round-robin and weighted strategies rotate over. Any mix of provider or model
 * means the list came from a combo, where each member is its own model. A
 * single target is trivially "same model", and it has no next target anyway.
 */
function inferScope(targets: ResolvedTarget[]): FallbackScope {
  if (targets.length <= 1) return "same-model";
  const first = targets[0];
  return targets.every((t) => t.provider === first.provider && t.model === first.model)
    ? "same-model"
    : "distinct-models";
}

/**
 * Move members whose context window is known to be too small to the back.
 *
 * Only members with a known `contextWindow` smaller than the request are moved;
 * every other member keeps its position, and relative order is preserved within
 * both groups. Members with no window (null/absent) stay put — an unknown window
 * is "do not touch", never "assume small". Exported for tests.
 */
export function orderByContextFit(
  targets: ResolvedTarget[],
  inputTokens: number
): ResolvedTarget[] {
  if (targets.length < 2 || inputTokens <= 0) return targets;
  const fits: ResolvedTarget[] = [];
  const tooSmall: ResolvedTarget[] = [];
  for (const target of targets) {
    const window = target.contextWindow;
    if (typeof window === "number" && window > 0 && window < inputTokens) {
      tooSmall.push(target);
    } else {
      fits.push(target);
    }
  }
  // Nothing to reorder when every member fits (or none is known to be small).
  if (tooSmall.length === 0) return targets;
  return [...fits, ...tooSmall];
}

/**
 * How to name a target in an error the caller will read.
 *
 * `address` is the form the request actually used — `test-gateway/gpt-4o` — set
 * when a compatible endpoint's own prefix was the way in. Falling back to
 * `provider/model` is right everywhere the two agree, which is every registry
 * provider; for a compatible endpoint they do not, since all of them share the
 * registry id `custom`, and an error naming that tells the caller nothing about
 * which of their gateways failed.
 */
function targetLabel(target: ResolvedTarget): string {
  return target.address ?? `${target.provider}/${target.model}`;
}

/**
 * Whether an HTTP status is the client's/request's fault, not the connection's.
 *
 * A 400 (malformed body, unsupported parameter), 404 or 422 (a model this key
 * does not serve, a bad path) is a property of the request and repeats
 * identically on the same key — logging it as a connection failure damps a
 * healthy key's balancing weight for something it did nothing wrong. Auth
 * (401/403), rate limits (429) and 5xx are deliberately excluded: those are the
 * credential, the quota or the upstream itself, and should count against health.
 */
/**
 * The `anthropic-beta` header an Anthropic upstream needs for a long cache.
 *
 * The caller's own value is kept and the extended-TTL beta appended, never
 * replacing it: a client that already asked for some other beta — and one of
 * its own beyond the TTL — must not lose it to this router's setting. An
 * unset value just becomes the one beta.
 */
const EXTENDED_CACHE_TTL_BETA = "extended-cache-ttl-2025-04-11";

function cacheBetaHeaders(
  caller: Record<string, string> | undefined,
  ttlLong: boolean
): Record<string, string> | undefined {
  if (!ttlLong) return caller;
  const existing = caller?.["anthropic-beta"];
  const betas = existing ? existing.split(",").map((b) => b.trim()).filter(Boolean) : [];
  if (!betas.includes(EXTENDED_CACHE_TTL_BETA)) betas.push(EXTENDED_CACHE_TTL_BETA);
  return { ...(caller ?? {}), "anthropic-beta": betas.join(",") };
}

function isClientFault(status: number): boolean {
  return status === 400 || status === 404 || status === 422;
}

/**
 * Fallback strategy: try targets sequentially until one succeeds
 */
export async function executeFallback(
  targets: ResolvedTarget[],
  body: any,
  inboundFormat: ProviderFormat = "openai",
  options: FallbackOptions = {}
): Promise<FallbackResult> {
  if (targets.length === 0) {
    throw new Error("No targets available");
  }

  const combo = options.combo ?? null;
  const apiKeyId = options.apiKeyId ?? null;
  const clientIp = options.clientIp ?? null;
  const scope = options.scope ?? inferScope(targets);
  const errors: string[] = [];
  /**
   * Read once per request, like the balancer's settings.
   *
   * Applies only to a Claude outbound body; every other format ignores it. See
   * `applyAutoCacheBreakpoints` for why an OpenAI caller needs it done for it.
   */
  const settings = getSettings();
  const cacheTtlLong = settings.promptCacheTtl === "long";
  const cacheOptions = {
    autoCache: settings.promptCacheAuto,
    cacheFirstTurn: settings.promptCacheFirstTurn,
    cacheTtlLong,
  };
  /**
   * How long a conversation stays pinned to the account that served it.
   *
   * The operator's setting governs the ordinary five-minute cache. When this
   * request is going to be written into an hour-long cache — the setting, or a
   * caller's own `extended-cache-ttl` beta — the pin has to outlast it, or the
   * next turn lands on another account and re-pays the (2x) write.
   */
  const affinityWantsHour =
    cacheTtlLong || /extended-cache-ttl/.test(options.extraHeaders?.["anthropic-beta"] ?? "");
  const affinityTtl = Math.max(
    settings.cacheAffinityTtlSeconds * 1000,
    affinityWantsHour ? 3600 * 1000 : 0
  );
  // Reorder accounts only inside slots for the same upstream model. Model
  // selection and the strategy's fallback ladder remain unchanged.
  const keys = new Map<string, string | null>();
  const keyFor = (target: ResolvedTarget) => {
    const scope = JSON.stringify([apiKeyId, combo, target.provider, target.model, target.address ?? null]);
    if (!keys.has(scope)) keys.set(scope, conversationKey(body, scope));
    return keys.get(scope)!;
  };
  const affineOrdered = preferAffineGroups(targets, keyFor, affinityTtl);
  // A member that said "pass exhausted" on a recent request goes behind the
  // members that did not, for this combo, until the pass window expires. Applied
  // after affinity (which only reorders *within* a member's own group) so the
  // two never fight, and never removing anything: if every member is demoted the
  // chain still runs, just in a different order.
  const demoted = demoteExhausted(affineOrdered, combo, settings.passExhaustedTtlSeconds * 1000);
  // Context-aware routing: a member whose window is known to be too small for
  // this request goes to the back, so a larger model answers first instead of a
  // doomed round-trip. Runs last so affinity and pass-demotion keep their slots;
  // a member with no known window is never moved, so this can only miss, never
  // mis-route. See `orderByContextFit`.
  const ordered = settings.contextAwareRouting
    ? orderByContextFit(demoted, estimateInputTokens(body))
    : demoted;

  for (let i = 0; i < ordered.length; i++) {
    const target = ordered[i];
    const affinityKey = keyFor(target);
    const startTime = Date.now();

    /**
     * A pulse on the live-traffic view the moment a request begins, settled
     * when it ends. This is per *attempt* (one upstream call), which is what the
     * animation should show — a combo that fails over visibly tries again. The
     * completion is folded in by `record` below.
     */
    const liveSeq = beginLiveRequest({
      provider: target.address ? target.address.split("/")[0] : target.provider,
      model: targetLabel(target),
      combo,
    });

    const record = (
      status: number,
      latencyMs: number,
      error: string | null,
      usage?: {
        promptTokens: number;
        completionTokens: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        cacheWrite1hTokens?: number;
      },
      /**
       * Set when the upstream itself was fine and only the client went away.
       * Such a request is logged for visibility but must not count against the
       * connection's health, or a user hitting stop would demote a good key.
       */
      opts?: { blameUpstream?: boolean }
    ) => {
      logUsage({
        ts: new Date().toISOString(),
        combo,
        /**
         * Logged under the address the request was made with, not the registry
         * id. For a compatible endpoint those differ — every one of them has the
         * registry id `custom` — so a log built from `provider` showed
         * `custom/deepseek-v4.1-flash` for a model the caller had asked for as
         * `thehive/deepseek-ai/deepseek-v4.1-flash`, and the Usage tab's "By
         * provider" and "By model" panels merged every gateway into one row.
         */
        model: targetLabel(target),
        provider: target.address ? target.address.split("/")[0] : target.provider,
        connectionId: target.connection.id,
        proxyId: target.proxy?.id || null,
        apiKeyId,
        clientIp,
        status,
        latencyMs,
        promptTokens: usage?.promptTokens ?? 0,
        completionTokens: usage?.completionTokens ?? 0,
        cacheReadTokens: usage?.cacheReadTokens ?? 0,
        cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
        cacheWrite1hTokens: usage?.cacheWrite1hTokens ?? 0,
        error,
      });
      const ok = status >= 200 && status < 300;
      recordConnectionResult(target.connection.id, {
        // A client abort leaves health untouched: the upstream did its job.
        ok: ok || opts?.blameUpstream === false,
        latencyMs,
      });
      /**
       * Auto-cooldown: park a connection that keeps failing *upstream*.
       *
       * `classifyError` already hands a failing attempt a short cooldown, but a
       * flaky account returns the moment it lapses and burns another fallback
       * slot — every cycle. Once it has failed `autoCooldownThreshold` times in a
       * row it is parked for `autoCooldownMs`, so the healthier accounts serve
       * while it recovers. The success path clears `cooldownUntil` separately, so
       * a parked account that answers again is let back in immediately.
       *
       * Only real upstream faults count: a client error (400/404/422, marked
       * `blameUpstream: false`) is the request's fault, not the connection's.
       */
      /**
       * A capacity refusal is not the connection's fault.
       *
       * Gemini Code Assist answers 503 "No capacity available for model X" for
       * an individual model while the same account serves another model a
       * moment later — and, on this provider, a model that answered 200 a minute
       * ago can 503 on the next call. Counting that as an upstream fault let a
       * per-model capacity blip drive the whole account into auto-cooldown,
       * after which *every* model on it looked dead. The request still falls
       * through to the next target (that is `classifyError`'s job), but the
       * connection's health is spared so it keeps serving its working models.
       */
      const capacityBlip = status === 503 && /no capacity|capacity available|overloaded/i.test(error ?? "");
      const isUpstreamFault = !ok && opts?.blameUpstream !== false && !capacityBlip;
      if (isUpstreamFault && settings.autoCooldownThreshold > 0) {
        // recordConnectionResult just incremented the streak, so read it fresh.
        const fresh = getConnectionById(target.connection.id);
        if (fresh && fresh.stats.consecutiveFailures >= settings.autoCooldownThreshold) {
          updateConnection(fresh.id, {
            cooldownUntil: calculateCooldownUntil(settings.autoCooldownMs),
          });
        }
      }
      // Settle the live pulse so the view shows this attempt as finished.
      finishLiveRequest(liveSeq, {
        status,
        latencyMs,
        tokens: (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0),
      });
    };

    try {
      const executor = getExecutor(target.provider);
      // OAuth connections may hold an expired access token; refresh before use.
      const connection = await ensureFreshConnection(target.connection);
      const proxyConfig = resolveProxyConfig(connection);
      /**
       * The wire format for *this* model. Copilot spreads its catalogue across
       * three endpoints (chat / messages / responses) and picks per model, so
       * the request has to be translated and parsed for whichever one serves it.
       * Every other provider returns its single format here.
       */
      const outboundFormat = executor.formatFor(target.model);
      // Shape this account's traffic (concurrency, spacing, 429 backoff) before
      // it leaves. Keyed by connection so each account is gated on its own; a
      // no-op config (the API-key default) runs `fn` straight through.
      const pacing = resolvePacing(connection);

      const translatedBody = translateRequest(
        body,
        inboundFormat,
        outboundFormat,
        executor.defaultReasoningEffort(),
        // An OpenAI-format caller cannot express a cache breakpoint, so a
        // Claude upstream would re-bill its whole prefix at full price every
        // turn. The translator marks one for it — see applyAutoCacheBreakpoints.
        {
          autoCache: cacheOptions.autoCache,
          cacheFirstTurn: cacheOptions.cacheFirstTurn,
          cacheTtlLong: cacheOptions.cacheTtlLong,
          // A Reasoning item is only understood by a Responses upstream, and a
          // strict chat-completions one answers it with a 400.
          carryReasoning: outboundFormat === "openai-responses",
        }
      );
      /**
       * Every header this request goes out with, beyond what the executor builds.
       *
       * Two sources, in this order:
       *
       *  - the endpoint's own headers (`connection.headers`), which describe what
       *    *this server* requires of any caller — the relay that only answers a
       *    client identifying as a named coding agent, for instance. They are
       *    endpoint-level, so every key on the URL sends the same identity, and
       *    they are sent on the test and the model scan too.
       *  - the caller's `anthropic-beta`, last so it wins: a client that asked for
       *    a one-hour cache TTL stated something about its own request, while the
       *    endpoint map is a server quirk. Forwarded on every route into Claude —
       *    not only `/v1/messages` — so a chat-completions or Responses client
       *    routed here keeps what it asked for. Never sent to another format.
       */
      const extraHeaders = {
        ...connection.headers,
        ...(outboundFormat === "claude" ? cacheBetaHeaders(options.extraHeaders, cacheTtlLong) : options.extraHeaders),
      };

      /**
       * A parameter this endpoint refused on an earlier request is left out (or
       * re-spelled) before the request goes, so a client that always sets it —
       * every OpenAI SDK sets `temperature` by default — does not pay a 400 on
       * every call to a model that will not take it. See `paramRecovery`.
       *
       * Applied to the *translated* body, which is what actually ships: the
       * caller's field may have been renamed on the way (`stop_sequences` →
       * `stop`), and only the outbound shape knows which spelling is present.
       */
      const endpoint = { provider: target.provider, baseUrl: connection.baseUrl || "" };
      const pruned = applyRememberedRepairs(translatedBody, endpoint, target.model);

      /**
       * What the request had to give up to be served, when that happened.
       *
       * Two ways to get here: a verdict was earned on an earlier request and the
       * field is dropped before sending (`pruned`), or the upstream refuses it on
       * this one and the request is retried (set below). Either way it is written
       * into the usage row, not only the console — on a remote deployment the
       * dashboard's Usage tab *is* the log, and a parameter the caller set that
       * the router silently sent without is exactly the kind of thing that takes
       * an hour to explain otherwise.
       */
      let paramNote: string | null =
        pruned.length > 0
          ? (() => {
              const what = pruned.map(describeRepair).join(", ");
              // A rename serves the request under the other name; a drop serves
              // it without the field. The closing sentence has to say which.
              const renamed = pruned.some((r) => r.how === "rename");
              const served = renamed
                ? "The request was served with it under the other name."
                : `The request was served without ${pruned.length > 1 ? "them" : "it"}.`;
              return `Note: ${what} — this endpoint refused ${
                pruned.length > 1 ? "them" : "it"
              } before. ${served}`;
            })()
          : null;

      let response = await paced(connection.id, pacing, () =>
        executor.execute(
          target.model,
          translatedBody,
          connection.credentials,
          proxyConfig,
          connection.baseUrl,
          extraHeaders
        )
      );

      /** The body of the last request actually sent — a retry replaces it. */
      let shippedBody = translatedBody;

      // Some OpenAI-compatible models (notably TheHive's DeepSeek models)
      // reject non-streaming requests. Retry only that explicit contract error;
      // ordinary upstream failures must still follow the normal fallback rules.
      let retriedWithStream = false;
      let responseError: string | null = null;
      if (!response.ok) {
        responseError = await executor.parseError(response);
        if (!body.stream && /stream\s+must\s+be\s+true/i.test(responseError)) {
          const streamingBody = translateRequest(
            { ...body, stream: true },
            inboundFormat,
            outboundFormat,
            executor.defaultReasoningEffort(),
            // Same marking on the retry: it is the body that actually ships.
            {
              autoCache: cacheOptions.autoCache,
              cacheFirstTurn: cacheOptions.cacheFirstTurn,
              cacheTtlLong: cacheOptions.cacheTtlLong,
              carryReasoning: outboundFormat === "openai-responses",
            }
          );
          applyRememberedRepairs(streamingBody, endpoint, target.model);
          shippedBody = streamingBody;
          response = await paced(connection.id, pacing, () =>
            executor.execute(
              target.model,
              streamingBody,
              connection.credentials,
              proxyConfig,
              connection.baseUrl,
              extraHeaders
            )
          );
          retriedWithStream = true;
          responseError = response.ok ? null : await executor.parseError(response);
        }
      }

      /**
       * A 400 that names one parameter is worth another try without it.
       *
       * This endpoint refused a field, not the request: "`temperature` is
       * deprecated for this model", "response_format.type: Input should be
       * 'json_schema'", "'max_tokens' is not supported with this model. Use
       * 'max_completion_tokens' instead." Every other recovery the strategies own
       * is wrong for this — `classifyError` deliberately stops a combo on a
       * body-shaped 400, because marching a malformed request through every member
       * is worse than failing once, and a cooldown would punish a connection that
       * behaved exactly as configured. So the field is dropped, rewritten, or
       * renamed to the spelling the endpoint asked for, and the request is sent
       * again here, inside the same attempt.
       *
       * **Another try, not exactly one.** A real request can be refused on more
       * than one field in turn: a GPT-5 model refuses `max_tokens` (renamed, then
       * the retry is refused on `temperature` because only its default is
       * accepted). Fixing a single field per attempt fixed the cap and then handed
       * the temperature 400 to the caller, so the model stayed unusable. The loop
       * therefore keeps repairing as long as each attempt yields a *new* verdict
       * for a field still present — a repair always removes or re-spells
       * something, so there is no way to loop forever; the field set is the bound.
       *
       * A verdict is remembered only once a served request has confirmed it (a
       * `drop` is trusted as soon as it leaves a servable body; a `rename` only
       * once the attempt ends on a success). A `rename` whose attempt never
       * succeeded would otherwise send `max_completion_tokens` forever on every
       * later request, all failing, with no way back.
       */
      const repairedFields = new Set<string>();
      /**
       * Renames applied this attempt but not yet confirmed by a served request.
       *
       * A rename is proven by the attempt's *final* outcome, not by the next hop:
       * in a cascade (rename the cap, then drop the temperature) the retry after
       * the rename is still refused — on the other field — yet the rename was
       * right, and a later request must not have to earn it again. Confirmed once
       * the loop exits successfully; dropped if the attempt never succeeds.
       */
      const unprovenRenames: ParamRepair[] = [];
      while (
        !response.ok &&
        (response.status === 400 || response.status === 422) &&
        responseError
      ) {
        const repair = planParamRepair(response.status, responseError, shippedBody);
        /**
         * Only a *new* repair. A drop or rename removes or re-spells its field,
         * so re-planning the same field means no progress and the loop stops.
         *
         * A `json-schema-detail` repair is keyed per *missing member* instead: a
         * gateway that requires both `strict` and `name` names them together, and
         * each member is filled on its own pass — keying it by the field alone
         * filled one and then quit with the other still missing, which is exactly
         * the "fails once, passes on retry" report.
         */
        if (!repair) break;
        const keys = repairKeys(responseError, repair);
        if (keys.every((k) => repairedFields.has(k))) break;
        for (const k of keys) repairedFields.add(k);

        applyParamRepair(shippedBody, repair);
        const note = `Upstream refused '${repair.field}' (${response.status}); retried: ${describeRepair(repair)} — ${repair.reason.slice(0, 140)}`;
        paramNote = paramNote ? `${paramNote}
${note}` : note;
        console.warn(`[param-repair] ${targetLabel(target)} — ${note}`);
        response = await paced(connection.id, pacing, () =>
          executor.execute(
            target.model,
            shippedBody,
            connection.credentials,
            proxyConfig,
            connection.baseUrl,
            extraHeaders
          )
        );
        responseError = response.ok ? null : await executor.parseError(response);

        // A drop leaves a servable body the moment it is applied. A rename is
        // held until the attempt is seen to succeed (see `unprovenRenames`).
        if (repair.how === "rename") unprovenRenames.push(repair);
        else rememberParamRepair(endpoint, target.model, repair);
      }
      if (response.ok) {
        for (const rename of unprovenRenames) rememberParamRepair(endpoint, target.model, rename);
      }

      const latencyMs = Date.now() - startTime;

      // Handle error response
      if (!response.ok) {
        const errorText = responseError ?? (await executor.parseError(response));
        const classification = classifyError(
          response.status,
          errorText,
          response.headers,
          scope
        );

        const cooldownUntil = resolveCooldownUntil(classification);
        updateConnection(connection.id, {
          ...(cooldownUntil ? { cooldownUntil } : {}),
          lastError: errorText,
        });

        // A model the upstream says is gone will not answer next time either, so
        // switch it off before the next request pays the same round trip. Only a
        // definitive verdict acts (see `isModelRetired`); a bare 404 does not.
        retireReportedModel(connection.id, target.model, response.status, errorText);

        /**
         * Count this failure against the *model*, and switch it off when it keeps
         * happening — the per-model counterpart of connection auto-cooldown.
         *
         * A scanned catalogue lists ids the account cannot actually use (Gemini
         * Code Assist's codenames 429/503 on a free tier), and a bare 429 there
         * carries no detail to retire it by. Two *upstream* failures in a row on
         * one id — and nothing between them — is the account not being served
         * that id right now, so it drops out of rotation instead of burning a
         * round trip on every request. A client fault (400/422 malformed body,
         * 401/403 auth) is excluded: that is the caller's request, not the
         * model, and repeats on every id so disabling one would be wrong.
         */
        if (!isClientFault(response.status) && response.status !== 401 && response.status !== 403) {
          noteModelFailure(connection.id, target.model, response.status, errorText);
        }

        // A member that is out of allowance — an exhausted pass (402) or a
        // quota-shaped 429 ("insufficient balance") — is not a dead model: it
        // comes back when the period rolls over. It is not retired; it is
        // remembered, and the whole member is put behind the other combo
        // members on the next request until the window expires. Without this
        // the member was back at the head of the combo the moment its short
        // cooldown lapsed, paid a wasted round trip, and was pushed out again —
        // every cycle. A plain rate-limit 429 (which clears in seconds) is not
        // remembered: `isMemberSaturated` excludes it.
        if (isMemberSaturated(response.status, errorText)) {
          rememberExhausted(combo, target);
        }

        record(response.status, latencyMs, errorText, undefined, {
          // A client/request fault is not the connection's health problem, and
          // must not damp its balancing weight. A 400 (malformed body), 404/422
          // (a model this key does not serve) repeats identically on the next
          // key — `classifyError` already refuses to fall back on it — yet the
          // health hit fired regardless, so a client asking for the wrong model
          // slowly demoted a perfectly good key. Auth (401/403) and rate limits
          // (429) and 5xx still count: those are the connection/upstream itself.
          blameUpstream: isClientFault(response.status) ? false : undefined,
        });
        errors.push(`${targetLabel(target)}: ${errorText}`);

        /**
         * This key just failed on this conversation, so it is not the one to
         * bring back next turn. Without this the saved affinity outlived the
         * failure and `preferAffine` put a broken key first on the retry — while
         * the streamed path, which records only on success, kept working.
         */
        forgetAffine(affinityKey, connection.id);

        if (classification.shouldFallback && i < ordered.length - 1) {
          console.warn(
            `[fallback] Target ${i + 1}/${ordered.length} failed (${response.status}), trying next...`
          );
          continue;
        }

        /**
         * No fallback left, or this was the last target — surface the error.
         *
         * The reply is re-serialised so the client always sees an OpenAI-shaped
         * error object. When more than one target was tried, the message names
         * every one of them and what each said: reporting only the last hid the
         * others entirely, so a combo whose members failed for three different
         * reasons looked like a single failing model, and there was nothing to
         * act on. The last error still leads, because it is the one that ended
         * the chain.
         */
        const tried = errors.length;
        const message =
          tried > 1
            ? `All ${tried} targets failed:\n${errors
                .map((line) => ` • ${line}`)
                .join("\n")}`
            : errorText;

        return {
          response: new Response(
            JSON.stringify({
              error: {
                message,
                type: "upstream_error",
                code: response.status,
                // The address the caller used, not the registry id: for a
                // compatible endpoint those differ, and only theirs identifies
                // which gateway is being reported.
                provider: (target.address ?? target.provider).split("/")[0],
                // Structured alongside the message, so a client can read the
                // per-target verdicts without parsing the prose.
                ...(tried > 1 ? { attempts: errors } : {}),
              },
            }),
            {
              status: response.status,
              headers: { "Content-Type": "application/json" },
            }
          ),
          target,
          attempts: i + 1,
          errors,
        };
      }

      // Success — clear error state once
      if (connection.lastError || connection.cooldownUntil) {
        updateConnection(connection.id, { lastError: null, cooldownUntil: null });
      }
      // The member answered, so any earlier "pass exhausted" verdict about it is
      // spent: drop it now rather than let it demote a working member until the
      // window lapses.
      forgetExhausted(combo, target);
      // And this model answered, so its consecutive-failure streak is broken —
      // otherwise a run of past errors would disable it on the next lone failure.
      noteModelSuccess(connection.id, target.model);

      const isStreaming = body.stream || false;

      /**
       * The client wants one object but the upstream only speaks SSE.
       *
       * Reading such a response with .json() throws on the first `data:`/`event:`
       * line — the "Unexpected token 'e', \"event: res\"..." failure — so an SSE
       * body is translated to OpenAI chunks and folded back into the completion
       * the client asked for. Usage comes from the transformer's sink because
       * streamed counts only appear in the final events.
       *
       * A `forceStream` endpoint (Codex) answers a 2xx only in SSE, and a stream
       * retry re-requested one, so those are streams whatever the content-type
       * header says — some gateways label an SSE body `application/json` or omit
       * the header, and gating the assemble path on the header alone sent that
       * stream straight to `.json()`. The header, and a body sniff, only add the
       * case of an endpoint that streamed without being asked to.
       */
      if (!isStreaming) {
        const upstreamSaysSse = response.headers
          .get("content-type")
          ?.toLowerCase()
          .includes("text/event-stream") === true;

        // Known-stream endpoints need no sniff; otherwise read the body once and
        // decide by its shape rather than trusting the header.
        let raw: string | null = null;
        let treatAsSse = executor.forcesStream() || retriedWithStream || upstreamSaysSse;
        if (!treatAsSse) {
          raw = await response.text();
          treatAsSse = /^\s*(?:event|data):/m.test(raw);
        }

        if (treatAsSse) {
          const transformer = getStreamTransformer(outboundFormat);
          let streamUsage: StreamUsage | undefined;
          // Feed the sniffed text back in when the body was already drained;
          // otherwise the untouched stream is read directly.
          const source = raw === null ? response : new Response(raw, { headers: response.headers });
          const assembled = await assembleCompletion(
            transformer(source, (u) => (streamUsage = u))
          );

          /**
           * Usually the transformer already handed the counts to `streamUsage`.
           * When it did not, read the assembled usage through the one parser
           * every other path uses — this block used to spell the cache fields
           * out itself, which meant a provider spelling added to `readUsage`
           * (DeepSeek's `prompt_cache_hit_tokens`, say) was still missed here.
           */
          const usage = streamUsage ?? parseUsage({ usage: assembled.usage }, outboundFormat);
          if (!assembled.usage) {
            assembled.usage = {
              prompt_tokens: usage.promptTokens,
              completion_tokens: usage.completionTokens,
              total_tokens: usage.promptTokens + usage.completionTokens,
            };
          }

          record(200, Date.now() - startTime, paramNote, usage);

          rememberAffine(affinityKey, target.connection.id, affinityTtl, settings.cacheAffinityMaxEntries);

  
          return {
            response: new Response(JSON.stringify(assembled), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
            target,
            attempts: i + 1,
            errors,
          };
        }

        /**
         * A 2xx that is neither SSE nor parseable JSON.
         *
         * Some providers answer `200` with an empty body, or an interposed proxy
         * returns HTML. `JSON.parse` then throws, and — before this guard — the
         * throw landed in the outer catch, which recorded a transport failure and
         * put a 10s cooldown on a connection that had actually answered 200,
         * demoting a healthy key. Treated as an upstream content error for the
         * client without touching connection health.
         */
        let responseJson: any;
        try {
          responseJson = raw === null ? await response.json() : JSON.parse(raw);
        } catch {
          const detail = (raw ?? "").slice(0, 200) || "empty body";
          record(502, Date.now() - startTime, `upstream returned a 200 with an unparseable body: ${detail}`, undefined, {
            blameUpstream: false,
          });
          errors.push(`${targetLabel(target)}: upstream returned a 200 with an unparseable body`);
          if (i < ordered.length - 1) continue;
          return {
            response: new Response(
              JSON.stringify({
                error: {
                  message: "Upstream returned a 200 response with an unparseable (empty or non-JSON) body.",
                  type: "upstream_error",
                  code: 502,
                  provider: (target.address ?? target.provider).split("/")[0],
                },
              }),
              { status: 502, headers: { "Content-Type": "application/json" } }
            ),
            target,
            attempts: i + 1,
            errors,
          };
        }
        const usage = parseUsage(responseJson, outboundFormat);
        const finalResponse = translateResponse(responseJson, outboundFormat);

        /**
         * A 200 that carries an error instead of an answer.
         *
         * Aggregators (OpenRouter and others) return HTTP 200 with a body of
         * `{"error": {...}}` and no `choices` rather than a non-2xx status. Passed
         * through as a success, that reached the client as an empty 200 and
         * fallback never advanced to the next target because the status said "ok".
         * fusion already guards this; the direct path did not. Only an
         * error-shaped body with no usable choice is treated as a failure — a
         * legitimate tool-only turn has a choice with null content and must pass.
         */
        const hasChoice = Array.isArray(finalResponse?.choices) && finalResponse.choices.length > 0;
        if (!hasChoice && responseJson?.error) {
          const detail =
            (typeof responseJson.error === "string" ? responseJson.error : responseJson.error?.message) ||
            "upstream returned an error with a 200 status";
          const classification = classifyError(200, detail, response.headers, scope);
          record(502, latencyMs, `200 with error body: ${detail}`, undefined, { blameUpstream: false });
          errors.push(`${targetLabel(target)}: ${detail}`);
          if (classification.shouldFallback && i < ordered.length - 1) continue;
          return {
            response: new Response(
              JSON.stringify({
                error: {
                  message: detail,
                  type: "upstream_error",
                  code: 502,
                  provider: (target.address ?? target.provider).split("/")[0],
                },
              }),
              { status: 502, headers: { "Content-Type": "application/json" } }
            ),
            target,
            attempts: i + 1,
            errors,
          };
        }

        record(200, latencyMs, paramNote, usage);
        // This conversation now lives on this account: its next turn should
        // come back here while the prefix is still cached.
        rememberAffine(affinityKey, target.connection.id, affinityTtl, settings.cacheAffinityMaxEntries);

        return {
          response: new Response(JSON.stringify(finalResponse), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
          target,
          attempts: i + 1,
          errors,
        };
      }

      // Streaming — token counts are only known once the stream ends, so the
      // usage row is written by the stream's flush instead of up front.
      const transformer = getStreamTransformer(outboundFormat);
      let clientGone = false;
      // Filled in by the transformer as the final chunks arrive.
      let streamUsage: StreamUsage | undefined;
      /**
       * Why this stream ended, when it ended badly.
       *
       * Once a 200 and its headers are out, the chain cannot move to the next
       * target — the client already has a response. What it can do is say so:
       * filled in on a mid-stream upstream death and appended as an `error`
       * chunk before the body closes (see the tail of `start`), so an agent
       * that honours it can retry or fail loudly instead of reading a
       * truncated turn as a finished one.
       */
      let streamFailure: { message: string; status: number } | undefined;
      const stream = new ReadableStream({
        async start(controller) {
          let logged = false;
          try {
            for await (const chunk of transformer(response, (u) => (streamUsage = u))) {
              controller.enqueue(new TextEncoder().encode(chunk));
            }
            controller.close();
            record(200, Date.now() - startTime, paramNote, streamUsage);
            rememberAffine(affinityKey, target.connection.id, affinityTtl, settings.cacheAffinityMaxEntries);
            logged = true;
          } catch (error: any) {
            // Enqueueing into a cancelled stream throws, so check for the
            // client-disconnect case before blaming the upstream.
            if (clientGone) {
              if (!logged) {
                // 499 is the usual "client closed request" convention.
                record(499, Date.now() - startTime, "client disconnected", undefined, {
                  blameUpstream: false,
                });
                logged = true;
              }
              return;
            }
            /**
             * The upstream died mid-stream — a dropped socket, a reset, a
             * provider that answers 200 and then goes quiet. The client has a
             * 200 and a half-written body already: the chain cannot fall back
             * now, so the body is closed with an explicit error chunk rather
             * than cut off silently (see `streamFailure` above). The client is
             * told the same way for a plain socket error and an upstream
             * `error` chunk, because to it they are the same event.
             */
            const detail = error?.message ?? "upstream stream ended unexpectedly";
            console.warn(`[fallback] stream from ${targetLabel(target)} failed mid-response: ${detail}`);
            streamFailure = { message: `Upstream stream failed: ${detail}`, status: 502 };
            forgetAffine(affinityKey, target.connection.id);
            if (!logged) {
              record(502, Date.now() - startTime, `stream: ${detail}`);
              logged = true;
            }
            try {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ error: { message: streamFailure.message, type: "upstream_error", code: 502 } })}\n\n`
                )
              );
              controller.close();
            } catch {
              // The consumer went away between the check and here.
            }
          }
        },
        cancel() {
          // The consumer went away. Drop the upstream body so the socket is
          // released instead of being held until the provider times out.
          clientGone = true;
          response.body?.cancel().catch(() => {});
        },
      });

      return {
        response: new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          },
        }),
        target,
        attempts: i + 1,
        errors,
        streamFailure,
      };
    } catch (error: any) {
      const latencyMs = Date.now() - startTime;
      const message = error?.name === "TimeoutError" ? "Request timed out" : error.message;
      errors.push(`${targetLabel(target)}: ${message}`);
      forgetAffine(affinityKey, target.connection.id);

      /**
       * A lower layer may have already parked this connection for a reason it
       * understands better than we do — a permanent OAuth refresh failure sets a
       * 15-minute cooldown before throwing (see maybeRefreshConnection). Blindly
       * writing a 10-second cooldown here overwrote that, so a dead grant came
       * back into rotation after 10s and was retried on almost every request.
       * A refresh failure sets `lastError` itself; the short transient cooldown
       * is only applied when nothing longer is already in effect.
       */
      const isRefreshFailure = error instanceof OAuthRefreshError;
      const existing = getConnectionById(target.connection.id);
      const parkedUntil = existing?.cooldownUntil ? new Date(existing.cooldownUntil).getTime() : 0;
      const shortCooldown = calculateCooldownUntil(10_000);
      const keepExisting = isRefreshFailure || parkedUntil > new Date(shortCooldown).getTime();

      updateConnection(target.connection.id, {
        lastError: message,
        ...(keepExisting ? {} : { cooldownUntil: shortCooldown }),
      });

      record(0, latencyMs, message);

      if (i < ordered.length - 1) {
        console.warn(
          `[fallback] Target ${i + 1}/${ordered.length} threw (${message}), trying next...`
        );
        continue;
      }

      throw new Error(`All targets failed:\n${errors.join("\n")}`);
    }
  }

  throw new Error(`All targets failed:\n${errors.join("\n")}`);
}
