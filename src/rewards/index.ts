/**
 * The reward-network registry and the shared configuration that is the same for
 * every network (what a task pays, in what unit, and the daily cap).
 *
 * A network is offered when it has credentials — the same live-credentials rule
 * the payment adapters follow, so an install that has configured nothing behaves
 * exactly as before, and pasting a network's keys turns it on without a restart.
 * Several networks can be live at once; the portal lists them all so a user has
 * more than one place to find a task.
 */
import type { RewardNetwork } from "./types.js";
import { createTheoremReach } from "./theoremreach.js";
import { createCpxResearch } from "./cpx.js";
import { createAyet } from "./ayet.js";
import { getSettings } from "../settings.js";

export type { RewardNetwork, EntryContext, NormalizedCallback } from "./types.js";

/** Every adapter, in the order the portal lists them. They read credentials per call. */
const NETWORKS: RewardNetwork[] = [createTheoremReach(), createCpxResearch(), createAyet()];

/** All known networks, configured or not (for the admin settings help). */
export function allRewardNetworks(): RewardNetwork[] {
  return NETWORKS;
}

/** The networks that can serve a task right now — credentials present. */
export function liveRewardNetworks(): RewardNetwork[] {
  const s = getSettings();
  return NETWORKS.filter((n) => n.isConfigured(s));
}

export function getRewardNetwork(id: string): RewardNetwork | null {
  return NETWORKS.find((n) => n.id === id) ?? null;
}

/** The known network ids, for a log line that names what a bad callback should have used. */
export function allRewardNetworkIds(): string {
  return NETWORKS.map((n) => n.id).join(", ");
}

/** Whether "earn free tokens" is available at all — any network live. */
export function rewardsEnabled(): boolean {
  return liveRewardNetworks().length > 0;
}

/**
 * The payout configuration, shared by every network: what a task grants (tokens
 * or wallet credit), the unit name, the units-per-dollar rate, and the daily cap.
 * Always present (its defaults are valid), even when no network is configured —
 * nothing reads it until a network is live.
 */
export interface RewardPayout {
  kind: "tokens" | "credit";
  exchangeRate: number;
  currencyName: string;
  dailyCap: number;
}

export function rewardPayout(): RewardPayout {
  const s = getSettings();
  return {
    kind: s.rewardKind === "credit" ? "credit" : "tokens",
    exchangeRate: s.rewardExchangeRate > 0 ? s.rewardExchangeRate : 1_000_000,
    currencyName: (s.rewardCurrencyName || "token").trim() || "token",
    dailyCap: Math.max(0, Math.round(s.rewardDailyTokenCap || 0)),
  };
}
