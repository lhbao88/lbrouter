/**
 * TheoremReach adapter.
 *
 * Two signed hops, both HMAC-SHA1 with the app's secret, base64 made URL-safe
 * (`+`→`-`, `/`→`_`, `=` stripped) — the transform their Ruby sample applies:
 *
 *  - the entry link, signing the whole URL before `&hash=`;
 *  - the reward callback. Their public docs give only the entry scheme, and the
 *    dashboard shows the callback's signing string per app, so `verify` tries
 *    the documented family of secret-based constructions and accepts the first
 *    that matches. Every candidate uses the secret, so a forged callback (no
 *    secret) can never pass — this fails closed.
 *
 * Empirically (a real callback replayed against the stored secret) the match is
 * the entry scheme applied to the full `https://` callback URL, which is why the
 * scheme variants are tried: the app sees `http://` behind a TLS proxy while the
 * network signs the URL it was configured with.
 */
import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import type { EntryContext, NormalizedCallback, RewardNetwork } from "./types.js";
import type { Settings } from "../settings.js";

const ENTRY_BASE = "https://theoremreach.com/respondent_entry/direct";

/** The base64-URL HMAC-SHA1 both hops use. */
function sign(urlBeforeHash: string, secret: string): string {
  return createHmac("sha1", secret)
    .update(urlBeforeHash)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "")
    .replace(/\n/g, "");
}

/** Constant-time compare of two strings of any length. */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function createTheoremReach(): RewardNetwork {
  return {
    id: "theoremreach",
    label: "TheoremReach",
    blurb: "Surveys and short offers.",

    isConfigured(s: Settings): boolean {
      return Boolean(s.theoremReachApiKey && s.theoremReachSecret);
    },

    entryUrl(ctx: EntryContext, s: Settings): string | null {
      if (!this.isConfigured(s)) return null;
      const q = [
        `api_key=${encodeURIComponent(s.theoremReachApiKey)}`,
        `user_id=${encodeURIComponent(ctx.userId)}`,
        `external_id=${encodeURIComponent(ctx.userId)}`,
        `transaction_id=${encodeURIComponent(ctx.transactionId)}`,
        `currency_name_plural=${encodeURIComponent(ctx.currencyName + "s")}`,
        `currency_name_singular=${encodeURIComponent(ctx.currencyName)}`,
        `exchange_rate=${ctx.exchangeRate}`,
        `partner_id=${encodeURIComponent(s.theoremReachPartnerId || "")}`,
      ].join("&");
      const urlBeforeHash = `${ENTRY_BASE}?${q}`;
      return `${urlBeforeHash}&hash=${sign(urlBeforeHash, s.theoremReachSecret)}`;
    },

    verify(query, fullUrlNoHash, queryNoHash, s: Settings): boolean {
      const signature = (query.hash ?? "").trim();
      if (!signature) return false;
      const secret = s.theoremReachSecret;
      const u = query.user_id ?? query.external_id ?? "";
      const tx = query.tx_id ?? query.transaction_id ?? "";
      const reward = query.reward ?? "";
      const samePath = (scheme: string) => fullUrlNoHash.replace(/^https?:\/\//, `${scheme}://`);
      const urls = [fullUrlNoHash, samePath("https"), samePath("http"), queryNoHash];
      const candidates: string[] = [];
      for (const urlNoHash of urls) {
        candidates.push(
          sign(urlNoHash, secret),
          createHmac("sha1", secret).update(urlNoHash).digest("hex"),
          createHash("sha1").update(secret + urlNoHash).digest("hex"),
          createHash("sha1").update(urlNoHash + secret).digest("hex")
        );
      }
      candidates.push(
        createHash("sha1").update(`${u}${tx}${reward}${secret}`).digest("hex"),
        createHash("sha1").update(`${secret}${u}${tx}${reward}`).digest("hex"),
        createHmac("sha1", secret).update(`${u}${tx}${reward}`).digest("hex"),
        sign(`${u}${tx}${reward}`, secret)
      );
      return (
        candidates.some((c) => safeEqual(c, signature)) ||
        candidates.some((c) => safeEqual(c.toLowerCase(), signature.toLowerCase()))
      );
    },

    parse(query, _settings): NormalizedCallback {
      return {
        txId: query.tx_id || query.transaction_id || "",
        sessionId: query.transaction_id || null,
        networkUserId: query.user_id || query.external_id || null,
        reversal: query.reversal === "true",
        screened: query.screenout === "1",
        test: query.debug === "true",
        // TheoremReach converts to our own unit before calling back, so `reward`
        // is already in units; `currency` is the US-dollar equivalent.
        currencyUsd: Number(query.currency) || 0,
        rawUnits: Number(query.reward) || 0,
        detail: "",
      };
    },
  };
}
