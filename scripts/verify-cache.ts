/** Cache regressions: identity, expiry, eviction and model-preserving routing. */
import assert from "node:assert/strict";
import { conversationKey, rememberAffine, preferAffine, preferAffineGroups, resetAffinity, forgetAffine } from "../src/strategies/affinity.js";
import { applyAutoCacheBreakpoints } from "../src/translate/claude.js";
import { clearAffinityPins, loadAffinityPin } from "../src/store/repos.js";

function check(label: string, run: () => void) {
  run();
  console.log(`PASS  ${label}`);
}
const body = (system: string, user: string) => ({ messages: [
  { role: "developer", content: system }, { role: "user", content: user },
] });
const key = (value: any) => conversationKey(value, "scope");
check("system, user, explicit key and scope distinguish conversations", () => {
  assert.notEqual(key(body("a", "hi")), key(body("b", "hi")));
  assert.notEqual(key(body("a", "hi")), key(body("a", "other")));
  assert.notEqual(key({ prompt_cache_key: "a" }), key({ prompt_cache_key: "b" }));
  assert.notEqual(key(body("a", "hi")), conversationKey(body("a", "hi"), "other"));
  assert.notEqual(key(body("a", "x".repeat(4096) + "a")), key(body("a", "x".repeat(4096) + "b")));
  assert.notEqual(key({ messages: [{ role: "system", content: "a" }, { role: "user", content: "hi" }] }),
    key({ messages: [{ role: "system", content: "b" }, { role: "user", content: "hi" }] }));
});
check("appended tool exchanges preserve identity; image inputs distinguish it", () => {
  const first = body("rules", "hi");
  assert.equal(key(first), key({ messages: [...first.messages, { role: "assistant", content: "answer" }, { role: "user", content: "next" }] }));
  const image = (url: string) => ({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] });
  assert.notEqual(key(image("a")), key(image("b")));
  assert.ok(key({ input: "hello" }));
});
const target = (id: string, model = "a", failures = 0) => ({
  provider: "test", model, connection: { id, stats: { consecutiveFailures: failures } }, proxy: null,
} as any);
check("affinity expires and evicts oldest successful turns", () => {
  resetAffinity();
  const realNow = Date.now;
  let now = 100;
  Date.now = () => now;
  try {
    const pool = [target("one"), target("two")];
    rememberAffine("k", "two", 100, 2);
    assert.equal(preferAffine(pool, "k", 100)[0].connection.id, "two");
    now += 100;
    assert.equal(preferAffine(pool, "k", 100)[0].connection.id, "one");
    rememberAffine("old", "two", 100, 2);
    rememberAffine("middle", "two", 100, 2);
    rememberAffine("new", "two", 100, 2);
    assert.equal(preferAffine(pool, "old", 100)[0].connection.id, "one");
    assert.equal(preferAffine(pool, "new", 100)[0].connection.id, "two");
  } finally { Date.now = realNow; resetAffinity(); }
});
check("an explicit conversation pin survives a process restart", () => {
  // Reset clears the in-memory map the way a restart does; the SQLite pin is
  // what a `rememberAffine` on an explicit key also wrote, and what is read
  // back. `key()` re-registers the name even though `resetAffinity` dropped it.
  clearAffinityPins();
  const k = conversationKey({ prompt_cache_key: "restart-me" }, "scope")!;
  rememberAffine(k, "a2");
  resetAffinity();
  conversationKey({ prompt_cache_key: "restart-me" }, "scope");
  assert.equal(preferAffine([target("a1"), target("a2")], k)[0].connection.id, "a2");
});
check("an inferred prefix pin is not persisted", () => {
  clearAffinityPins();
  const k = key(body("rules", "hello"))!;
  rememberAffine(k, "a2");
  resetAffinity();
  assert.equal(preferAffine([target("a1"), target("a2")], k)[0].connection.id, "a1");
  assert.equal(loadAffinityPin(k, 5 * 60_000), null);
});
check("forgetting an explicit pin removes it from the table too", () => {
  clearAffinityPins();
  const k = key({ prompt_cache_key: "forget-me" })!;
  rememberAffine(k, "a2");
  assert.ok(loadAffinityPin(k, 5 * 60_000));
  forgetAffine(k, "a2");
  assert.equal(loadAffinityPin(k, 5 * 60_000), null);
});
check("mixed-model affinity preserves model slots and rejects failed accounts", () => {
  const pool = [target("a1"), target("b1", "b"), target("a2"), target("b2", "b")];
  rememberAffine("a", "a2");
  rememberAffine("b", "b2");
  const out = preferAffineGroups(pool, t => t.model);
  assert.deepEqual(out.map(t => t.model), pool.map(t => t.model));
  assert.deepEqual(out.map(t => t.connection.id), ["a2", "b2", "a1", "b1"]);
  assert.equal(preferAffine([target("a1"), target("a2", "a", 1)], "a")[0].connection.id, "a1");
  resetAffinity();
});
check("first-turn static caching is opt-in and leaves unique user content unmarked", () => {
  // Long enough to clear the default model's minimum prefix, or nothing is
  // marked on purpose and the test would pass for the wrong reason.
  const rules = "rules ".repeat(1500);
  const make = () => ({ system: rules, tools: [{ name: "read", description: "read a file" }], messages: [{ role: "user", content: "unique" }] });
  const off = make();
  applyAutoCacheBreakpoints(off);
  assert.ok(!JSON.stringify(off).includes("cache_control"));
  const on = make();
  applyAutoCacheBreakpoints(on, true);
  assert.equal((JSON.stringify(on).match(/cache_control/g) ?? []).length, 2);
  assert.equal(on.messages[0].content, "unique");
});
check("long tool turns retain prior user boundary within four breakpoints", () => {
  const request: any = {
    system: "rules ".repeat(1500), tools: [{ name: "read" }], messages: [
      { role: "user", content: "previous" },
      { role: "assistant", content: Array.from({ length: 21 }, (_, i) => ({ type: "tool_use", id: `t${i}`, name: "read", input: {} })) },
      { role: "user", content: Array.from({ length: 21 }, (_, i) => ({ type: "tool_result", tool_use_id: `t${i}`, content: "result" })) },
    ],
  };
  applyAutoCacheBreakpoints(request);
  assert.ok(request.messages[0].content[0].cache_control);
  assert.equal((JSON.stringify(request).match(/cache_control/g) ?? []).length, 4);
  const before = JSON.stringify(request);
  applyAutoCacheBreakpoints(request, true);
  assert.equal(JSON.stringify(request), before);
});
