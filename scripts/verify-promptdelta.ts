/**
 * The TPM ceiling charges only the *new* part of a request, not the whole
 * prompt. These pin that: a coding agent re-sends a 150k-token conversation
 * every turn, and charging all of it per request made a modest token budget
 * refuse a user the upstream was barely working for (most of that prompt is
 * served from cache).
 */
import { estimateNewTokens, resetPromptDeltaCache } from "../src/net/promptDelta.js";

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

resetPromptDeltaCache();

// ~150k tokens of history, the shape a coding agent sends.
const history = "x".repeat(600_000);
const base = {
  messages: [
    { role: "system", content: history },
    { role: "user", content: "explain this file" },
  ],
};

const first = estimateNewTokens("key-1", base, 1000);
check("a first request is charged its whole prompt", first > 150_000, String(first));

const repeat = estimateNewTokens("key-1", base, 2000);
check(
  "an identical repeat is charged only the output allowance",
  repeat < 2_000,
  String(repeat)
);

const appended = {
  messages: [...base.messages, { role: "assistant", content: "sure" }, { role: "user", content: "and this one?" }],
};
const delta = estimateNewTokens("key-1", appended, 3000);
check("appending a turn charges only the new turn", delta < 2_000, String(delta));

// A different key has no shared prefix, so it is charged in full — one key
// cannot warm another's cache.
const otherKey = estimateNewTokens("key-2", appended, 4000);
check("a different key is charged the full prompt", otherKey > 150_000, String(otherKey));

// No key at all: never shares a prefix.
const noKey = estimateNewTokens(null, appended, 5000);
check("a request with no key is charged in full", noKey > 150_000, String(noKey));

// A changed system prompt breaks the prefix from that block on.
resetPromptDeltaCache();
estimateNewTokens("key-3", base, 6000);
const changedSystem = {
  messages: [
    { role: "system", content: "y".repeat(600_000) },
    { role: "user", content: "explain this file" },
  ],
};
const changed = estimateNewTokens("key-3", changedSystem, 7000);
check("a rewritten system prompt invalidates the cached prefix", changed > 150_000, String(changed));

// Tools are part of the cached prefix: an unchanged tool list is not re-charged,
// a changed one is.
resetPromptDeltaCache();
const withTools = { ...base, tools: [{ type: "function", function: { name: "read_file", description: "z".repeat(10_000) } }] };
const toolsFirst = estimateNewTokens("key-4", withTools, 8000);
const toolsRepeat = estimateNewTokens("key-4", withTools, 9000);
check("an unchanged tool list is not re-charged", toolsRepeat < 2_000, `${toolsFirst} → ${toolsRepeat}`);
const toolsChanged = estimateNewTokens(
  "key-4",
  { ...withTools, tools: [{ type: "function", function: { name: "read_file", description: "w".repeat(10_000) } }] },
  10000
);
check("a changed tool list is charged again", toolsChanged > 2_000, String(toolsChanged));

// max_tokens is respected but capped, so a huge declared output does not swamp
// the input estimate.
resetPromptDeltaCache();
const bigMax = estimateNewTokens("key-5", { messages: [{ role: "user", content: "hi" }], max_tokens: 64_000 }, 11000);
check("a declared max_tokens raises the output allowance", bigMax > 1_000, String(bigMax));
check("...but is capped so it cannot swamp the estimate", bigMax <= 5_000, String(bigMax));

// A Responses-style body (input array) works the same way.
resetPromptDeltaCache();
const resp = { input: [{ role: "system", content: history }, { role: "user", content: "hi" }] };
const respFirst = estimateNewTokens("key-6", resp, 12000);
const respRepeat = estimateNewTokens("key-6", resp, 13000);
check("a Responses-style input is charged in full first", respFirst > 150_000, String(respFirst));
check("...and only the delta on repeat", respRepeat < 2_000, String(respRepeat));

// A body with nothing recognisable estimates zero rather than throwing.
check("an empty body estimates just the output allowance", estimateNewTokens("key-7", {}, 14000) <= 5_000);

console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exit(fail === 0 ? 0 : 1);