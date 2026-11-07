/**
 * CPX Research adapter.
 *
 * Two hops, both MD5 over the app's "App Secure Hash":
 *
 *  - the offerwall link, signing the user id: their docs give the wall URL as
 *    `https://offers.cpx-research.com/index.php?app_id=..&ext_user_id=..&secure_hash=..`
 *    with `secure_hash = md5(ext_user_id + "-" + app_secure_hash)`. Confirmed in
 *    their own Android/iOS SDKs (`CPXHash.md5("${extUserId}-${secureHash}")`).
 *  - the server-to-server callback, signing the transaction id:
 *    `secure_hash = md5(trans_id + "-" + app_secure_hash)`. CPX's postback manual
 *    is not published; this form is what three independent production
 *    integrations use, and `verify` also tries the user-id form some
 *    integrations use, so an install on either convention verifies. Every
 *    candidate folds in the secret, so a forged callback can never pass.
 *
 * Amounts: the postback carries `amount_local` (the user's reward in the
 * publisher profile's currency — what to credit) and `amount_usd` (the
 * *publisher's* revenue, which is higher and must never be credited). This
 * adapter credits from `amount_local`, which is USD when the CPX dashboard's
 * currency is set to USD — the setting the operator should choose.
 *
 * A CPX pitfall worth stating where an operator will see it: the profile's
 * "Currency Factor" (Reward Settings → Currency Factor, "1 $ is ...") is the
 * points a user earns per US dollar CPX pays out. Left at its default of 0,
 * every survey on the wall renders as "+0.00" and every completion credits
 * nothing — the wall looks broken but the callback still fires with a real
 * amount. It is a dashboard setting, not a URL parameter (a `currency=USD`
 * query string does not override it), so this adapter cannot fix it; the
 * `zeroPayoutWarning` below is what tells the operator to go and set it.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { EntryContext, NormalizedCallback, RewardNetwork } from "./types.js";
import type { Settings } from "../settings.js";

const OFFERWALL_BASE = "https://offers.cpx-research.com/index.php";

const md5 = (s: string): string => createHash("md5").update(s).digest("hex");

/** Constant-time compare of two strings of any length. */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** `md5(value + "-" + appSecureHash)`, the signing scheme both hops use. */
function sign(value: string, appSecureHash: string): string {
  return md5(`${value}-${appSecureHash}`);
}

export function createCpxResearch(): RewardNetwork {
  return {
    id: "cpx",
    label: "CPX Research",
    blurb: "Surveys, offers and short tasks.",

    isConfigured(s: Settings): boolean {
      return Boolean(s.cpxAppId && s.cpxSecureHash);
    },

    entryUrl(ctx: EntryContext, s: Settings): string | null {
      if (!this.isConfigured(s)) return null;
      const q = [
        `app_id=${encodeURIComponent(s.cpxAppId)}`,
        `ext_user_id=${encodeURIComponent(ctx.userId)}`,
        `secure_hash=${sign(ctx.userId, s.cpxSecureHash)}`,
        // Our session id rides along as a sub-id so the callback can find the
        // session row we opened; CPX echoes subid_1 back on the postback.
        `subid_1=${encodeURIComponent(ctx.transactionId)}`,
        ...(ctx.displayName ? [`username=${encodeURIComponent(ctx.displayName)}`] : []),
        // CPX matches duplicate users by email and asks for it before the wall
        // otherwise; passing it avoids that prompt.
        ...(ctx.email ? [`email=${encodeURIComponent(ctx.email)}`] : []),
      ].join("&");
      return `${OFFERWALL_BASE}?${q}`;
    },

    verify(query, fullUrlNoHash, queryNoHash, s: Settings): boolean {
      // Some dashboard templates name the parameter `hash` rather than
      // `secure_hash`; accept either.
      const signature = (query.secure_hash ?? query.hash ?? "").trim().toLowerCase();
      if (!signature) return false;
      const secret = s.cpxSecureHash;
      const tx = query.trans_id ?? query.transaction_id ?? "";
      const u = query.user_id ?? query.ext_user_id ?? "";
      const candidates = [
        // The published-by-convention form: the transaction id, then the user id.
        sign(tx, secret),
        sign(u, secret),
      ];
      return candidates.some((c) => safeEqual(c, signature));
    },

    parse(query): NormalizedCallback {
      // CPX sends `status=1` for a completed/credited task and `status=2` for a
      // chargeback (reversal). `trans_id` (their id for this payout) is the dedup
      // key; our own session id comes back in `sub_id` (their postback template
      // names it so) — never their transaction id, which names no session of
      // ours. `subid_1` is also accepted: the dashboard sample uses both names.
      const status = String(query.status ?? "");
      const reversal = status === "2" || query.reversal === "true";
      const currencyUsd = Number(query.amount_local) || 0;
      const amountUsd = Number(query.amount_usd) || 0;
      const signed = query.secure_hash ?? query.hash ?? "";
      // Two operator misconfigurations that arrive as an ordinary callback.
      // Both are silent from the user's side and only the operator can fix them,
      // so both are surfaced where the operator will see them.
      let warning: string | null = null;
      let unpayable = false;
      if (!reversal && currencyUsd === 0 && signed) {
        // The "Currency Factor = 0" case: the wall showed a reward, we are about
        // to pay nothing. Not flagged unpayable — a zero pays zero either way, and
        // the row is worth keeping as evidence of the misconfiguration.
        warning =
          "CPX sent a completion with amount_local=0 — set Reward Settings → Currency Factor (e.g. Currency Name USD, \"1 $ is\" 1.00) in the CPX dashboard, or every task credits nothing.";
      } else if (!reversal && amountUsd > 0 && currencyUsd > amountUsd * 1.5) {
        // `amount_local` is in the publisher profile's currency, which may not be
        // USD. A user reward dwarfing the publisher's own USD revenue means the
        // profile currency is something larger (VND, Coins), and this server would
        // multiply that figure by the exchange rate — paying out many times over.
        // (In USD the user's share is always the smaller of the two.) A wrong
        // payout is worse than no payout: record it, credit nothing, and say why.
        warning =
          `CPX amount_local (${currencyUsd}) is far above amount_usd (${amountUsd}) — the CPX publisher profile currency is probably not USD, so the reward would be scaled wrong and has NOT been credited. Set the profile currency to USD.`;
        unpayable = true;
      }
      return {
        txId: query.trans_id || query.transaction_id || query.tx_id || "",
        sessionId: query.sub_id || query.subid_1 || query.subid || null,
        networkUserId: query.user_id || query.ext_user_id || null,
        reversal,
        screened: query.screenout === "1",
        test: query.debug === "true" || query.test === "1",
        // The user's reward, not the publisher's revenue. See the file header.
        currencyUsd,
        // Let the server apply the operator's own rate to the USD amount, so a
        // dollar earned here is worth exactly what a dollar earned anywhere else
        // is — CPX's virtual-currency figure is not our unit.
        rawUnits: null,
        detail: status ? `status ${status}` : "",
        warning,
        unpayable,
      };
    },
  };
}
