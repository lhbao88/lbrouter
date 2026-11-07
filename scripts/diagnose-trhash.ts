/**
 * One-off diagnostic: given a real TheoremReach reward-callback URL, try the
 * plausible signing schemes against the secret stored in this install's
 * settings, and print which one reproduces the callback's `hash`.
 *
 * Run it ON the server so the secret never leaves the machine:
 *
 *   npx tsx scripts/diagnose-trhash.ts "<the full callback URL from the log>"
 *
 * It prints the secret's length (never its value) and, for each candidate
 * signing string/algorithm, whether its digest equals the hash on the URL.
 * If nothing matches, the stored secret is not the one TheoremReach signed with.
 */
import { createHmac, createHash } from "node:crypto";

const url = process.argv[2];
if (!url) {
  console.error('usage: npx tsx scripts/diagnose-trhash.ts "<callback url with hash>"');
  process.exit(2);
}

const { getSettings } = await import("../src/settings.js");
const s = getSettings();
const secret = s.theoremReachSecret;
if (!secret) {
  console.error("TheoremReach is not configured (apiKey/secret) - set them in Settings > Rewards first");
  process.exit(2);
}
console.log(`secret length: ${secret.length} chars (value not printed)`);
console.log(`api key: ${s.theoremReachApiKey.slice(0, 4)}... (length ${s.theoremReachApiKey.length})`);
// Split the URL into its parts.
const u = new URL(url);
const hash = u.searchParams.get("hash") ?? "";
console.log(`hash on callback: ${hash} (length ${hash.length})\n`);

const queryNoHash = (() => {
  const parts = u.search.replace(/^\?/, "").split("&").filter((p) => p && !p.startsWith("hash="));
  return "?" + parts.join("&");
})();
const fullHttp = `${u.protocol}//${u.host}${u.pathname}${queryNoHash}`;
const fullHttps = `https://${u.host}${u.pathname}${queryNoHash}`;
const pathQuery = `${u.pathname}${queryNoHash}`;
const queryOnly = queryNoHash.replace(/^\?/, "");

// A few value-only concatenations some networks use instead of the whole URL.
const q = u.searchParams;
const vals = (k: string) => q.get(k) ?? "";
const triples = [
  `user_id=${vals("user_id")}&tx_id=${vals("tx_id")}&reward=${vals("reward")}`,
  `${vals("user_id")}${vals("tx_id")}${vals("reward")}`,
  `${vals("user_id")}${vals("tx_id")}${vals("reward")}${vals("currency")}`,
  `${vals("tx_id")}${vals("reward")}`,
];

const bases: Array<[string, string]> = [
  ["full-url http", fullHttp],
  ["full-url https", fullHttps],
  ["path+query", pathQuery],
  ["query only", queryOnly],
  ...triples.map((t, i) => [`value-combo ${i + 1}`, t] as [string, string]),
];

const b64url = (buf: Buffer) =>
  buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");

type Cand = { name: string; digest: string };
function candidates(base: string): Cand[] {
  return [
    { name: "HMAC-SHA1 base64url(secret, base)", digest: b64url(createHmac("sha1", secret).update(base).digest()) },
    { name: "HMAC-SHA1 hex(secret, base)", digest: createHmac("sha1", secret).update(base).digest("hex") },
    { name: "HMAC-SHA256 base64url(secret, base)", digest: b64url(createHmac("sha256", secret).update(base).digest()) },
    { name: "HMAC-SHA256 hex(secret, base)", digest: createHmac("sha256", secret).update(base).digest("hex") },
    // Plain SHA-1 (the docs say "SHA-1 hash of the URL" — no HMAC, secret may
    // ride inside the URL itself).
    { name: "SHA1 base64url(base)", digest: b64url(createHash("sha1").update(base).digest()) },
    { name: "SHA1 hex(base)", digest: createHash("sha1").update(base).digest("hex") },
    { name: "SHA1 hex(secret+base)", digest: createHash("sha1").update(secret + base).digest("hex") },
    { name: "SHA1 hex(base+secret)", digest: createHash("sha1").update(base + secret).digest("hex") },
    { name: "SHA1 base64url(secret+base)", digest: b64url(createHash("sha1").update(secret + base).digest()) },
    { name: "SHA1 base64url(base+secret)", digest: b64url(createHash("sha1").update(base + secret).digest()) },
  ];
}

const sig = hash.trim();
const sigLower = sig.toLowerCase();
let found = false;
for (const [label, base] of bases) {
  for (const c of candidates(base)) {
    const hit = c.digest === sig || c.digest.toLowerCase() === sigLower;
    if (hit) {
      found = true;
      console.log(`✅ MATCH — ${label} + ${c.name}`);
      console.log(`   base = ${base}`);
    }
  }
}

if (!found) {
  console.log("❌ No candidate matched.");
  console.log("   The stored secret likely differs from the one TheoremReach signed with,");
  console.log("   OR the signing string is something none of these cover.");
  console.log("\n   Bases tried:");
  for (const [label, base] of bases) console.log(`   - ${label}: ${base}`);
}