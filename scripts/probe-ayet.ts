/**
 * Does ayeT have anything for your users to do?
 *
 * Run this ON the server with your adslot id and API key. It calls ayeT's offer
 * API once per country and prints how many offers came back and what they pay,
 * so you can see whether an integration is worth finishing before spending a
 * single token on it.
 *
 * The key never leaves the machine and is never printed — it goes into the
 * request header and nowhere else.
 *
 *   npx tsx scripts/probe-ayet.ts --adslot 12345 --key <API_KEY>
 *   npx tsx scripts/probe-ayet.ts --adslot 12345 --key <API_KEY> --country VN
 */
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i > -1 ? args[i + 1] : "";
};
const adslot = arg("adslot");
const key = arg("key");
const only = arg("country").toUpperCase();

if (!adslot || !key) {
  console.error("usage: npx tsx scripts/probe-ayet.ts --adslot <ADSLOT_ID> --key <API_KEY> [--country VN]");
  process.exit(2);
}

/** Countries worth comparing: where the users are, plus the tier-1 baseline. */
const COUNTRIES: [string, string][] = [
  ["VN", "Vietnam"],
  ["US", "United States"],
  ["GB", "United Kingdom"],
  ["DE", "Germany"],
  ["SG", "Singapore"],
  ["TH", "Thailand"],
  ["PH", "Philippines"],
  ["ID", "Indonesia"],
];

interface Offer {
  id?: number | string;
  name?: string;
  payout_usd?: number;
  countries?: string[];
  [k: string]: unknown;
}

/**
 * ayeT's offer feed. Their publisher API is `GET /offers` on the API host with
 * the adslot id; the response shape is an array (or `{offers: []}` depending on
 * version), so both are handled.
 */
async function fetchOffers(country: string): Promise<{ count: number; offers: Offer[] }> {
  const url = new URL("https://api.ayetstudios.com/api/v1/offers");
  url.searchParams.set("adslot_id", adslot);
  url.searchParams.set("country", country);
  url.searchParams.set("limit", "100");
  const res = await fetch(url, {
    headers: { "X-Ayetstudios-ApiKey": key, Accept: "application/json" },
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  const data: any = await res.json();
  const offers: Offer[] = Array.isArray(data) ? data : data.offers ?? data.data ?? [];
  return { count: offers.length, offers };
}

(async () => {
  console.log(`\nayeT inventory check — adslot ${adslot}\n`);
  const targets = only ? COUNTRIES.filter(([c]) => c === only) : COUNTRIES;
  if (!targets.length) {
    console.error(`unknown country ${only}; pick one of ${COUNTRIES.map(([c]) => c).join(", ")}`);
    process.exit(2);
  }

  const rows: { code: string; name: string; count: number; avg: number; best: number; note: string }[] = [];
  for (const [code, name] of targets) {
    try {
      const { count, offers } = await fetchOffers(code);
      const payouts = offers.map((o) => Number(o.payout_usd) || 0).filter((n) => n > 0);
      const avg = payouts.length ? payouts.reduce((a, b) => a + b, 0) / payouts.length : 0;
      const best = payouts.length ? Math.max(...payouts) : 0;
      rows.push({ code, name, count, avg, best, note: "" });
    } catch (e: any) {
      rows.push({ code, name, count: -1, avg: 0, best: 0, note: e.message.slice(0, 70) });
    }
  }

  for (const r of rows) {
    if (r.count < 0) {
      console.log(`${r.code} ${r.name.padEnd(16)} ERROR — ${r.note}`);
    } else {
      console.log(
        `${r.code} ${r.name.padEnd(16)} offers: ${String(r.count).padStart(3)}` +
          `   avg: $${r.avg.toFixed(3).padStart(7)}   best: $${r.best.toFixed(2)}`
      );
    }
  }

  const vn = rows.find((r) => r.code === "VN");
  console.log("");
  if (vn && vn.count > 0) {
    console.log(`✅ Vietnam has ${vn.count} offers — the integration is worth finishing.`);
    if (vn.avg > 0 && vn.avg < 0.05) {
      console.log(`   Note: average payout is low ($${vn.avg.toFixed(3)}). Users will earn slowly.`);
    }
  } else if (vn && vn.count === 0) {
    console.log(`⚠️  Vietnam returned zero offers. The integration would have nothing for your users.`);
    console.log(`   Try again in a few days, or check that the adslot is approved and not in review.`);
  } else if (vn) {
    console.log(`⚠️  Could not read Vietnam's inventory (${vn.note}).`);
    console.log(`   If this says 401/403, the API key is wrong or the adslot is still in review.`);
  }
  console.log("");
})();
