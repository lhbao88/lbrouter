/**
 * Repair a request the upstream rejected because of one *parameter*, and stop
 * paying for the same rejection on every later request.
 *
 * The router forwards a caller's body essentially as written: `fromOpenAI` and
 * `fromClaudeRequest` keep every field they do not themselves translate in
 * `_passthrough`, and the outbound translator puts that bag back verbatim. That
 * is what lets a field brouter has never heard of reach an endpoint that
 * understands it. It is also what makes brouter forward a field the endpoint
 * *refuses*, and the client gets a bare 400 for a request the upstream would
 * have served had one key been left out.
 *
 * Two real cases, both from an Anthropic-shaped model behind a Pydantic
 * (FastAPI) gateway:
 *
 *   - "`temperature` is deprecated for this model." — since the 2026-10-21
 *     schema, every current Claude model answers a 400 for `temperature`,
 *     `top_p` or `top_k`, even at their defaults. A client that sets one on
 *     every call (most OpenAI SDKs do) could not use such a model at all
 *     through this router.
 *   - "response_format.type: Input should be 'json_schema'" — the gateway only
 *     supports the schema form, and the caller asked for `json_object`.
 *
 * Neither is a broken credential, a dead model or a malformed request, so every
 * other recovery the strategies have — cooldown, fallback, retirement — either
 * does not apply or makes the situation worse (a 400 that is not model-shaped
 * deliberately stops the chain; see `classifyError`). The only thing that helps
 * is sending the request again without the offending field.
 *
 * So: on a 400 that names such a field, the field is removed and the request is
 * retried *once*, and the verdict is remembered per endpoint + model so later
 * requests do not pay another round trip. The memory expires and is bounded —
 * a gateway that starts accepting the field again (a deploy, a new model id)
 * recovers on its own.
 */

/**
 * Fields safe to omit when the upstream refuses them.
 *
 * Every entry is a sampling or presentation knob whose absence leaves a valid,
 * servable request — the endpoint then uses its own default. Deliberately not
 * included:
 *
 *  - `model`, `messages`/`input`, `stream`: the request itself.
 *  - `max_tokens`/`max_output_tokens`: dropping it changes how much of the
 *    answer survives, and Anthropic requires it. When an endpoint refuses it
 *    under *one name but accepts another*, it is renamed rather than dropped —
 *    see `RENAMABLE` and the `rename` repair kind.
 *  - `tools`/`tool_choice`: dropping them silently turns a tool-calling client
 *    into a chat client, and the failure that follows is far harder to read
 *    than the 400 it replaced.
 *  - `n` (a request for several choices): dropping it returns one, which the
 *    caller would read as the model having produced only one rather than as
 *    the request having been changed under it.
 *  - `response_format`: handled separately, because dropping it loses the
 *    "answer in JSON" instruction the caller gave — see `planParamRepair`.
 */
const DROPPABLE = [
  "temperature",
  "top_p",
  "top_k",
  "presence_penalty",
  "frequency_penalty",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "repetition_penalty",
  "min_p",
  "seed",
  "stop",
  "stop_sequences",
  "user",
  "service_tier",
  "parallel_tool_calls",
] as const;

/**
 * Where each droppable field lives once the body has been translated, per
 * outbound dialect.
 *
 * The repair runs on the *translated* body — that is what ships — and the
 * translators do not leave these fields at the top level:
 *
 *  - Gemini puts every sampling knob inside `generationConfig`, and renames
 *    them (`topP`, `stopSequences`). A `delete body.temperature` there removes
 *    nothing, so without this map the repair would look like it worked and the
 *    request would fail identically.
 *  - `/responses` has no `response_format`; `toResponses` folds it into
 *    `text.format`.
 *
 * An OpenAI- or Claude-shaped body is its own shape, so those two have no entry:
 * the field is at the top level and the default lookup finds it.
 *
 * `path` is a list of keys; the leaf is removed only if its parent object exists,
 * which is why an absent `generationConfig` is not created just to delete from it.
 */
const FIELD_PATHS: Record<string, string[]> = {
  temperature: ["generationConfig", "temperature"],
  top_p: ["generationConfig", "topP"],
  top_k: ["generationConfig", "topK"],
  stop: ["generationConfig", "stopSequences"],
  stop_sequences: ["generationConfig", "stopSequences"],
  presence_penalty: ["generationConfig", "presencePenalty"],
  frequency_penalty: ["generationConfig", "frequencyPenalty"],
  seed: ["generationConfig", "seed"],
  response_format: ["text", "format"],
};

/**
 * Read the value at `field`'s location, without assuming the shape.
 *
 * The top-level name is tried first and the dialect-specific path second, so a
 * body that happens to carry both spellings (Gemini's `generationConfig` beside
 * a stray top-level `temperature`) is still recognised.
 */
function readField(body: any, field: string): { parent: any; key: string } | null {
  if (body == null || typeof body !== "object") return null;

  if (body[field] !== undefined) return { parent: body, key: field };

  const path = FIELD_PATHS[field];
  if (!path) return null;
  let parent = body;
  for (const step of path.slice(0, -1)) {
    parent = parent?.[step];
    if (parent == null || typeof parent !== "object") return null;
  }
  const key = path[path.length - 1];
  return parent[key] !== undefined ? { parent, key } : null;
}

/** Whether `body` still carries `field`, in either spelling. */
function hasField(body: any, field: string): boolean {
  if (field === "stop" || field === "stop_sequences") {
    return Boolean(readField(body, "stop") || readField(body, "stop_sequences"));
  }
  return readField(body, field) !== null;
}

/**
 * Wording that means "this endpoint will not take this field", as distinct from
 * "this value is out of range".
 *
 * The distinction is the whole safety property here. "temperature must be
 * between 0 and 2" is the caller's mistake and dropping the field would hide it
 * behind a default the caller never chose; "temperature is deprecated /
 * not supported / not permitted / unknown" is a capability statement that will
 * be true again on the next request, and omitting the field is the only way to
 * serve the call at all.
 */
const REFUSAL =
  /deprecat|not\s+support|unsupport|unrecogni[sz]|unknown|not\s+permitted|not\s+allowed|not\s+accepted|extra\s+(inputs|fields?)|does\s+not\s+accept|doesn'?t\s+accept|is\s+not\s+available|no\s+longer\s+accepted|must\s+not\s+be\s+(set|specified|provided|present|included|sent)/i;

/**
 * Wording that means "this *value* is wrong", which must never be repaired.
 *
 * `REFUSAL` and this can both match one message — "unsupported temperature:
 * must be between 0 and 2" reads as a capability complaint to a word-match and
 * is really the caller's mistake. Dropping the field there would return an
 * answer sampled at the endpoint's default while the caller believes their own
 * value was used, which is silent and wrong; a range error is loud and is the
 * caller's to fix.
 *
 * Deliberately narrow. A bare `must be` is not enough: "`temperature` must not
 * be set for this model" is a capability statement wearing the same words, and
 * it *is* repairable. Every alternative here names a constraint on a value —
 * a bound, a type, a range — which a capability message never does.
 *
 * Checked only where a *drop* is about to be decided, not for the
 * `json_schema` rewrite: that message says "Input should be 'json_schema'",
 * which is a value-shaped phrasing naming a capability, and it is handled
 * before this test runs.
 */
const VALUE_ERROR =
  /must\s+be\s+(between|less|greater|within|at\s+(most|least)|<=|>=|an?\s+(int|integer|float|number|string|boolean|list|array|object))|should\s+be\s+(between|less|greater|within|at\s+(most|least))|out\s+of\s+range|range\s+of|too\s+(large|small|high|low|many|few)|exceed|cannot\s+be\s+(negative|zero|empty|less|greater)|invalid\s+value/i;

/** How a parameter is made acceptable. */
export type ParamRepair = {
  /** The outbound field to act on — `temperature`, `response_format`, ... */
  field: string;
  /**
   * `drop` omits the field. `rename` moves its *value* to another spelling the
   * endpoint names (`max_tokens` → `max_completion_tokens`) — dropping instead
   * would silently change how much of the answer survives, so the cap is kept,
   * just under the name this model accepts. `json-schema` rewrites a
   * `json_object` request into the schema form the endpoint says it requires,
   * because omitting it would drop the caller's request for JSON output.
   * `json-schema-detail` keeps the caller's own schema and only supplies the
   * members its validator insists on — a different failure with a different fix:
   * the form was right, the detail was incomplete.
   */
  how: "drop" | "rename" | "json-schema" | "json-schema-detail";
  /** For `rename`, the spelling the upstream asked for. Unused by the others. */
  to?: string;
  /** The upstream's own words, kept so the log says why this happened. */
  reason: string;
};

/**
 * A field this router can re-spell when an endpoint refuses the old name.
 *
 * One entry, not a per-model table: the replacement is chosen by the *upstream's
 * own words* (see `planParamRepair`), so brouter never guesses by model id. GPT-5
 * and the o-series reasoning models reject the legacy `max_tokens` cap and accept
 * only `max_completion_tokens`; most SDKs and agent CLIs still send `max_tokens`
 * on every call, which made such a model unusable through the router.
 */
const RENAMABLE: Record<string, string> = {
  max_tokens: "max_completion_tokens",
};

/**
 * Whether `text` names `field` as a whole token, not as part of a longer word.
 *
 * Lowercased so a provider that writes `Max_Completion_Tokens` still matches the
 * lowercase name brouter looks for; every field name passed here is lowercase,
 * so this only widens what is recognised.
 */
function names(text: string, field: string): boolean {
  return new RegExp(`(^|[^\\w.])${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w]|$)`).test(
    text.toLowerCase()
  );
}

/**
 * The distinct repair keys named by one error, so the retry loop can treat a
 * `json-schema-detail` repair once per *member* rather than once for the whole
 * `response_format` field.
 *
 * A gateway that requires both `strict` and `name` names them together; keying
 * the repair by the field alone made the loop consider it done after filling the
 * first. Ordinary drops/renames are keyed by their field alone — re-planning the
 * same field means no progress.
 */
export function repairKeys(text: string, repair: ParamRepair): string[] {
  if (repair.how === "json-schema-detail") {
    /**
     * Members are matched with a plain word boundary, not `names`. Pydantic
     * writes the loc as a *dot path* — `response_format.json_schema.strict` —
     * and `names` deliberately treats `.` as part of a token (so `gpt-4` cannot
     * match inside `gpt-4o`), which would make it miss every dotted member.
     */
    const keys = ["strict", "name", "description"]
      .filter((m) => new RegExp(`\\b${m}\\b`, "i").test(text))
      .map((m) => `${repair.field}.${m}`);
    /**
     * "Input should be True" is a *value* complaint about `strict`, distinct
     * from "Field required" — a body can be missing `strict` first and then be
     * refused for the `false` an earlier pass filled. Both are keyed the same
     * (`…strict`) unless the value case adds its own suffix, so the loop would
     * treat the second as already done. Give the flip its own key.
     */
    if (/input\s+should\s+be\s+`?true`?\b|must\s+be\s+true|should\s+be\s+true|only\s+(the\s+)?(value\s+)?true/i.test(text)) {
      keys.push(`${repair.field}.strict=true`);
    }
    if (keys.length) return keys;
  }
  return [repair.field];
}

/** The members of a `json_schema` entry brouter may fill, and how. */
type SchemaMember = "strict" | "name" | "description";

/**
 * Members of a `json_schema` entry that the error names as needing a value —
 * either because they are *absent* ("Field required") or because their value is
 * *wrong* for this endpoint ("Input should be True").
 *
 * Deliberately narrow: only members brouter can supply without inventing
 * anything about the caller's intent. A missing `strict` is filled with `false`
 * (OpenAI's documented default, "do not enforce") and `name` with a fixed label;
 * `schema` itself is never synthesized, because guessing an output shape would
 * be inventing a contract on the caller's behalf.
 */
function schemaMembersNeedingValue(text: string, entry: any): SchemaMember[] {
  if (!entry || typeof entry !== "object" || !("schema" in entry)) return [];

  const members: SchemaMember[] = [];
  // "Field required" / "missing" names an absent member — Pydantic's `loc` path
  // usually lands in the text as `response_format.json_schema.strict`.
  const required = /required|missing/i.test(text);
  if (strictWantsTrue(text, entry) || (!("strict" in entry) && required && /\bstrict\b/i.test(text))) {
    members.push("strict");
  }
  if (!("name" in entry) && required && /\bname\b/i.test(text)) members.push("name");
  if (!("description" in entry) && required && /\bdescription\b/i.test(text)) members.push("description");
  return members;
}

/**
 * Whether the error says `strict` must be `true` while the body carries another
 * value — a capability statement ("this endpoint only takes strict schemas"),
 * not the caller's mistake. Flipping `false` to `true` serves the request and
 * constrains the model more, never less.
 */
function strictWantsTrue(text: string, entry: any): boolean {
  return (
    entry &&
    typeof entry === "object" &&
    "schema" in entry &&
    "strict" in entry &&
    entry.strict !== true &&
    /\bstrict\b/i.test(text) &&
    /input\s+should\s+be\s+`?true`?\b|must\s+be\s+true|should\s+be\s+true|only\s+(the\s+)?(value\s+)?true/i.test(text)
  );
}

/**
 * Decide what to remove for a 400 the upstream answered with `errorText`.
 *
 * Only fields actually present in the body are considered — an error mentioning
 * `top_k` on a request that never sent one is talking about something else, and
 * reacting to it would change an unrelated request.
 *
 * `stop` and `stop_sequences` are the same idea in two dialects, so either
 * spelling in the error selects whichever one this body carries.
 */
export function planParamRepair(status: number, errorText: string, body: any): ParamRepair | null {
  /**
   * 400 and 422 both mean "this body was rejected".
   *
   * 422 is not redundant here: the wording these repairs key on —
   * `response_format.type: Input should be 'json_schema'` — is Pydantic v2's
   * `ValidationError` text, and FastAPI (the usual way an Anthropic-shaped model
   * is put on a public endpoint) answers validation failures with 422, not 400.
   * Matching only 400 would fix half the deployments and silently not the other
   * half, which is the worse of the two outcomes.
   */
  if ((status !== 400 && status !== 422) || !errorText || !body || typeof body !== "object") {
    return null;
  }
  const text = errorText;

  /**
   * The structured-output block, in either form the caller may have sent.
   *
   * Two failures live here and want opposite fixes, so the order matters: a
   * body already in the schema form whose *detail* is incomplete takes the
   * first branch and keeps the caller's schema; only a `json_object` request
   * that the endpoint will not take is rewritten, and then only because there
   * is no schema to preserve.
   *
   * The caller's format may still be at `response_format` (an OpenAI or Claude
   * upstream) or already folded into `text.format` (`/responses`); either is
   * the same request, so either is repairable.
   */
  const wireFormat = readField(body, "response_format");
  const emitted = wireFormat ? wireFormat.parent[wireFormat.key] : undefined;
  const isObjectForm = typeof emitted === "object" && emitted?.type === "json_object";
  const isSchemaForm = typeof emitted === "object" && emitted?.type === "json_schema";

  /**
   * The schema form is right, its detail is incomplete.
   *
   * "response_format.json_schema.strict: Field required" is not a refusal of
   * `json_object` — the caller already sent a schema, and more importantly a
   * schema *they chose*. Replacing it with a permissive object schema would
   * discard that shape and let the model answer anything, so the repair fills
   * in only what the validator asked for and leaves the caller's schema intact.
   * Checked before the `json_object` branch because the two are mutually
   * exclusive but only this one can be triggered by a body that is already in
   * the form the endpoint wants.
   */
  if (isSchemaForm && /json_schema|response_?format|text\.format/i.test(text)) {
    const members = schemaMembersNeedingValue(text, emitted.json_schema);
    if (members.length > 0) {
      return { field: "response_format", how: "json-schema-detail", reason: text.slice(0, 300) };
    }
  }

  /**
   * The caller asked for `json_object` and the endpoint only speaks schemas.
   *
   * The rewrite is a last resort, kept for a body that carries no schema to
   * preserve; a caller that supplied one takes the branch above instead.
   */
  if (
    isObjectForm &&
    /response_?format|text\.format/i.test(text) &&
    /json_schema/i.test(text)
  ) {
    return { field: "response_format", how: "json-schema", reason: text.slice(0, 300) };
  }

  if (!REFUSAL.test(text)) return null;
  if (VALUE_ERROR.test(text)) return null;

  /**
   * A field the endpoint refuses under one name and accepts under another.
   *
   * Placed inside the refusal guards on purpose: the per-model cap message
   * ("max_completion_tokens is limited to 32768") contains no refusal wording,
   * so it has already returned above and can never be mistaken for a rename —
   * that is a ceiling, not a spelling, and is `looksLikeContextLimit`'s case.
   *
   * Both names must appear in the error. The endpoint naming the replacement is
   * what makes the rewrite ours to perform; a message that only names the old
   * field says nothing about what to put in its place. `names` cannot confuse the
   * two: `max_tokens` is not a substring of `max_completion_tokens`, and the
   * regex demands a non-word character before a match, so neither name matches
   * inside the other.
   */
  for (const [from, to] of Object.entries(RENAMABLE)) {
    if (body[from] === undefined) continue;
    if (!names(text, from) || !names(text, to)) continue;
    return { field: from, how: "rename", to, reason: text.slice(0, 300) };
  }

  for (const field of DROPPABLE) {
    if (!hasField(body, field)) continue;
    if (!names(text, field)) continue;
    return { field, how: "drop", reason: text.slice(0, 300) };
  }

  return null;
}

/**
 * Apply a repair to an outbound body in place.
 *
 * Removal goes through {@link readField}, so a Gemini body's
 * `generationConfig.temperature` is what is deleted — a `delete
 * body.temperature` would report success and change nothing.
 *
 * `stop`/`stop_sequences` remove whichever spelling is actually on the body, so
 * the remembered field name from one dialect still works on the other.
 */
export function applyParamRepair(body: any, repair: ParamRepair): void {
  if (repair.how === "rename") {
    /**
     * Top level only, and it must return here: the json-schema code below writes
     * `body.response_format` unconditionally, so a rename that fell through
     * would inject a spurious `response_format` onto a chat body.
     *
     * A rename has no dialect-nested spelling — on a Gemini body the cap lives at
     * `generationConfig.maxOutputTokens`, where `body.max_tokens` is absent, so
     * this is a harmless no-op there.
     */
    if (!repair.to || body[repair.field] === undefined) return;
    // The caller's own value under the new name wins; only fill it if absent.
    if (body[repair.to] === undefined) body[repair.to] = body[repair.field];
    delete body[repair.field];
    return;
  }

  if (repair.how === "drop") {
    const names = repair.field === "stop" || repair.field === "stop_sequences"
      ? ["stop", "stop_sequences"]
      : [repair.field];
    for (const name of names) {
      const hit = readField(body, name);
      if (hit) delete hit.parent[hit.key];
    }
    return;
  }

  const wireFormat = readField(body, "response_format");
  const emitted = wireFormat ? wireFormat.parent[wireFormat.key] : body.response_format;

  /**
   * The schema form was already right; give each named member a value the
   * endpoint will accept and change nothing else.
   *
   * Everything the caller sent — their `name`, their `description`, above all
   * their `schema` — is left exactly as it is. This is the difference between
   * "make the request valid" and "make the request different", and only the
   * first is ours to do.
   */
  if (repair.how === "json-schema-detail") {
    const target = emitted && typeof emitted === "object" ? emitted : {};
    const detail = target.json_schema && typeof target.json_schema === "object" ? target.json_schema : {};
    /**
     * Fill every member this reason names, not just the first. A validator that
     * requires both `strict` and `name` reports them together; filling one and
     * returning would leave the other for a second round trip.
     *
     * `strict` is the one member whose *existing* value may also be wrong: a
     * gateway can reject `strict: false` with "Input should be True", and a
     * filled `false` from an earlier pass then has to be flipped. `name` and
     * `description` are only ever filled when absent — an existing value there
     * is the caller's.
     */
    if (strictWantsTrue(repair.reason, detail)) detail.strict = true;
    for (const member of repairKeys(repair.reason, repair)) {
      const field = member.slice(repair.field.length + 1);
      // An absent `strict` takes OpenAI's documented default, `false`; only the
      // value complaint above flips it to `true`.
      if (field === "strict" && detail.strict === undefined) detail.strict = false;
      if (field === "name" && detail.name === undefined) detail.name = "response";
      else if (field === "description" && detail.description === undefined) {
        detail.description = "Structured output requested by the client.";
      }
    }
    target.json_schema = detail;
    if (wireFormat) wireFormat.parent[wireFormat.key] = target;
    else body.response_format = target;
    return;
  }

  /**
   * A rewrite replaces the form wherever the caller's `json_object` actually
   * sits, rather than adding a second, top-level `response_format` beside a
   * `text.format` that is still the old one.
   *
   * A permissive object schema keeps the "reply with JSON" instruction the
   * caller gave with `json_object`, which is all that type promises. It is not
   * OpenAI's strict mode (no `additionalProperties: false`, no `required`), and
   * it does not impose a shape — the endpoint's own validator only asked that
   * the field be the schema form.
   */
  const replacement = {
    type: "json_schema",
    json_schema: {
      name: "response",
      schema: { type: "object", additionalProperties: true },
    },
  };
  if (wireFormat) wireFormat.parent[wireFormat.key] = replacement;
  else body.response_format = replacement;
}

/**
 * One phrasing of what a repair did, for both the console and the usage row.
 *
 * Kept in one place so the two call sites that used to spell it out separately
 * (`applyRememberedRepairs` and the retry in `executeFallback`) cannot drift —
 * a rename described as an omission reads as "this endpoint dropped your cap",
 * which is the opposite of what happened.
 */
export function describeRepair(repair: ParamRepair): string {
  switch (repair.how) {
    case "drop":
      return `omitted '${repair.field}'`;
    case "rename":
      return `renamed '${repair.field}' to '${repair.to}'`;
    case "json-schema":
      return `rewrote '${repair.field}' into the json_schema form`;
    case "json-schema-detail":
      return `completed '${repair.field}.json_schema'`;
  }
}

// ────────────────────────────────────────────────────────────────────────────────
// Memory
// ────────────────────────────────────────────────────────────────────────────────

interface RepairEntry {
  repair: ParamRepair;
  at: number;
}

/**
 * How long a refusal is believed.
 *
 * A model's parameter surface changes with a gateway deploy rather than with
 * anything brouter can observe, so the verdict is kept for six hours and then
 * re-earned — at the cost of at most one wasted 400 per model per six hours,
 * which is cheaper than omitting a field the endpoint would now honour.
 *
 * **Deliberately in memory, unlike `replayStore`.** That table exists because a
 * provider *requires* replayed state: losing it rejects the next turn of a
 * conversation. Nothing requires this one. Losing it costs exactly one retried
 * request, which the same code path re-earns on the spot — so a `systemctl
 * restart` (the last step of every deploy here) is a non-event, and the DB stays
 * free of a table that would only ever hold a cache.
 */
const REPAIR_TTL_MS = 6 * 3_600_000;

/** Bounded like the affinity table; this is touched once per attempt. */
const MAX_ENTRIES = 1024;

/** `provider | baseUrl | model | field` → verdict. */
const repairs = new Map<string, RepairEntry>();

/**
 * Verdicts already announced on the console.
 *
 * A remembered repair is silent on purpose — the request succeeds, and paying a
 * 400 per call is exactly what this is for. But silence about *why* a parameter
 * the operator configured never reaches the model would be a different kind of
 * trap, so each verdict is said out loud once after it is first applied.
 */
const announced = new Map<string, true>();

/**
 * Bound on the announcement table. Each entry is the size of a verdict key —
 * provider, base URL, model, field — and a deployment that probes many models
 * (the endpoint scan does) would otherwise grow it on every first refusal of
 * the process's life. Evicted in insertion order like the other tables.
 */
const MAX_ANNOUNCED = 1024;

/**
 * The identity a verdict belongs to.
 *
 * Keyed by the endpoint (provider + its own base URL) rather than by connection,
 * so every key of one gateway shares one verdict instead of each paying its own
 * first 400 — the refusal is a property of the model on that server, not of the
 * credential in front of it.
 */
function endpointKey(endpoint: { provider: string; baseUrl: string }, model: string, field: string): string {
  return JSON.stringify([endpoint.provider, endpoint.baseUrl || "", model, field]);
}

/** Record a refusal so the next request for this endpoint + model omits it. */
export function rememberParamRepair(
  endpoint: { provider: string; baseUrl: string },
  model: string,
  repair: ParamRepair
): void {
  const key = endpointKey(endpoint, model, repair.field);
  repairs.delete(key);
  repairs.set(key, { repair, at: Date.now() });
  while (repairs.size > MAX_ENTRIES) {
    const oldest = repairs.keys().next();
    if (oldest.done) break;
    repairs.delete(oldest.value);
  }
}

/**
 * Apply every verdict known for this endpoint + model to `body`.
 *
 * Returns the repairs that took effect, so the caller can say in the log what
 * changed — a request silently missing (or re-spelled) a parameter the operator
 * set is the kind of thing that takes an hour to explain otherwise. The repair
 * object, not just the field name, is returned because a rename and an omission
 * describe themselves differently (see {@link describeRepair}).
 */
export function applyRememberedRepairs(
  body: any,
  endpoint: { provider: string; baseUrl: string },
  model: string
): ParamRepair[] {
  if (!body || typeof body !== "object" || repairs.size === 0) return [];

  /**
   * Expire first, and re-check the map is still non-empty: the entries touched
   * here are the whole table, so a table that was entirely stale would
   * otherwise be walked again for nothing.
   */
  const now = Date.now();
  for (const [key, entry] of repairs) {
    if (now - entry.at >= REPAIR_TTL_MS) repairs.delete(key);
  }
  if (repairs.size === 0) return [];

  /**
   * `["<provider>","<baseUrl>","<model>"` — every key for this endpoint.
   *
   * Dropping only the closing `]` keeps the closing quote of the model id, and
   * that quote is what makes the match exact: `gpt-4` cannot match the key of
   * `gpt-4o`, because the next character after `4` is `"` here and `o` there.
   */
  const prefix = JSON.stringify([endpoint.provider, endpoint.baseUrl || "", model]).slice(0, -1);
  const applied: ParamRepair[] = [];

  for (const [key, entry] of repairs) {
    if (!key.startsWith(prefix)) continue;
    /**
     * Only act when the field is still present, so a request that never carried
     * it is not rewritten into a different one, and a body that already matches
     * the repaired shape is not rewritten twice.
     *
     * Read through `readField` so a Gemini body — where the knob lives inside
     * `generationConfig` under a different spelling — is recognised too; the
     * top-level lookup alone would silently skip exactly the dialect whose
     * translator moved it.
     */
    const present = (() => {
      if (entry.repair.how === "drop") return hasField(body, entry.repair.field);
      // A rename acts only on a top-level field that is still there; once the
      // body already carries the new name it has nothing left to do.
      if (entry.repair.how === "rename") return body[entry.repair.field] !== undefined;
      const wire = readField(body, "response_format");
      const emitted = wire ? wire.parent[wire.key] : body.response_format;
      if (entry.repair.how === "json-schema") return emitted?.type === "json_object";
      /**
       * `json-schema-detail` applies while a member its reason names is still
       * absent — or, for `strict`, while it is present but wrong (`false` where
       * the endpoint demands `true`). Once the caller starts sending a value
       * themselves the repair is spent, and filling it again would overwrite
       * their choice.
       *
       * Decided per member rather than by re-planning: `schemaMembersNeedingValue`
       * returns the first member it can act on, so re-running it would stop
       * firing for `name` once `strict` was filled.
       */
      if (emitted?.type !== "json_schema") return false;
      const detail = emitted.json_schema && typeof emitted.json_schema === "object" ? emitted.json_schema : {};
      // A missing `schema` is never filled, so a body without one is not a
      // candidate however the members look.
      if (!("schema" in detail)) return false;
      if (strictWantsTrue(entry.repair.reason, detail)) return true;
      const members = repairKeys(entry.repair.reason, entry.repair)
        .map((k) => k.slice(entry.repair.field.length + 1))
        .filter(Boolean);
      return members.some((m) => detail[m] === undefined);
    })();
    if (!present) continue;

    applyParamRepair(body, entry.repair);
    applied.push(entry.repair);

    if (!announced.has(key)) {
      announced.set(key, true);
      while (announced.size > MAX_ANNOUNCED) {
        const oldest = announced.keys().next();
        if (oldest.done) break;
        announced.delete(oldest.value);
      }
      console.warn(
        `[param-repair] ${model} on ${endpoint.provider}: ${describeRepair(entry.repair)} — this endpoint refused it: ${entry.repair.reason}`
      );
    }
  }

  return applied;
}

/** Drop every verdict. Exported for tests and for a settings reset. */
export function resetParamRepairs(): void {
  repairs.clear();
  announced.clear();
}
