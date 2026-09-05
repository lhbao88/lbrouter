/**
 * Regressions for the fusion strategy: quorum timing, the straggler window, the
 * judge call, and the failure paths.
 *
 * Fusion is the one strategy whose whole value is running the panel in parallel,
 * and the quorum loop used to await members in list order — a single slow member
 * held the response for its full 90s timeout while the fast answers sat ready.
 * None of that is visible to a test that only checks the final JSON, so this
 * script measures wall-clock and inspects what each upstream actually received.
 */
import { createServer, type Server } from "node:http";
import type { Connection, ResolvedTarget } from "../src/types.js";
import { createConnection, deleteConnection, clearUsageLogs } from "../src/store/repos.js";
import { executeFusion } from "../src/strategies/fusion.js";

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

// ── fake panel ──────────────────────────────────────────────────────────────
// One server serves every member; the path carries the delay so a single
// fixture can stand in for a fast and a slow provider at once.

interface Seen {
  label: string;
  body: any;
}
const seen: Seen[] = [];
let judgeReply = "ANSWER_1 — it is clearer.";

const server: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c as Buffer));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    // /d/<delayMs>/<label>
    const [, , delayRaw, label = "?"] = (req.url ?? "").split("/");
    seen.push({ label, body });

    if (label === "hang") return; // never answers: exercises the hard timeout

    const isJudge = String(body.messages?.[0]?.content ?? "").includes("You are a judge");
    const message =
      label === "reasoner"
        ? { role: "assistant", content: null, reasoning_content: "the moon is a satellite" }
        : { role: "assistant", content: isJudge ? judgeReply : `answer from ${label}` };

    setTimeout(() => {
      if (label === "boom") {
        res.writeHead(500, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "upstream exploded" } }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-fake",
          object: "chat.completion",
          model: body.model,
          choices: [{ index: 0, message, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
        })
      );
    }, Number(delayRaw) || 0);
  });
});

await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as any).port;

const made: Connection[] = [];
function member(label: string, delayMs: number): ResolvedTarget {
  const conn = createConnection({
    provider: "custom",
    label: `fusion-${label}-${delayMs}`,
    authType: "apikey",
    credentials: { apiKey: "no-auth" },
    baseUrl: `http://127.0.0.1:${port}/d/${delayMs}/${label}`,
    proxyIds: [],
    proxyStrategy: "none",
    enabled: true,
    cooldownUntil: null,
    lastError: null,
    weight: 1,
    priority: 0,
    models: [{ id: label, name: label }],
  });
  made.push(conn);
  // Built by hand rather than through resolveDirectAll: the balancer would be
  // free to reorder, and these tests depend on the slow member being first.
  return { provider: "custom", model: label, connection: conn, proxy: null, weight: 1 };
}

const body = { model: "@fu", messages: [{ role: "user", content: "why is the sky blue?" }] };
const judge = member("judge", 5);

/** Timers still armed, ignoring what was already running before the call. */
function timerCount(): number {
  const info = (process as any).getActiveResourcesInfo?.() as string[] | undefined;
  return info ? info.filter((r) => r === "Timeout").length : -1;
}

try {
  clearUsageLogs();

  // ── quorum does not wait on list order ────────────────────────────────────
  // The slow member is deliberately first. Awaiting in order would cost 900ms.
  {
    const slow = member("slow", 900);
    const fastA = member("fastA", 40);
    const fastB = member("fastB", 60);

    const t0 = Date.now();
    const result = await executeFusion([slow, fastA, fastB], judge, body, {
      minPanel: 2,
      stragglerGraceMs: 30,
      panelHardTimeoutMs: 5000,
    });
    const elapsed = Date.now() - t0;
    await result.response.json();

    check("a slow first member does not hold up quorum", elapsed < 500, `${elapsed}ms (slow member is 900ms)`);
    check(
      "quorum is the members that finished first",
      result.panelResults.length === 2 &&
        result.panelResults.every((r) => r.target.model !== "slow"),
      result.panelResults.map((r) => r.target.model).join(","),
    );

    // Let the 900ms straggler land before the next case so its late request
    // cannot be mistaken for one of theirs.
    await new Promise((r) => setTimeout(r, 950));
  }

  // ── deadlines are cleaned up ──────────────────────────────────────────────
  // Every deadline used to be a bare setTimeout inside Promise.race, so each
  // request left one timer per member armed for the full 90s hard timeout,
  // holding the event loop open long after the response had been sent.
  {
    const a = member("q1", 10);
    const b = member("q2", 20);
    const c = member("q3", 30);

    await new Promise((r) => setTimeout(r, 50)); // let earlier sockets settle
    const before = timerCount();
    // Default tuning on purpose: a leaked timer here is a 90s one.
    const result = await executeFusion([a, b, c], judge, body);
    await result.response.json();
    await new Promise((r) => setTimeout(r, 150)); // stragglers land, sockets close

    const leaked = timerCount() - before;
    check("no deadline timers are left armed", leaked <= 0, `${leaked} extra timer(s), ${before} before`);
  }

  // ── the straggler window starts at quorum, not at launch ──────────────────
  // Grace (150ms) is shorter than the panel took (~200ms). Measuring the window
  // from launch made it negative, so a nearly-finished answer was thrown away.
  {
    const a = member("s1", 180);
    const b = member("s2", 200);
    const c = member("s3", 270);

    const result = await executeFusion([a, b, c], judge, body, {
      minPanel: 2,
      stragglerGraceMs: 150,
      panelHardTimeoutMs: 5000,
    });
    await result.response.json();
    check(
      "a straggler inside the grace window is collected",
      result.panelResults.length === 3,
      `${result.panelResults.length} answers`,
    );
  }

  // ── but the window is still bounded ───────────────────────────────────────
  {
    const a = member("b1", 20);
    const b = member("b2", 30);
    const slow = member("b3", 800);

    const t0 = Date.now();
    const result = await executeFusion([a, b, slow], judge, body, {
      minPanel: 2,
      stragglerGraceMs: 80,
      panelHardTimeoutMs: 5000,
    });
    const elapsed = Date.now() - t0;
    await result.response.json();
    check("a straggler past the window is not waited for", elapsed < 400, `${elapsed}ms`);
    check("and is left out of the panel", result.panelResults.length === 2, `${result.panelResults.length} answers`);
    await new Promise((r) => setTimeout(r, 850));
  }

  // ── judge request hygiene ─────────────────────────────────────────────────
  // The judge used to inherit the client's whole body. A response_format schema
  // or a tiny max_tokens leaves no room for the "ANSWER_N" reply this parses.
  {
    seen.length = 0;
    const a = member("j1", 10);
    const b = member("j2", 15);
    await (
      await executeFusion(
        [a, b],
        judge,
        {
          ...body,
          max_tokens: 5,
          temperature: 0.3,
          tools: [{ type: "function", function: { name: "f" } }],
          tool_choice: "required",
          response_format: { type: "json_object" },
          n: 3,
          stop: ["\n"],
        },
        { minPanel: 2, stragglerGraceMs: 30, panelHardTimeoutMs: 5000 },
      )
    ).response.json();

    const judgeReq = seen.find((s) => s.label === "judge")?.body;
    const panelReq = seen.find((s) => s.label === "j1")?.body;
    check("the judge is asked without the client's tools", judgeReq && !judgeReq.tools && !judgeReq.tool_choice, JSON.stringify(judgeReq?.tools));
    check("the judge is asked without a forced response format", judgeReq && !judgeReq.response_format);
    check("the judge gets room to answer", judgeReq?.max_tokens === 512, String(judgeReq?.max_tokens));
    check("the judge keeps unrelated knobs", judgeReq?.temperature === 0.3, String(judgeReq?.temperature));
    check("the judge is never streamed", judgeReq?.stream === false, String(judgeReq?.stream));
    check("the panel still honours the client's own limits", panelReq?.max_tokens === 5, String(panelReq?.max_tokens));
  }

  // ── the judge can read the question and the answers ───────────────────────
  {
    seen.length = 0;
    const a = member("reasoner", 10); // content: null, reasoning only
    const b = member("m2", 15);
    await (
      await executeFusion(
        [a, b],
        judge,
        {
          model: "@fu",
          // Multimodal content is an array of parts; interpolating it produced
          // "[object Object]" and the judge graded a question it could not read.
          messages: [
            { role: "user", content: [{ type: "text", text: "what orbits the earth?" }] },
          ],
        },
        { minPanel: 2, stragglerGraceMs: 30, panelHardTimeoutMs: 5000 },
      )
    ).response.json();

    const prompt = String(seen.find((s) => s.label === "judge")?.body?.messages?.[0]?.content ?? "");
    check("multimodal queries reach the judge as text", prompt.includes("what orbits the earth?"), prompt.slice(0, 80));
    check("no part object is stringified into the prompt", !prompt.includes("[object Object]"));
    check("a reasoning-only answer is not shown as empty", prompt.includes("the moon is a satellite"));
  }

  // ── judge decision ────────────────────────────────────────────────────────
  {
    const a = member("p1", 10);
    const b = member("p2", 15);
    const tuning = { minPanel: 2, stragglerGraceMs: 40, panelHardTimeoutMs: 5000 };

    judgeReply = "ANSWER_2 — more complete.";
    const picked = await executeFusion([a, b], judge, body, tuning);
    const pickedJson: any = await picked.response.json();
    check(
      "the judge's pick is the answer returned",
      pickedJson.choices?.[0]?.message?.content === `answer from ${picked.panelResults[1].target.model}`,
      pickedJson.choices?.[0]?.message?.content,
    );
    check("the selected target matches the pick", picked.selectedTarget.model === picked.panelResults[1].target.model);
    check("the judge's reasoning is carried back", (picked.judgeReasoning ?? "").includes("more complete"));

    // An unparseable verdict must still return a real answer.
    judgeReply = "I like them both equally.";
    const undecided = await executeFusion([a, b], judge, body, tuning);
    const undecidedJson: any = await undecided.response.json();
    check(
      "an unparseable verdict falls back to the fastest answer",
      undecidedJson.choices?.[0]?.message?.content === `answer from ${undecided.panelResults[0].target.model}`,
      undecidedJson.choices?.[0]?.message?.content,
    );

    // Out-of-range picks are a real failure mode: judges count from 0 sometimes.
    judgeReply = "ANSWER_7";
    const outOfRange = await executeFusion([a, b], judge, body, tuning);
    check("an out-of-range pick still returns an answer", !!(await outOfRange.response.json() as any).choices?.[0]?.message?.content);
    judgeReply = "ANSWER_1 — it is clearer.";
  }

  // ── a dead judge must not sink the request ────────────────────────────────
  {
    const a = member("k1", 10);
    const b = member("k2", 15);
    const deadJudge = member("boom", 5);
    const result = await executeFusion([a, b], deadJudge, body, {
      minPanel: 2,
      stragglerGraceMs: 30,
      panelHardTimeoutMs: 5000,
    });
    const json: any = await result.response.json();
    check("a failing judge still returns a panel answer", String(json.choices?.[0]?.message?.content).startsWith("answer from"), JSON.stringify(json).slice(0, 80));
  }

  // ── failure paths ─────────────────────────────────────────────────────────
  {
    const dead1 = member("boom", 5);
    const dead2 = member("boom", 8);
    let message = "";
    try {
      await executeFusion([dead1, dead2], judge, body, {
        minPanel: 2,
        stragglerGraceMs: 30,
        panelHardTimeoutMs: 5000,
      });
    } catch (error: any) {
      message = error.message;
    }
    check("a panel that all fails reports quorum failure", message.includes("quorum failed"), message);
  }

  {
    const hang1 = member("hang", 0);
    const hang2 = member("hang", 0);
    const t0 = Date.now();
    let message = "";
    try {
      await executeFusion([hang1, hang2], judge, body, {
        minPanel: 2,
        stragglerGraceMs: 30,
        panelHardTimeoutMs: 300,
      });
    } catch (error: any) {
      message = error.message;
    }
    const elapsed = Date.now() - t0;
    check("an unresponsive panel gives up at the hard timeout", message.includes("quorum failed"), message);
    check("and does so on time", elapsed < 1500, `${elapsed}ms for a 300ms timeout`);
  }

  {
    const a = member("t1", 5);
    let message = "";
    try {
      await executeFusion([a], judge, body, { minPanel: 2, stragglerGraceMs: 30, panelHardTimeoutMs: 500 });
    } catch (error: any) {
      message = error.message;
    }
    check("too few members is rejected up front", message.includes("at least 2"), message);
  }

  {
    let message = "";
    try {
      await executeFusion([member("x1", 5), member("x2", 5)], judge, { ...body, stream: true });
    } catch (error: any) {
      message = error.message;
    }
    check("streaming is refused, not silently ignored", message.includes("does not support streaming"), message);
  }
} finally {
  for (const conn of made) {
    try {
      deleteConnection(conn.id);
    } catch {}
  }
  clearUsageLogs();

  console.log("");
  console.log(`${pass} passing, ${fail} failing`);

  // The /hang route leaves sockets open, so close them explicitly; and let Node
  // exit on its own rather than calling process.exit() mid-close.
  (server as any).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  (await import("../src/store/db.js")).closeDb();
  process.exitCode = fail > 0 ? 1 : 0;
}
