/**
 * Google + GitHub sign-in for the portal, hand-rolled on Node builtins.
 *
 * Authorization-code flow. Google uses PKCE (reusing `generatePKCE`), GitHub does
 * not offer it for OAuth apps so state alone protects that flow. State (and, for
 * Google, the code verifier) is held in a short-lived in-memory map keyed by the
 * random state value — the same approach as the provider-login service in
 * `services/oauthService.ts`; these logins complete in seconds.
 *
 * A provider whose client id/secret are unset is simply `unavailable`, so the
 * portal hides its button and the route answers 404. No provider is required.
 */
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { resolvedPublicUrl, resolvedSocialAuth } from "../settings.js";
import { generatePKCE, buildAuthUrl } from "../oauth/pkce.js";
import type { OAuthProviderId } from "../types.js";

interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  usesPkce: boolean;
}

/**
 * Where a provider's credentials come from: the admin Settings tab first, then
 * the `.env` fallback for a deployment that prefers to configure it there.
 *
 * The settings toggle is authoritative — a provider turned off in the dashboard
 * is off even if its env vars are set — so an operator can disable a button
 * without deleting credentials. Env-only setups (no settings written) still work
 * because the settings default is "off with empty strings", which falls through
 * to the env values here.
 */
function credentials(provider: OAuthProviderId): { clientId: string; clientSecret: string } | null {
  const social = resolvedSocialAuth();

  if (provider === "google") {
    if (social.google.enabled) return { clientId: social.google.clientId, clientSecret: social.google.clientSecret };
    // No settings written, but env is present: honour the env-based config.
    if (!social.google.clientId && config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET) {
      return { clientId: config.GOOGLE_CLIENT_ID, clientSecret: config.GOOGLE_CLIENT_SECRET };
    }
    return null;
  }

  if (social.github.enabled) return { clientId: social.github.clientId, clientSecret: social.github.clientSecret };
  if (!social.github.clientId && config.GITHUB_CLIENT_ID && config.GITHUB_CLIENT_SECRET) {
    return { clientId: config.GITHUB_CLIENT_ID, clientSecret: config.GITHUB_CLIENT_SECRET };
  }
  return null;
}

function providerConfig(provider: OAuthProviderId): ProviderConfig | null {
  const creds = credentials(provider);
  if (!creds) return null;

  if (provider === "google") {
    return {
      ...creds,
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopes: ["openid", "email", "profile"],
      usesPkce: true,
    };
  }
  return {
    ...creds,
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: ["read:user", "user:email"],
    usesPkce: false,
  };
}

/** Which social providers are configured, for the portal to render buttons. */
export function availableProviders(): OAuthProviderId[] {
  return (["google", "github"] as OAuthProviderId[]).filter((p) => providerConfig(p) !== null);
}

export function isProviderAvailable(provider: OAuthProviderId): boolean {
  return providerConfig(provider) !== null;
}

function redirectUri(provider: OAuthProviderId): string {
  return `${resolvedPublicUrl()}/api/portal/oauth/${provider}/callback`;
}

interface PendingLogin {
  provider: OAuthProviderId;
  codeVerifier?: string;
  /** A referral code captured from the invite link, replayed at account creation. */
  referralCode?: string;
  createdAt: number;
}

const pending = new Map<string, PendingLogin>();
const STATE_TTL_MS = 10 * 60 * 1000;

function prunePending(): void {
  const now = Date.now();
  for (const [state, login] of pending) {
    if (now - login.createdAt > STATE_TTL_MS) pending.delete(state);
  }
}

/** Build the provider consent URL and remember the state. Null if unavailable. */
export function beginLogin(provider: OAuthProviderId, referralCode?: string): { url: string } | null {
  const cfg = providerConfig(provider);
  if (!cfg) return null;
  prunePending();

  const state = randomBytes(16).toString("hex");
  const login: PendingLogin = { provider, createdAt: Date.now() };
  if (referralCode && referralCode.trim()) login.referralCode = referralCode.trim();

  let codeChallenge: string | undefined;
  let codeChallengeMethod: "S256" | "plain" = "S256";
  if (cfg.usesPkce) {
    const pkce = generatePKCE("S256");
    login.codeVerifier = pkce.codeVerifier;
    codeChallenge = pkce.codeChallenge;
  }
  pending.set(state, login);

  const url = cfg.usesPkce
    ? buildAuthUrl(
        cfg.authorizeUrl,
        cfg.clientId,
        redirectUri(provider),
        cfg.scopes,
        codeChallenge!,
        state,
        provider === "google" ? { access_type: "online", prompt: "select_account" } : undefined,
        codeChallengeMethod
      )
    : `${cfg.authorizeUrl}?${new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri(provider),
        scope: cfg.scopes.join(" "),
        state,
        allow_signup: "true",
      }).toString()}`;

  return { url };
}

export interface SocialProfile {
  provider: OAuthProviderId;
  providerUserId: string;
  email: string | null;
  /** The provider vouches that `email` is verified and belongs to this person. */
  emailVerified: boolean;
  displayName: string;
  /** Carried from the invite link through the OAuth round-trip, if one was used. */
  referralCode?: string;
}

/**
 * Finish a login: validate state, exchange the code, fetch the profile.
 *
 * Returns the normalised profile, or throws with a message the callback page can
 * show. The state entry is consumed on use, so a replayed callback fails.
 */
export async function completeLogin(
  provider: OAuthProviderId,
  code: string,
  state: string
): Promise<SocialProfile> {
  const cfg = providerConfig(provider);
  if (!cfg) throw new Error(`${provider} sign-in is not configured`);

  prunePending();
  const login = pending.get(state);
  if (!login || login.provider !== provider) {
    throw new Error("This sign-in link has expired or is invalid. Try again.");
  }
  pending.delete(state);

  const accessToken = await exchangeSocialCode(cfg, provider, code, login.codeVerifier);
  const profile = provider === "google"
    ? await fetchGoogleProfile(accessToken)
    : await fetchGithubProfile(accessToken);
  if (login.referralCode) profile.referralCode = login.referralCode;
  return profile;
}

async function exchangeSocialCode(
  cfg: ProviderConfig,
  provider: OAuthProviderId,
  code: string,
  codeVerifier?: string
): Promise<string> {
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: redirectUri(provider),
  });
  if (codeVerifier) params.set("code_verifier", codeVerifier);

  const res = await fetch(cfg.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: params.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Token exchange failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error("Token exchange returned no access token");
  return data.access_token;
}

async function fetchGoogleProfile(accessToken: string): Promise<SocialProfile> {
  const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Could not read Google profile (${res.status})`);
  const p = (await res.json()) as { sub: string; email?: string; email_verified?: boolean; name?: string };
  return {
    provider: "google",
    providerUserId: p.sub,
    email: p.email ?? null,
    emailVerified: Boolean(p.email && p.email_verified),
    displayName: p.name || (p.email ? p.email.split("@")[0] : "Google user"),
  };
}

async function fetchGithubProfile(accessToken: string): Promise<SocialProfile> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "brouter",
  };
  const res = await fetch("https://api.github.com/user", { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Could not read GitHub profile (${res.status})`);
  const p = (await res.json()) as { id: number; login: string; name?: string; email?: string };

  // GitHub often withholds the email from /user; fetch the verified primary.
  let email = p.email ?? null;
  let emailVerified = false;
  if (!email) {
    try {
      const emailsRes = await fetch("https://api.github.com/user/emails", { headers, signal: AbortSignal.timeout(15_000) });
      if (emailsRes.ok) {
        const emails = (await emailsRes.json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
        const primary = emails.find((e) => e.primary && e.verified);
        const anyVerified = primary ?? emails.find((e) => e.verified);
        email = anyVerified?.email ?? null;
        emailVerified = Boolean(anyVerified);
      }
    } catch {
      /* email stays null — the account is still usable */
    }
  }

  return {
    provider: "github",
    providerUserId: String(p.id),
    email,
    emailVerified,
    displayName: p.name || p.login || "GitHub user",
  };
}
