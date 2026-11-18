/**
 * Runs every verify-*.ts script and prints one aggregate summary.
 *
 * These scripts are the project's real test suite (there are no vitest files),
 * so they need a single entry point. Each one is a separate process on purpose:
 * they seed the live database and import modules with side effects at load time,
 * so sharing one process would let fixtures from one script skew another.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));

const SCRIPTS = [
  "verify-store",
  "verify-balance",
  "verify-pacing",
  "verify-strategies",
  "verify-cache",
  "verify-fallback",
  "verify-proxy",
  "verify-custom",
  "verify-gateway",
  "verify-stream",
  "verify-stream-timeout",
  "verify-translate",
  "verify-responses",
  "verify-codex",
  "verify-copilot",
  "verify-sim",
  "verify-perch",
  "verify-activepieces",
  "verify-cloudflare",
  "verify-geminicli",
  "verify-grokcli",
  "verify-fusion",
  "verify-oauth",
  "verify-server",
  "verify-admin",
  "verify-portal",
  "verify-giftcodes",
  "verify-smtp",
  "verify-email-broadcast",
  "verify-payments",
  "verify-rewards",
  "verify-ratelimit",
  "verify-clientip",
  "verify-promptdelta",
  "verify-context",
  "verify-autocooldown",
  "verify-redact",
  "verify-signup-guard",
];

/** Counts bare PASS/FAIL tokens, not whole lines: some scripts print "label: PASS". */
function tally(output: string, token: "PASS" | "FAIL"): number {
  return output.split(token).length - 1;
}

// Resolved once, and deliberately not via `npx tsx` in a shell: the .bin wrapper
// needs a shell on Windows, and spawning with shell:true makes Node warn on every
// single run. Going straight to tsx's entry point with the current node is both
// quieter and faster.
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");

const TEST_ENCRYPTION_KEY = randomBytes(32).toString("hex");
const CHILD_TIMEOUT_MS = 120_000;

function run(script: string): Promise<{ out: string; code: number }> {
  return new Promise((resolve) => {
    const dataDir = mkdtempSync(join(tmpdir(), `brouter-test-${script}-`));
    const env = {
      ...process.env,
      DATA_DIR: dataDir,
      ADMIN_PASSWORD: "test-admin-password",
      ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      // Keep dotenv from reading the repository's real .env in a child.
      DOTENV_CONFIG_PATH: join(dataDir, ".env.test-do-not-create"),
    };
    const child = spawn(process.execPath, [TSX_CLI, join(HERE, `${script}.ts`)], { env });
    let out = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rmSync(dataDir, { recursive: true, force: true });
      resolve({ out, code });
    };
    const timer = setTimeout(() => {
      out += `\nTest timed out after ${CHILD_TIMEOUT_MS}ms`;
      child.kill();
    }, CHILD_TIMEOUT_MS);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("error", () => finish(1));
    child.on("close", (code, signal) => finish(signal ? 1 : code ?? 1));
  });
}

const results: Array<{ script: string; pass: number; fail: number; code: number }> = [];
const verbose = process.argv.includes("--verbose");

for (const script of SCRIPTS) {
  const { out, code } = await run(script);
  const pass = tally(out, "PASS");
  const fail = tally(out, "FAIL");
  results.push({ script, pass, fail, code });

  // A script can fail without printing FAIL — a crash, or a port already in use.
  // Surface its output so the cause is visible instead of a silent 0/0.
  if (verbose || fail > 0 || (code !== 0 && pass === 0)) {
    console.log(`\n───── ${script} ─────`);
    console.log(out.trimEnd());
  }
}

console.log("");
for (const r of results) {
  const note = r.code !== 0 && r.fail === 0 && r.pass === 0 ? "  (did not run)" : "";
  console.log(`${r.script.padEnd(22)} ${String(r.pass).padStart(3)} pass  ${String(r.fail).padStart(3)} fail${note}`);
}

const pass = results.reduce((n, r) => n + r.pass, 0);
const fail = results.reduce((n, r) => n + r.fail, 0);
const crashed = results.filter((r) => r.code !== 0 && r.fail === 0);

console.log("───────────────────────────────");
console.log(`TOTAL: ${pass} passing, ${fail} failing`);
for (const r of crashed) console.log(`WARNING: ${r.script} exited ${r.code} without reporting a failure`);

process.exit(fail > 0 || crashed.length > 0 ? 1 : 0);
