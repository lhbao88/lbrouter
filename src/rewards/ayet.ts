/**
 * ayeT-Studios adapter.
 *
 * The browser offerwall is a plain link — no signature on the entry side, unlike
 * CPX and TheoremReach:
 *
 *   https://offerwall.ayet.io/offers?adSlot={ADSLOT_ID}&externalIdentifier={uid}
 *
 * Attribution is by that `externalIdentifier`, which comes back as `{uid}` on
 * every conversion callback. Optional `custom_1..5` ride along and are echoed,
 * so the session id travels in `custom_1` the way CPX uses `subid_1`.
 *
 * Callbacks are authenticated differently again: not a query-string hash but an
 * HMAC-SHA256 **header**, `X-Ayetstudios-Security-Hash`, computed over the
 * request parameters sorted by key. Their docs give the PHP that builds it, so
 * the shape here mirrors that exactly — sort, rebuild the query, HMAC with the
 * account's API key.
 *
 * Two consequences of their protocol worth stating, because both are easy to get
 * wrong and neither is obvious from the parameter names:
 *
 *  - `payout_usd` is the **publisher's** revenue; `currency_amount` is what the
 *    user earned, already converted by the placement's rate. We credit
 *    `currency_amount`, never `payout_usd`.
 *  - A reversal is a *new* callback whose `transaction_id` has `r-` prepended,
 *    and whose amounts are negative. So the reversal check looks at both
 *    `is_chargeback` and that prefix, and the tx id used for dedup is the one
 *    without `r-` — otherwise a chargeback would be recorded as a second, brand
 *    new conversion.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { EntryContext, NormalizedCallback, RewardNetwork } from "./types.js";
import type { Settings } from "../settings.js";

const OFFERWALL_BASE = "https://offerwall.ayet.io/offers";

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Rebuild the string ayeT signed: every parameter except the ones they exclude,
 * sorted by key, URL-encoded and joined with `&`.
 *
 * Their PHP sample calls `ksort($params)` then `http_build_query($params)`, which
 * percent-encodes with `+` for spaces. `URLSearchParams` does the same
 * (`+` for space), so the two agree — building the string by hand instead would
 * quietly differ on any value containing a space or a `~`.
 */
function signedQueryString(query: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(query).sort()) {
    params.append(key, query[key]);
  }
  return params.toString();
}

export function createAyet(): RewardNetwork {
  return {
    id: "ayet",
    label: "ayeT-Studios",
    blurb: "App installs, sign-ups and offers.",

    isConfigured(s: Settings): boolean {
      return Boolean(s.ayetAdslotId && s.ayetApiKey);
    },

    entryUrl(ctx: EntryContext, s: Settings): string | null {
      if (!this.isConfigured(s)) return null;
      const q = [
        `adSlot=${encodeURIComponent(s.ayetAdslotId)}`,
        `externalIdentifier=${encodeURIComponent(ctx.userId)}`,
        // Our session id, so a callback can find the row this opening created.
        // ayeT echoes custom_1..5 verbatim; custom_1 carries it.
        `custom_1=${encodeURIComponent(ctx.transactionId)}`,
        `custom_2=${encodeURIComponent(ctx.transactionId)}`,
      ].join("&");
      return `${OFFERWALL_BASE}?${q}`;
    },

    verify(query, _fullUrlNoHash, _queryNoHash, s: Settings, headers?: Headers): boolean {
      // ayeT signs a header, not a query parameter — so unlike the other two
      // adapters, the signature is not part of the query string being hashed and
      // every parameter that arrived is included.
      const signature = (headers?.get("x-ayetstudios-security-hash") ?? "").trim().toLowerCase();
      if (!signature) return false;
      const expected = createHmac("sha256", s.ayetApiKey).update(signedQueryString(query)).digest("hex");
      return safeEqual(expected, signature);
    },

    parse(query): NormalizedCallback {
      const rawTx = query.transaction_id || "";
      const chargeback = query.is_chargeback === "1" || rawTx.startsWith("r-");
      // Strip the reversal prefix: the dedup key must be the original conversion,
      // or a chargeback looks like a second conversion with a new id.
      const txId = rawTx.startsWith("r-") ? rawTx.slice(2) : rawTx;

      const amountLocal = Math.abs(Number(query.currency_amount) || 0);
      const amountUsd = Math.abs(Number(query.payout_usd) || 0);

      return {
        txId,
        sessionId: query.custom_1 || query.sub_id || null,
        networkUserId: query.uid || query.external_identifier || null,
        reversal: chargeback,
        // ayeT's optional-conversion callbacks cover screenouts; there is no
        // separate flag, so a zero amount on a non-chargeback is what we record.
        screened: !chargeback && amountLocal === 0,
        test: query.test === "1" || query.debug === "1",
        currencyUsd: amountUsd,
        // currency_amount is already in the placement's currency (our tokens),
        // so it is credited as-is. payout_usd is the publisher's cut and is only
        // kept for the record.
        rawUnits: amountLocal,
        detail: query.offer_name ? String(query.offer_name).slice(0, 120) : "",
        warning:
          !chargeback && amountUsd > 0 && amountLocal === 0
            ? "ayeT sent a conversion with currency_amount=0 — check the AdSlot's Conversion Rate in the ayeT dashboard."
            : null,
      };
    },
  };
}
