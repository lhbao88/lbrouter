/**
 * The user-facing portal API, gated by a session token (NOT the admin password).
 *
 * End users register (email/password or Google/GitHub), mint their own `br_...`
 * keys, attach admin-published combos, and watch their credit wallet. Everything
 * a user can reach here is scoped to their own account: their keys, their usage,
 * their wallet — never anyone else's, and never the router's config.
 *
 * Mounted at `/api/portal` in `index.ts`. Auth middleware sets `user` on the
 * context from a valid session token; a handful of routes (register, login, the
 * OAuth dance, provider list) are public and skip it.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { resolvedPublicUrl, signupGrantUsd, requireEmailVerification, brandName, resolvedReferral, defaultUserRpmLimit, registrationEnabled, signupDisabledNotice, freeTokenBudget, freeTokenWindowStart, getSettings, topupRequestsEnabled, rewardsAvailable, maxKeysPerUser, maxSignupsPerIpPerDay, blockedEmailDomains, allowedEmailDomains } from "../settings.js";
import { isDisposableEmail, emailDomainAllowed } from "../auth/disposableEmail.js";
import { verifyTurnstile, turnstileRequired, turnstileSiteKey } from "../auth/turnstile.js";
import { clientIp } from "../net/clientIp.js";
import { RateLimiter, rateLimitEnabled } from "./rateLimit.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import {
  isEmailConfigured,
  sendVerification,
  sendPasswordReset,
  sendTopupRequestToAdmin,
} from "../services/mailer.js";
import { issueToken, verifyToken, issueDownloadToken, verifyDownloadToken } from "../auth/session.js";
import {
  availableProviders,
  beginLogin,
  completeLogin,
  isProviderAvailable,
} from "../auth/socialOauth.js";
import {
  getUserById,
  getUserByEmail,
  getUserByCanonicalEmail,
  getPasswordHash,
  createUser,
  updateUser,
  findOrCreateOAuthUser,
  getUserByOAuth,
  getWallet,
  adjustWallet,
  getTransactions,
  getPublishedCatalog,
  getCatalogEntry,
  getUserUsage,
  getUserUsageLogs,
  getUserUsageLogsPaged,
  getUserUsageRowsForExport,
  getUserUsageBreakdown,
  getUserSpendSeries,
  getUserWalletSummary,
  getUserFreeTokensUsed,
  getEarnedTokenBalance,
  getUserGiftRedemptions,
  redeemGiftCode,
  usageWindow,
  issueEmailToken,
  consumeEmailToken,
  createTopupRequest,
  getTopupRequestsByUser,
  getUserByReferralCode,
  setReferredBy,
  recordReferral,
  getReferralStats,
  usdToMicros,
  microsToUsd,
  getUsageByKey,
  getKeyUsageDetail,
  recordSignupIp,
  signupIpBlocked,
} from "../store/userRepos.js";
import {
  createApiKey,
  getApiKeysByUser,
  countApiKeysByUser,
  getApiKeyById,
  updateApiKey,
  rotateApiKey,
  deleteApiKey,
  getComboByName,
  getComboActivity,
} from "../store/repos.js";
import type { ApiKeyPolicy } from "../store/repos.js";
import type { UsageLogFilter } from "../store/userRepos.js";
import { routeRequest } from "./v1.js";
import { computeValueScore } from "../services/valueScore.js";
import type { ApiKey, OAuthProviderId, User } from "../types.js";

type Vars = { Variables: { user: User } };
const portal = new Hono<Vars>();

// ────────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────────

async function readJson(c: Context): Promise<Record<string, any> | { __error: string }> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return { __error: "Request body must be valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { __error: "Request body must be a JSON object" };
  }
  return parsed as Record<string, any>;
}
function isBodyError(v: any): v is { __error: string } {
  return typeof v?.__error === "string";
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** UI/email languages the client ships, matching public/i18n.js. */
const SUPPORTED_LOCALES = ["en", "zh", "vi"];

/**
 * Normalise a requested locale to one the UI can actually render. An unknown or
 * missing value becomes null ("never chosen"), so a bad client cannot leave the
 * account on a language the interface has no strings for.
 */
function normaliseLocale(value: unknown): string | null {
  return typeof value === "string" && SUPPORTED_LOCALES.includes(value) ? value : null;
}


/**
 * Abuse limits for the unauthenticated auth routes, one bucket per kind of work.
 *
 * The windows are generous enough for a person who mistypes a password a few
 * times, tight enough that a script cannot walk a password or spray signup/
 * reset emails. Each is keyed by client IP (see {@link clientIp}); when the IP is
 * unknown they all share one bucket, which is the safe direction for a limit.
 */
const loginLimiter = new RateLimiter({ max: 10, windowMs: 15 * 60 * 1000, enabled: rateLimitEnabled() });
const registerLimiter = new RateLimiter({ max: 20, windowMs: 60 * 60 * 1000, enabled: rateLimitEnabled() });
const emailLimiter = new RateLimiter({ max: 5, windowMs: 15 * 60 * 1000, enabled: rateLimitEnabled() });
const codeLimiter = new RateLimiter({ max: 10, windowMs: 15 * 60 * 1000, enabled: rateLimitEnabled() });

/**
 * Charge one call against `limiter` for this client, or return the 429 to send.
 *
 * Call at the very top of a handler, before the hash/DB/email work, so a throttled
 * request does none of it. Returns null when the call may proceed.
 */
function rateLimit(c: Context, limiter: RateLimiter): Response | null {
  const result = limiter.check(clientIp(c) ?? "unknown");
  if (result.allowed) return null;
  c.header("Retry-After", String(result.retryAfter));
  return c.json({ error: "Too many attempts. Please wait a moment and try again." }, 429);
}

/** Public shape of the signed-in user plus wallet, for the portal to render. */
function meView(user: User) {
  const wallet = getWallet(user.id);
  const last24 = getUserUsage(user.id, 24);
  const last7 = getUserUsage(user.id, 24 * 7);
  const allTime = getUserUsage(user.id, 24 * 365 * 20);
  const balanceUsd = microsToUsd(wallet.balanceMicros);
  const summary = getUserWalletSummary(user.id);

  /**
   * Every figure carries the window it covers.
   *
   * The portal used to show lifetime spend on Overview and 7-day spend on Usage
   * with neither labelled, so the same account read `$182.40` on one page and
   * `$3.64` on the next — two numbers, one question, and no way to tell which
   * was which. A period is part of the number, not a detail of the page that
   * happens to render it.
   */
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    hasPassword: user.hasPassword,
    locale: user.locale,
    createdAt: user.createdAt,
    wallet: { balanceMicros: wallet.balanceMicros, balanceUsd },
    // The low-balance alert the user set (USD), or null when off. Shown and edited
    // on the Settings tab.
    lowBalanceAlertUsd: user.lowBalanceThresholdMicros != null ? microsToUsd(user.lowBalanceThresholdMicros) : null,
    usage: {
      last24: { ...last24, spendUsd: microsToUsd(last24.spendMicros), period: usageWindow(24) },
      last7: { ...last7, spendUsd: microsToUsd(last7.spendMicros), period: usageWindow(24 * 7) },
      total: { requests: allTime.requests, spendUsd: microsToUsd(allTime.spendMicros) },
      // Runway now comes from the wallet summary, which averages burn over the
      // account's own history rather than extrapolating a single day.
      runwayDays: summary.runwayDays,
      dailyBurnUsd: microsToUsd(summary.dailyBurnMicros),
    },
    // Free-model token budget: tokens used on free combos in the current window,
    // the operator's cap (null = unlimited), and the window it resets on. Shown
    // on the Overview so a user can see how much of the free allowance is left.
    freeTokens: (() => {
      const budget = freeTokenBudget();
      const period = budget?.period ?? "lifetime";
      // Earned tokens that are still unspent and unexpired — what the gateway
      // adds to the allowance today. Broken out so the UI can say how much of
      // the ceiling came from tasks, and when it lapses.
      const earned = getEarnedTokenBalance(user.id);
      return {
        used: getUserFreeTokensUsed(user.id, freeTokenWindowStart(period)),
        limit: budget ? budget.limit + earned : null,
        baseLimit: budget?.limit ?? null,
        earnedTokens: earned,
        earnedExpiryDays: getSettings().earnedTokenExpiryDays,
        period,
      };
    })(),
  };
}

// ────────────────────────────────────────────────────────────────────────────────
// Public routes (no session): auth
// ────────────────────────────────────────────────────────────────────────────────

/** Providers available for social sign-in, so the portal knows which buttons to show. */
portal.get("/providers", (c) => {
  return c.json({ social: availableProviders() });
});

/**
 * Public connection info the portal shows in its quick-start — the base URL a
 * client points at. Kept on the portal (not the admin `/api/meta`, which needs
 * the admin password) so a signed-out visitor's page can render without a 401.
 */
portal.get("/meta", (c) => {
  const referral = resolvedReferral();
  return c.json({
    baseUrl: `${resolvedPublicUrl()}/v1`,
    brandName: brandName(),
    // So the sign-up form can show a referral-code field only when the program
    // is on. A referral code arriving while it is off is simply ignored.
    referralEnabled: referral.enabled,
    referralRefereeRewardUsd: referral.refereeRewardUsd,
    referralReferrerRewardUsd: referral.referrerRewardUsd,
    // So the portal hides the sign-up path when the admin has closed it, rather
    // than letting a visitor fill a form that the server will refuse.
    registrationEnabled: registrationEnabled(),
    registrationDisabledMessage: signupDisabledNotice(),
    // Empty when Turnstile is off; the portal loads the widget only when set.
    turnstileSiteKey: turnstileSiteKey(),
    // Empty when there is no allow-list; otherwise the domains a sign-up may use.
    allowedEmailDomains: allowedEmailDomains(),
    // Whether the "Ask the operator for credit" path is offered. The portal hides
    // the link when this is false, and the routes below refuse it too.
    topupRequestsEnabled: topupRequestsEnabled(),
    // The free-model token allowance, so the landing can advertise it ("N free
    // tokens a day/month"): null limit means unlimited is off (no band shown).
    freeTokens: (() => {
      const budget = freeTokenBudget();
      return budget ? { limit: budget.limit, period: budget.period } : null;
    })(),
    social: availableProviders(),
    // Whether "earn free tokens by completing tasks" is on, so the landing can
    // advertise it and the portal knows if the tab exists at all.
    rewardsEnabled: rewardsAvailable(),
  });
});

/**
 * The public storefront: published combos with their prices, for the landing and
 * Pricing pages a signed-out visitor sees. No session required — it exposes only
 * what the operator chose to publish, the same set a signed-in user's /catalog
 * returns, minus per-user health detail.
 */
portal.get("/pricing", (c) => {
  const entries = getPublishedCatalog().map((e) => ({
    title: e.title || e.comboName,
    description: e.description,
    access: e.access,
    priceInputPerMTokensUsd: microsToUsd(e.priceInputPerMTokensMicros),
    priceOutputPerMTokensUsd: microsToUsd(e.priceOutputPerMTokensMicros),
    // Shown so a buyer can see what a cached turn costs: null means the
    // upstream convention (a tenth of input), which the client displays as such.
    priceCacheReadPerMTokensUsd:
      e.priceCacheReadPerMTokensMicros === null ? null : microsToUsd(e.priceCacheReadPerMTokensMicros),
    priceCacheWritePerMTokensUsd:
      e.priceCacheWritePerMTokensMicros === null ? null : microsToUsd(e.priceCacheWritePerMTokensMicros),
    // A limited-time combo shows its total active-time window on the pricing
    // page; null for an unlimited one.
    budgetHours:
      e.timeBudgetSecs !== null && e.timeBudgetSecs > 0
        ? Math.round((e.timeBudgetSecs / 3600) * 100) / 100
        : null,
  }));
  return c.json(entries);
});

portal.post("/register", async (c) => {
  const limited = rateLimit(c, registerLimiter);
  if (limited) return limited;
  // Closed registration: refuse before touching the body, and flag it so the
  // portal can show the "sign-ups are off" modal rather than a bare error.
  if (!registrationEnabled()) {
    return c.json({ error: signupDisabledNotice(), registrationDisabled: true }, 403);
  }
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const ip = clientIp(c);
  // Durable per-IP daily cap, checked before the more expensive work below.
  // This complements the in-memory rate limiter above: it survives a restart and
  // turns a rotating-identity script from one machine into a hard stop.
  if (signupIpBlocked(ip, maxSignupsPerIpPerDay())) {
    c.header("Retry-After", "3600");
    return c.json({ error: "Too many accounts have been created from your network today. Please try again later." }, 429);
  }

  const email = String(data.email ?? "").trim().toLowerCase();
  const password = String(data.password ?? "");
  const displayName = String(data.displayName ?? "").trim();

  if (!EMAIL_RE.test(email)) return c.json({ error: "Enter a valid email address." }, 400);
  if (password.length < 8) return c.json({ error: "Password must be at least 8 characters." }, 400);
  // Allow-list, when the operator set one: only these email domains may sign up.
  // Refused with a flag and the list so the portal can show a clear modal rather
  // than a bare error string.
  const allowList = allowedEmailDomains();
  if (!emailDomainAllowed(email, allowList)) {
    return c.json(
      {
        error: `Sign-ups are limited to these email domains: ${allowList.join(", ")}. Please use one of them.`,
        emailDomainNotAllowed: true,
        allowedEmailDomains: allowList,
      },
      400
    );
  }
  // Disposable/throwaway domains are refused outright: the cheapest signup-farm
  // vector is a script pointed at a free-inbox API, and a real person rarely
  // needs one the built-in list (or the operator's) covers.
  if (isDisposableEmail(email, blockedEmailDomains())) {
    return c.json({ error: "Please sign up with a permanent email address — disposable inboxes are not accepted." }, 400);
  }
  // One mailbox, one account: refuse a `+tag` sub-address or (Gmail) dotted alias
  // when the base address is already registered. Without this, one real inbox
  // mints unlimited distinct addresses that slip past the plain comparison and
  // the disposable-domain list — the observed `foo+<tag>@gmail.com` wave.
  const existing = getUserByCanonicalEmail(email);
  if (existing) {
    return c.json(
      {
        error: existing.email === email
          ? "An account with this email already exists."
          : "An account already exists for this mailbox. Log in, or ask the operator for extra accounts.",
        emailExists: true,
      },
      409
    );
  }

  // Turnstile gate, when the operator has configured it. Verified before the
  // password is hashed or the account is written, so a bot's request costs us
  // nothing beyond one failed challenge check.
  if (turnstileRequired()) {
    const token = String(data.turnstileToken ?? "");
    const check = await verifyTurnstile(token, ip);
    if (!check.ok) return c.json({ error: check.error }, 400);
  }

  const passwordHash = await hashPassword(password);

  /**
   * Verification gate: when the admin requires it AND email is configured, the
   * account is created unverified and a code is emailed. The client is told to
   * collect the code rather than being handed a session token, so an unverified
   * account cannot sign in. If email is not configured the requirement cannot be
   * met, so the account is created verified — better than locking everyone out.
   */
  const mustVerify = requireEmailVerification() && isEmailConfigured();
  // A language chosen on the sign-up screen rides into the account so the very
  // first (verification) email is already in the right language.
  const locale = normaliseLocale(data.locale);
  const user = createUser({ email, passwordHash, displayName, emailVerified: !mustVerify, locale });
  // Record the IP behind this account for the durable daily cap. Best-effort:
  // a missing IP (test harness) is simply not recorded, never a failure.
  recordSignupIp(ip ?? "", user.id);

  // Attach a referral if a valid code was supplied. Done at account creation
  // (before verification) so the link is recorded even if the user takes a while
  // to confirm; the reward itself is only granted once the account is active —
  // here for the immediate path, or in verify-email for the gated path.
  applyReferral(user.id, data.referralCode);

  if (mustVerify) {
    const code = issueEmailToken(user.id, email, "verify");
    await sendVerification(email, code, user.locale);
    return c.json({ verificationRequired: true, email }, 201);
  }

  // Optional signup credit, so a new account can try a paid combo without a top-up.
  const grant = signupGrantUsd();
  if (grant > 0) {
    adjustWallet(user.id, usdToMicros(grant), "signup_grant", "signup");
  }
  grantReferralReward(user.id, ip);

  return c.json({ token: issueToken(user), user: meView(user) }, 201);
});

/**
 * Link a new account to its referrer, if `code` names a valid one.
 *
 * Sets `referredBy` on the account (once — a second call is a no-op) but does
 * NOT grant credit yet; `grantReferralReward` does that once the account is
 * active, so a referrer cannot farm rewards from accounts that never verify.
 * An unknown or self code is silently ignored: a bad referral must not block a
 * signup.
 */
function applyReferral(refereeId: string, code: unknown): void {
  const raw = typeof code === "string" ? code.trim() : "";
  if (!raw || !resolvedReferral().enabled) return;
  const referrer = getUserByReferralCode(raw);
  if (!referrer || referrer.id === refereeId) return;
  try {
    setReferredBy(refereeId, referrer.id);
  } catch {
    /* a bad referral never blocks a signup */
  }
}

/** Grant the referral reward for an account that has just become active. */
function grantReferralReward(refereeId: string, signupIp: string | null): void {
  const user = getUserById(refereeId);
  if (!user?.referredBy) return;
  try {
    recordReferral(user.referredBy, refereeId, signupIp);
  } catch {
    /* best effort — a failed reward must not break the signup response */
  }
}

/** Confirm a verification code, activate the account, and sign the user in. */
portal.post("/verify-email", async (c) => {
  const limited = rateLimit(c, codeLimiter);
  if (limited) return limited;
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const code = String(data.code ?? "").trim();
  if (!code) return c.json({ error: "Enter the code from your email." }, 400);

  const userId = consumeEmailToken("verify", code);
  if (!userId) return c.json({ error: "That code is invalid or has expired. Request a new one." }, 400);

  const user = updateUser(userId, { emailVerified: true });
  if (!user) return c.json({ error: "Account no longer exists." }, 404);

  // The signup credit is granted here rather than at register time, so a bonus is
  // only handed to an account that actually confirmed a working address.
  const grant = signupGrantUsd();
  if (grant > 0) adjustWallet(user.id, usdToMicros(grant), "signup_grant", "signup");
  grantReferralReward(user.id, clientIp(c));

  return c.json({ token: issueToken(user), user: meView(user) });
});

/** Re-send a verification code to an account that has not confirmed yet. */
portal.post("/resend-verification", async (c) => {
  const limited = rateLimit(c, emailLimiter);
  if (limited) return limited;
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const email = String(data.email ?? "").trim().toLowerCase();
  const user = email ? getUserByEmail(email) : null;

  // Always answer the same way, so this cannot be used to probe which emails
  // have accounts. Only actually send when there is an unverified account.
  if (user && !user.emailVerified && isEmailConfigured()) {
    await sendVerification(email, issueEmailToken(user.id, email, "verify"), user.locale);
  }
  return c.json({ ok: true });
});

portal.post("/login", async (c) => {
  const limited = rateLimit(c, loginLimiter);
  if (limited) return limited;
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const email = String(data.email ?? "").trim().toLowerCase();
  const password = String(data.password ?? "");

  const user = getUserByEmail(email);
  const hash = user ? getPasswordHash(user.id) : null;

  // Run a verify even when the user is unknown, so a missing account and a wrong
  // password take about the same time — no account-enumeration oracle.
  const ok = hash ? await verifyPassword(password, hash) : await verifyPassword(password, "0".repeat(32) + ":" + "0".repeat(128));

  if (!user || !hash || !ok) return c.json({ error: "Wrong email or password." }, 401);
  if (user.disabled) return c.json({ error: "This account is disabled." }, 403);
  if (!user.emailVerified && requireEmailVerification() && isEmailConfigured()) {
    return c.json({ error: "Confirm your email first — check your inbox for the code.", verificationRequired: true, email }, 403);
  }

  return c.json({ token: issueToken(user), user: meView(user) });
});

// ── Password reset (forgot password) ───────────────────────────────────────

/** Start a reset: always 200, only actually emails when the account exists. */
portal.post("/forgot-password", async (c) => {
  const limited = rateLimit(c, emailLimiter);
  if (limited) return limited;
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const email = String(data.email ?? "").trim().toLowerCase();
  const user = email ? getUserByEmail(email) : null;

  if (user && getPasswordHash(user.id) && isEmailConfigured()) {
    await sendPasswordReset(email, issueEmailToken(user.id, email, "reset"), user.locale);
  }
  // Same answer whether or not the account exists — no enumeration oracle.
  return c.json({ ok: true });
});

/** Finish a reset: a valid code plus a new password sets it and signs the user in. */
portal.post("/reset-password", async (c) => {
  const limited = rateLimit(c, codeLimiter);
  if (limited) return limited;
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const code = String(data.code ?? "").trim();
  const password = String(data.password ?? "");
  if (!code) return c.json({ error: "The reset link or code is missing." }, 400);
  if (password.length < 8) return c.json({ error: "Password must be at least 8 characters." }, 400);

  const userId = consumeEmailToken("reset", code);
  if (!userId) return c.json({ error: "That reset link is invalid or has expired. Request a new one." }, 400);

  const passwordHash = await hashPassword(password);
  const user = updateUser(userId, { passwordHash, emailVerified: true });
  if (!user) return c.json({ error: "Account no longer exists." }, 404);

  return c.json({ token: issueToken(user), user: meView(user) });
});

// ── Social OAuth ─────────────────────────────────────────────────────────────

portal.get("/oauth/:provider/start", (c) => {
  const provider = c.req.param("provider") as OAuthProviderId;
  if (provider !== "google" && provider !== "github") return c.json({ error: "Unknown provider" }, 404);
  // A referral code from the invite link rides through the OAuth round-trip so a
  // social sign-up is rewarded exactly like an email/password one.
  const referralCode = c.req.query("ref");
  const begun = beginLogin(provider, referralCode);
  if (!begun) return c.json({ error: `${provider} sign-in is not configured.` }, 404);
  return c.redirect(begun.url);
});

/**
 * OAuth redirect target. Finishes the login, then bounces to the portal with the
 * session token in the URL fragment (`/app#token=…`), which the SPA reads and
 * stores. A fragment never reaches the server or the logs.
 *
 * Failures take the same route: a `#error=` fragment back to the portal, which
 * shows it in a proper modal. Rendering a bare HTML page here was the ugliest
 * thing in the flow — a dead end with one "return" link.
 */
portal.get("/oauth/:provider/callback", async (c) => {
  const provider = c.req.param("provider") as OAuthProviderId;
  if (provider !== "google" && provider !== "github") return oauthError(c, "Unknown sign-in provider.");

  const code = c.req.query("code");
  const state = c.req.query("state");
  const err = c.req.query("error_description") || c.req.query("error");
  if (err) return oauthError(c, err);
  if (!code || !state) return oauthError(c, "The sign-in response was incomplete. Please try again.");

  try {
    const profile = await completeLogin(provider, code, state);
    // The provider's email links/creates an account only when it is verified; an
    // unverified one is ignored so a provider that lets a user set an arbitrary
    // address cannot be used to hijack the real owner's account.
    const trustedEmail = profile.emailVerified ? profile.email : null;
    // Registration can be closed only to NEW accounts: an existing account signs
    // in as usual, and one linked to a known email is not "new" either. Only when
    // the callback would create a fresh account do we turn the visitor away —
    // otherwise an operator who closes sign-ups would lock existing social users out.
    const returning =
      getUserByOAuth(provider, profile.providerUserId) ||
      (trustedEmail ? getUserByEmail(trustedEmail) : null);
    if (!returning && !registrationEnabled()) {
      return oauthError(c, `New sign-ups are closed. ${signupDisabledNotice()}`);
    }
    const { user, created } = findOrCreateOAuthUser(
      provider,
      profile.providerUserId,
      profile.email,
      profile.displayName,
      profile.emailVerified
    );
    if (user.disabled) return oauthError(c, "This account has been disabled.");

    // A social sign-up is a real signup: honour the referral link and grant the
    // same welcome credit the email/password path does. OAuth accounts are created
    // email-verified (the provider vouches for the address), so there is no separate
    // verify step — everything lands here. Only a genuinely new account is rewarded;
    // a returning login must not re-credit or re-refer.
    if (created) {
      applyReferral(user.id, profile.referralCode);
      const grant = signupGrantUsd();
      if (grant > 0) adjustWallet(user.id, usdToMicros(grant), "signup_grant", "signup");
      grantReferralReward(user.id, clientIp(c));
    }

    const token = issueToken(user);
    // Redirect with the token in the fragment; the portal app stores it and cleans the URL.
    return c.redirect(`${resolvedPublicUrl()}/#token=${encodeURIComponent(token)}`);
  } catch (error: any) {
    return oauthError(c, error.message || "Sign-in failed. Please try again.");
  }
});

/**
 * Bounce an OAuth failure back to the portal SPA, which renders it in a modal.
 *
 * The message rides in the URL fragment (never sent to the server or logged),
 * and the portal clears it from the address bar as soon as it is shown.
 */
function oauthError(c: Context, message: string): Response {
  const text = String(message || "Sign-in failed. Please try again.");
  return c.redirect(`${resolvedPublicUrl()}/#error=${encodeURIComponent(text)}`);
}

// ────────────────────────────────────────────────────────────────────────────────
// CSV export — authenticated by its own short-lived token, so it sits above the
// session middleware below. See `issueDownloadToken` for why.
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Quote one CSV field.
 *
 * Two separate hazards, and both corrupt the file for whoever opens it:
 *
 * 1. A comma, quote or newline inside a value splits or misaligns the row unless
 *    the field is quoted and its own quotes doubled. Model ids and user-chosen
 *    key labels routinely contain these.
 * 2. A leading `=`, `+`, `-` or `@` makes Excel and Sheets treat the field as a
 *    *formula* — a key label like `=1+1` becomes 2 on open, and a crafted one
 *    can reach out to an external address. Prefixing with an apostrophe forces
 *    it to be read as text, which is the documented mitigation.
 */
function csvField(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/** A whole CSV document from a header row and body rows. */
function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((row) => row.map(csvField).join(",")).join("\r\n") + "\r\n";
}

/**
 * GET /usage/export.csv — the filtered request log as a spreadsheet.
 *
 * Deliberately not paged: the point of an export is the whole filtered history,
 * not the fifty rows a page happened to show. Rows are capped (see
 * `getUserUsageRowsForExport`) and the cap is *reported* through a header rather
 * than silently applied — a truncated file that looks complete is worse than a
 * refused one, because it gets reconciled against.
 *
 * Cost is computed from the same catalog prices as the on-screen figures, so a
 * spreadsheet total matches the number the Usage tab showed.
 */
portal.get("/usage/export.csv", (c) => {
  const token = c.req.query("t") || "";
  const session = verifyDownloadToken(token);
  if (!session) return c.json({ error: "This download link has expired. Open the export again." }, 401);

  const user = getUserById(session.userId);
  if (!user || user.disabled) return c.json({ error: "Account unavailable." }, 401);

  const filter = logFilter(c, user, {});
  const { rows, truncated } = getUserUsageRowsForExport(user.id, filter);
  const from = (filter.from ?? "").slice(0, 10);
  const to = (filter.to ?? new Date().toISOString()).slice(0, 10);

  /**
   * The export is labelled the way the page is.
   *
   * Two things must not reach the file that the table already hides: the
   * upstream `model` (a provider-qualified id naming the operator's routing
   * infrastructure) and the stored combo name (operator shorthand, where the
   * published title is what users see). A spreadsheet is as much a user-facing
   * surface as the page, and arguably more likely to be forwarded.
   */
  const labelFor = (r: { combo?: string | null; model?: string }) => {
    if (r.combo) return getCatalogEntry(r.combo)?.title || r.combo;
    // A direct call has no combo; the model id is what the caller asked for.
    return r.model || "";
  };

  const body = toCsv(
    [
      "timestamp", "model", "combo", "key", "status",
      "prompt_tokens", "completion_tokens",
      // Cached tokens are broken out as their own columns: they are billed at
      // their own rates, so a spreadsheet that has only the two prompt columns
      // cannot reproduce the cost column — or show anyone the cache saving.
      "cache_read_tokens", "cache_write_tokens",
      "latency_ms", "cost_usd",
    ],
    rows.map((r) => [
      r.ts,
      // "model" is the display label (the combo's title, or the model id for a
      // direct call); "combo" keeps the id, since a spreadsheet pivoting by
      // combo needs a stable key that survives a title change.
      labelFor(r),
      r.combo ?? "",
      r.keyLabel ?? "",
      r.status,
      r.promptTokens ?? 0,
      r.completionTokens ?? 0,
      r.cacheReadTokens ?? 0,
      r.cacheWriteTokens ?? 0,
      r.latencyMs ?? 0,
      // Six decimals: a single cheap call rounds to 0.00 at two, and a column of
      // zeros does not add up to the spend shown on screen.
      (r.spendMicros / 1e6).toFixed(6),
    ])
  );

  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="usage-${from}-to-${to}.csv"`);
  c.header("X-Row-Count", String(rows.length));
  if (truncated) c.header("X-Truncated", "true");
  return c.body(body);
});

// ────────────────────────────────────────────────────────────────────────────────
// Session middleware — everything below requires a valid token
// ────────────────────────────────────────────────────────────────────────────────

portal.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") return next();
  const path = c.req.path;
  // Public routes handled above are matched before this middleware would run for
  // them because Hono runs matching middleware in order; but /oauth and the auth
  // routes are declared above, so anything reaching here is a guarded route.
  const auth = c.req.header("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  const session = token ? verifyToken(token) : null;
  if (!session) return c.json({ error: "Sign in to continue." }, 401);

  const user = getUserById(session.userId);
  if (!user) return c.json({ error: "Account no longer exists." }, 401);
  if (user.disabled) return c.json({ error: "This account is disabled." }, 403);

  c.set("user", user);
  await next();
});

// ────────────────────────────────────────────────────────────────────────────────
// Guarded routes
// ────────────────────────────────────────────────────────────────────────────────

portal.get("/me", (c) => c.json(meView(c.get("user"))));

portal.patch("/me", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const user = c.get("user");
  const patch: {
    displayName?: string;
    lowBalanceThresholdMicros?: number | null;
    lowBalanceNotifiedAt?: string | null;
    locale?: string | null;
  } = {};
  if (typeof data.displayName === "string") patch.displayName = data.displayName.trim();

  /**
   * UI language. Only the two shipped languages are accepted; anything else is
   * ignored rather than stored, so a bad client cannot leave the account on a
   * locale the UI cannot render. `null` clears the choice back to "browser's".
   */
  if ("locale" in data) {
    patch.locale = normaliseLocale(data.locale);
  }

  /**
   * Low-balance alert threshold, in USD. 0/empty/null turns it off. Changing the
   * threshold clears the "already notified" stamp, so a freshly-set alert can
   * fire on the next dip rather than being suppressed by a stale flag.
   */
  if ("lowBalanceAlertUsd" in data) {
    const usd = Number(data.lowBalanceAlertUsd);
    patch.lowBalanceThresholdMicros = Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1_000_000) : null;
    patch.lowBalanceNotifiedAt = null;
  }

  const updated = updateUser(user.id, patch) ?? user;
  return c.json(meView(updated));
});

/**
 * Change password from the signed-in account. Requires the current password —
 * a session token alone is not enough to reset it, so a stolen token cannot lock
 * the owner out. An OAuth-only account (no password yet) may set one without a
 * current password, which is how a social user adds email login.
 */
portal.post("/change-password", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const user = c.get("user");

  const current = String(data.currentPassword ?? "");
  const next = String(data.newPassword ?? "");
  if (next.length < 8) return c.json({ error: "New password must be at least 8 characters." }, 400);

  const existingHash = getPasswordHash(user.id);
  if (existingHash) {
    const ok = await verifyPassword(current, existingHash);
    if (!ok) return c.json({ error: "Your current password is incorrect." }, 403);
  }

  await updateUser(user.id, { passwordHash: await hashPassword(next) });
  return c.json({ ok: true });
});

/** The catalogue a user may browse and attach: published, with prices + health. */
portal.get("/catalog", (c) => {
  // Recent per-combo activity, keyed by combo name — the same source the admin
  // Combos tab's sparkline reads, so the portal strip matches it.
  const activity = getComboActivity(24);

  const entries = getPublishedCatalog().map((e) => {
    const combo = getComboByName(e.comboName);
    const stats = combo?.stats;
    const total = stats?.totalRequests ?? 0;
    const failures = stats?.totalFailures ?? 0;
    const successRate = total ? Math.round(((total - failures) / total) * 100) : null;
    // Same health read as the admin Combos tab: a live failure streak is
    // "failing", low success rate is "degraded", never-used is "unused".
    const status =
      !combo ? "missing"
      : total === 0 ? "unused"
      : (stats?.consecutiveFailures ?? 0) > 0 ? "failing"
      : successRate !== null && successRate < 90 ? "degraded"
      : "healthy";

    const act = activity[e.comboName];
    return {
      comboName: e.comboName,
      title: e.title || e.comboName,
      description: e.description,
      access: e.access,
      priceInputPerMTokensUsd: microsToUsd(e.priceInputPerMTokensMicros),
      priceOutputPerMTokensUsd: microsToUsd(e.priceOutputPerMTokensMicros),
      priceCacheReadPerMTokensUsd:
        e.priceCacheReadPerMTokensMicros === null ? null : microsToUsd(e.priceCacheReadPerMTokensMicros),
      priceCacheWritePerMTokensUsd:
        e.priceCacheWritePerMTokensMicros === null ? null : microsToUsd(e.priceCacheWritePerMTokensMicros),
      /**
       * Rate ceilings, when the operator set any: requests/minute (per key) and
       * tokens/minute (total). Both are 0 = "no combo-specific limit", so they
       * are published as null and the card just omits the line. Shown to the
       * user because a 429 mid-session is far less confusing when the cap was
       * stated up front.
       */
      rpmLimit: e.rpmLimit > 0 ? e.rpmLimit : null,
      tpmLimit: e.tpmLimit > 0 ? e.tpmLimit : null,
      status,
      /**
       * Active-time budget, when one is set: how much serving time the combo has
       * in total and how much is left. Null for an unlimited combo. The portal
       * uses `remainingPct` for a "time remaining" meter and hides an entry the
       * gateway would already refuse; it never shows the raw kind of upstream
       * routing behind it.
       */
      budget:
        e.timeBudgetSecs !== null && e.timeBudgetSecs > 0
          ? {
              totalHours: Math.round((e.timeBudgetSecs / 3600) * 100) / 100,
              remainingPct: Math.max(0, Math.round(((e.timeBudgetSecs - e.activeTimeSecs) / e.timeBudgetSecs) * 100)),
            }
          : null,
      /**
       * The recent-activity strip, exactly as the admin tab shows it: per-call
       * ticks (ok + latency), rolling success rate, average latency and TPS. The
       * portal renders the same sparkline from these so a user sees live health,
       * not just a one-word label.
       */
      activity: act
        ? { ticks: act.ticks, successRate: act.successRate, avgLatencyMs: act.avgLatencyMs, tps: act.tps }
        : null,
      /**
       * A "value for money" figure and, for one card, the "best value" badge.
       *
       * `valueScore` is null when the combo has not served traffic (no success
       * rate) or has no price — the UI then omits the figure rather than showing
       * a guess. `bestValue` is assigned to exactly one card, the highest
       * *non-null* score among healthy entries, so the badge never lands on an
       * unpriced, unused or failing model. See `src/services/valueScore.ts`.
       */
      valueScore: computeValueScore({
        successRate,
        avgLatencyMs: act?.avgLatencyMs ?? stats?.avgLatencyMs ?? 0,
        priceInputPerMTokensMicros: e.priceInputPerMTokensMicros,
        priceOutputPerMTokensMicros: e.priceOutputPerMTokensMicros,
      }),
      bestValue: false,
    };
  });

  // Crown the one healthy, scorable entry with the highest value score. Doing it
  // here, after every entry has a score, means "best" is relative to the whole
  // list — not per card — and ties go to the first in catalogue order.
  let best: { comboName: string; score: number } | null = null;
  for (const entry of entries) {
    if (entry.status !== "healthy" || entry.valueScore === null) continue;
    if (!best || entry.valueScore > best.score) {
      best = { comboName: entry.comboName, score: entry.valueScore };
    }
  }
  if (best) {
    const winner = entries.find((entry) => entry.comboName === best!.comboName);
    if (winner) winner.bestValue = true;
  }

  return c.json(entries);
});

/**
 * POST /playground — the portal's try-it box.
 *
 * Runs the *same* routing path a real call takes (`routeRequest`), so the model,
 * scope and credit rules a user sees here are the ones their app will hit.
 *
 * The key is settled **here, not in the form**: the browser has no business
 * choosing one, because the plaintext key is never needed (and never available —
 * keys are stored hashed) and the usage is attributed to a key the user already
 * owns either way. A caller that names a key by id gets that key (checked for
 * ownership); a caller that names none gets one chosen for the model being
 * tried, created on the spot if the account has no usable key yet. That is what
 * lets the playground be "pick a model and type" — the first thing anyone tries
 * — without first sending them to another tab to make a key, and without the
 * sign-up friction of a trial that demands setup before it will answer.
 *
 * Non-streaming by design: a browser wants one JSON object to render, and the
 * usage it logs is attributed to the chosen key exactly as a real call would be.
 */
portal.post("/playground", async (c) => {
  const user = c.get("user");
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const keyId = String(data.keyId ?? "").trim();
  const prompt = String(data.prompt ?? "").trim();
  const comboName = String(data.model ?? "").replace(/^@/, "").trim();
  if (!prompt) return c.json({ error: "Enter a message." }, 400);
  if (!comboName) return c.json({ error: "Choose a model." }, 400);

  // Only published models are reachable, matching what /v1 allows for a user key.
  if (!getPublishedCatalog().some((e) => e.comboName === comboName)) {
    return c.json({ error: `The model '${comboName}' is not available.` }, 403);
  }

  const resolved = keyId ? playgroundKeyById(user.id, keyId) : playgroundKeyFor(user.id, comboName);
  if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);
  const key = resolved.key;

  const response = await routeRequest(
    // Sent bare, matching the id /v1/models lists and what a client's model
    // field carries: the resolver looks the name up as a combo before falling
    // back to a bare model id, so the `@` sigil is unnecessary here.
    { model: comboName, messages: [{ role: "user", content: prompt }], stream: false },
    key,
    "openai"
  );

  // Success passes straight through.
  if (response.ok) return response;

  /**
   * A failure comes back as **200 with an `error` field**, never the upstream
   * status.
   *
   * The portal client treats any 401 on a session request as "your session
   * expired" and signs the user out — so relaying a provider's 401 (a bad
   * upstream key, which is the operator's problem, not the user's) would log them
   * out mid-sentence. The playground is an interactive box, not a REST contract,
   * so it reports the failure in the body and lets the UI render it.
   */
  let message = `Request failed (${response.status})`;
  try {
    const payload = (await response.clone().json()) as any;
    message = payload?.error?.message ?? payload?.message ?? message;
  } catch {
    /* keep the generic message */
  }
  return c.json({ ok: false, upstreamStatus: response.status, error: message });
});

/** A key named by id, if it is this user's and enabled. */
function playgroundKeyById(
  userId: string,
  keyId: string
): { key: ApiKey } | { error: string; status: ContentfulStatusCode } {
  const key = getApiKeyById(keyId);
  // Same 404 for "no such key" and "someone else's key" — no probing.
  if (!key || key.userId !== userId) return { error: "API key not found", status: 404 };
  if (!key.enabled) return { error: "That API key is disabled.", status: 400 };
  return { key };
}

/**
 * The key a playground call runs on when the caller named none.
 *
 * Preference order, and why:
 *
 * 1. A key that already allows this combo — so the playground behaves like the
 *    key the user would really call with, and the call shows up in that key's
 *    usage rather than in a throwaway one.
 * 2. Otherwise the most recent usable key, when its allowance list is empty. An
 *    empty list means "every public combo" for a user key (see the keys route),
 *    so it already covers what is being tried and must not be rewritten.
 * 3. Otherwise a key *for this model*, created once and reused on later sends —
 *    the alternative, quietly widening the user's existing key to every model
 *    the playground can reach, would be exactly what the per-key scoping was
 *    there to prevent.
 *
 * Keys past a request or token cap are skipped: picking one would fail the call
 * before it left the gateway. If every key is exhausted, the request still goes
 * out on the newest one, so the refusal is the gateway's own "limit reached"
 * rather than a vague error from the playground.
 */
function playgroundKeyFor(userId: string, comboName: string): { key: ApiKey } {
  const usable = getApiKeysByUser(userId).filter(
    (k) =>
      k.enabled &&
      (!k.expiresAt || new Date(k.expiresAt).getTime() > Date.now()) &&
      (k.requestLimit === null || k.requestCount < k.requestLimit) &&
      (k.tokenLimit === null || k.tokensUsed < k.tokenLimit)
  );

  const exact = usable.find((k) => k.allowedCombos.includes(comboName));
  if (exact) return { key: exact };
  const anyCombo = usable.find((k) => k.allowedCombos.length === 0);
  if (anyCombo) return { key: anyCombo };

  const latest = usable[0] ?? getApiKeysByUser(userId)[0];
  if (latest) {
    latest.allowedCombos = [...new Set([...latest.allowedCombos, comboName])];
    return { key: latest };
  }

  // Nothing usable: mint one. It is a real key — it will show up under API keys
  // with this model attached, which is also the honest picture of what just
  // happened.
  return { key: createApiKey("Playground", { userId, allowedCombos: [comboName] }).apiKey };
}

// ── API keys (scoped to the user) ──────────────────────────────────────────────

/** Only combos the user is actually allowed to attach — the published set. */
function allowedComboNames(): Set<string> {
  return new Set(getPublishedCatalog().map((e) => e.comboName));
}

/**
 * Filter a requested combo list down to what the user may attach. A combo not in
 * the published catalogue is dropped rather than erroring, so a stale client
 * cannot grant itself access to a hidden or unpublished combo.
 */
function sanitizeCombos(requested: unknown): string[] {
  if (!Array.isArray(requested)) return [];
  const allowed = allowedComboNames();
  return [...new Set(requested.filter((v): v is string => typeof v === "string" && allowed.has(v)))];
}

/**
 * A user-supplied spend cap in USD → micro-USD, or null for "no cap".
 *
 * The form sends dollars (what every other money field here uses); a blank,
 * zero, negative or non-numeric value means no cap. The store's `normaliseLimit`
 * would drop a 0 anyway, but converting here keeps the unit boundary explicit:
 * nothing above this line deals in micros.
 */
function spendLimitFromInput(usd: unknown): number | null {
  const num = Number(usd);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 1_000_000);
}

function keyView(key: {
  id: string;
  label: string;
  keyPreview: string;
  enabled: boolean;
  allowedCombos: string[];
  requestCount: number;
  rpmLimit: number | null;
  expiresAt: string | null;
  spendLimitMicros: number | null;
  spendMicros: number;
  lastUsedAt: string | null;
  createdAt: string;
}) {
  return {
    id: key.id,
    label: key.label,
    keyPreview: key.keyPreview,
    enabled: key.enabled,
    allowedCombos: key.allowedCombos,
    requestCount: key.requestCount,
    rpmLimit: key.rpmLimit,
    expiresAt: key.expiresAt,
    // Exposed as USD so the client form shows dollars, matching every other
    // money figure in the portal; the store keeps micro-USD.
    spendLimitUsd: key.spendLimitMicros === null ? null : microsToUsd(key.spendLimitMicros),
    spendUsd: microsToUsd(key.spendMicros),
    lastUsedAt: key.lastUsedAt,
    createdAt: key.createdAt,
  };
}

portal.get("/keys", (c) => {
  const user = c.get("user");
  return c.json(getApiKeysByUser(user.id).map(keyView));
});

/**
 * Per-key usage rollup: every key the user owns with its request count, tokens,
 * and spend. Registered before `/keys/:id` so "usage" is not read as an id.
 */
portal.get("/keys/usage", (c) => {
  const user = c.get("user");
  const hours = Number(c.req.query("hours"));
  const rows = getUsageByKey(user.id, Number.isFinite(hours) && hours > 0 ? hours : undefined);
  return c.json(
    rows.map((r) => ({
      id: r.id,
      label: r.label,
      keyPreview: r.keyPreview,
      enabled: r.enabled !== 0,
      lastUsedAt: r.lastUsedAt ?? null,
      requests: r.requests ?? 0,
      failures: r.failures ?? 0,
      // Cache tokens count toward the total, matching the Usage tab's headline
      // figure. Summing only prompt+completion made a key that read a large
      // cached prefix look like it had used a fraction of what the tab showed —
      // the same traffic, two very different numbers.
      tokens:
        (r.promptTokens ?? 0) +
        (r.completionTokens ?? 0) +
        (r.cacheReadTokens ?? 0) +
        (r.cacheWriteTokens ?? 0),
      spendUsd: microsToUsd(r.spendMicros ?? 0),
    }))
  );
});

/** One key's detail: its settings plus lifetime totals and recent requests. */
portal.get("/keys/:id/usage", (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const detail = getKeyUsageDetail(user.id, id);
  if (!detail) return c.json({ error: "API key not found" }, 404);
  return c.json({
    key: {
      id: detail.key.id,
      label: detail.key.label,
      keyPreview: detail.key.keyPreview,
      enabled: detail.key.enabled !== 0,
      lastUsedAt: detail.key.lastUsedAt ?? null,
      createdAt: detail.key.createdAt,
    },
    totals: {
      requests: detail.totals.requests,
      failures: detail.totals.failures,
      promptTokens: detail.totals.promptTokens,
      completionTokens: detail.totals.completionTokens,
      cacheReadTokens: detail.totals.cacheReadTokens,
      cacheWriteTokens: detail.totals.cacheWriteTokens,
      spendUsd: microsToUsd(detail.totals.spendMicros),
    },
    logs: detail.logs,
  });
});

portal.post("/keys", async (c) => {
  const user = c.get("user");
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  // Per-user key cap: each key carries its own per-minute budget, so an
  // unbounded count would multiply a user's effective rate and let a harvested
  // account stockpile keys for later abuse. The operator sets (and can lift) it.
  const keyCap = maxKeysPerUser();
  if (keyCap !== null && countApiKeysByUser(user.id) >= keyCap) {
    return c.json(
      { error: `You have reached the maximum of ${keyCap} API keys. Delete one you no longer use, or ask the operator to raise the limit.` },
      409
    );
  }

  const policy: ApiKeyPolicy = {
    userId: user.id,
    // A user's key is always scoped to combos — it can never call a bare model or
    // a combo the operator has not published to the catalogue.
    allowedCombos: sanitizeCombos(data.allowedCombos),
    // A per-minute cap on self-service keys by default, so one user cannot flood
    // the shared upstream accounts. The operator sets the value (0 = unlimited).
    rpmLimit: defaultUserRpmLimit(),
    // Optional per-key ceiling and expiry the user sets for their own app. Both
    // are normalised by the store (a past expiry or zero limit means "off").
    expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : null,
    spendLimitMicros: spendLimitFromInput(data.spendLimitUsd),
  };
  const label = String(data.label ?? "").trim() || "My key";
  const { key, apiKey } = createApiKey(label, policy);
  // The plaintext key is returned exactly once.
  return c.json({ key, apiKey: keyView(apiKey) }, 201);
});

/** Confirm a key is this user's before any mutation. */
function ownedKey(c: Context, id: string): { id: string; userId: string | null } | null {
  const key = getApiKeyById(id);
  const user = c.get("user") as User;
  if (!key || key.userId !== user.id) return null;
  return key;
}

portal.patch("/keys/:id", async (c) => {
  const id = c.req.param("id");
  if (!ownedKey(c, id)) return c.json({ error: "API key not found" }, 404);

  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const patch: any = {};
  if (typeof data.label === "string") patch.label = data.label.trim();
  if (typeof data.enabled === "boolean") patch.enabled = data.enabled;
  if ("allowedCombos" in data) patch.allowedCombos = sanitizeCombos(data.allowedCombos);
  if ("expiresAt" in data) patch.expiresAt = typeof data.expiresAt === "string" ? data.expiresAt : null;
  if ("spendLimitUsd" in data) patch.spendLimitMicros = spendLimitFromInput(data.spendLimitUsd);

  const updated = updateApiKey(id, patch);
  if (!updated) return c.json({ error: "API key not found" }, 404);
  return c.json(keyView(updated));
});

portal.post("/keys/:id/rotate", (c) => {
  const id = c.req.param("id");
  if (!ownedKey(c, id)) return c.json({ error: "API key not found" }, 404);
  const rotated = rotateApiKey(id);
  if (!rotated) return c.json({ error: "API key not found" }, 404);
  return c.json({ key: rotated.key, apiKey: keyView(rotated.apiKey) });
});

portal.delete("/keys/:id", (c) => {
  const id = c.req.param("id");
  if (!ownedKey(c, id)) return c.json({ error: "API key not found" }, 404);
  deleteApiKey(id);
  return c.json({ success: true });
});

// ── Usage + wallet ───────────────────────────────────────────────────────────

/**
 * Read the request log's filter off the query string.
 *
 * Every field is optional and every one only *narrows*: the user id comes from
 * the session and is applied by the store, so nothing a caller puts here can
 * reach another account's rows. A malformed value is dropped rather than
 * rejected — a stale bookmark should show the unfiltered log, not an error.
 */
function logFilter(c: Context, user: User, overrides: Partial<UsageLogFilter> = {}): UsageLogFilter {
  const q = c.req.query();
  const from = q.from ? new Date(q.from) : null;
  const to = q.to ? new Date(q.to) : null;
  const validFrom = from && !Number.isNaN(from.getTime()) ? from.toISOString() : undefined;
  const validTo = to && !Number.isNaN(to.getTime()) ? to.toISOString() : undefined;
  // With no explicit range, fall back to the window the summary reports, so the
  // table and the figures above it always describe the same period.
  const fallback = usageWindow(Number(q.hours) || 24 * 7);

  return {
    from: validFrom ?? fallback.from,
    to: validTo,
    combo: q.combo?.trim() || undefined,
    keyId: q.keyId?.trim() || undefined,
    status: q.status === "ok" || q.status === "error" ? q.status : undefined,
    ...overrides,
  };
}

/**
 * GET /usage — the figures and the request log for one window.
 *
 * `period` is returned alongside the data so the client renders the window it
 * was actually given rather than reconstructing it from a query string it may
 * have drifted from. The portal's Overview used to report lifetime spend while
 * Usage reported seven days, with neither labelling the period, which read as
 * two different answers to one question.
 */
portal.get("/usage", (c) => {
  const user = c.get("user");
  const hours = Number(c.req.query("hours")) || 24 * 7;
  const period = usageWindow(hours);
  const page = Math.max(0, Number(c.req.query("page")) || 0);
  const limit = Math.min(200, Math.max(1, Number(c.req.query("limit")) || 50));

  const filter = logFilter(c, user, {});
  const { rows, total } = getUserUsageLogsPaged(user.id, { ...filter, limit, offset: page * limit });

  return c.json({
    period,
    // Filtered the same way as the log below it, so a narrowed table is not
    // topped by totals for a wider set.
    summary: getUserUsage(user.id, hours, filter),
    logs: rows,
    total,
    page,
    limit,
    /**
     * The models and keys this user has actually used, for the filter controls.
     * Read off the log rather than the catalogue: a filter should only offer
     * values that can match something.
     *
     * Deliberately computed without the caller's own filter: these populate the
     * controls that *apply* the filters, so narrowing them by the current
     * selection would remove the other options and make a filter impossible to
     * change back.
     */
    facets: {
      combos: getUserUsageBreakdown(user.id, hours).byCombo.map((r: any) => r.name).filter(Boolean),
      keys: getUserUsageBreakdown(user.id, hours).byKey.map((r: any) => ({ id: r.id, label: r.name })),
    },
  });
});

/**
 * GET /usage/breakdown — the same window grouped by model, key, and day.
 *
 * Filtered like the log, so the panels above the table describe the same rows
 * the table shows.
 */
portal.get("/usage/breakdown", (c) => {
  const user = c.get("user");
  const hours = Number(c.req.query("hours")) || 24 * 7;
  return c.json({
    period: usageWindow(hours),
    ...getUserUsageBreakdown(user.id, hours, logFilter(c, user, {})),
  });
});

/** GET /usage/series — one point per day, empty days included, for the charts. */
portal.get("/usage/series", (c) => {
  const user = c.get("user");
  const days = Number(c.req.query("days")) || 14;
  return c.json({ series: getUserSpendSeries(user.id, days) });
});

/**
 * POST /usage/export-token — mint the credential the CSV download navigates with.
 *
 * A navigation cannot carry an `Authorization` header, so the export needs a
 * token in its URL. This hands out one that expires in two minutes and opens
 * only the export route, rather than putting the session token itself in a URL
 * where it would land in history and logs.
 */
portal.post("/usage/export-token", (c) => {
  const user = c.get("user");
  return c.json({ token: issueDownloadToken(user), expiresIn: 120 });
});

/**
 * GET /summary — everything the shell needs, in one request.
 *
 * The rail shows a balance and a spend sparkline on every tab, and Overview
 * shows the same metrics larger. Two round trips per navigation to fetch
 * overlapping data is the kind of thing that is invisible until the moment the
 * page feels slow, so the caller gets one payload either way.
 */
portal.get("/summary", (c) => {
  const user = c.get("user");
  const days = Math.min(90, Math.max(2, Number(c.req.query("days")) || 14));
  const series = getUserSpendSeries(user.id, days);
  const wallet = getUserWalletSummary(user.id);
  const last24 = getUserUsage(user.id, 24);
  const prev24 = getUserUsage(user.id, 48);
  const last7 = getUserUsage(user.id, 24 * 7);
  const prev7 = getUserUsage(user.id, 24 * 14);

  // "Previous period" is the same length immediately before, so a delta compares
  // like with like. Subtracting the overlapping window is how one query yields
  // both halves.
  const prev24Spend = Math.max(0, prev24.spendMicros - last24.spendMicros);
  const prev24Requests = Math.max(0, prev24.requests - last24.requests);
  const prev7Spend = Math.max(0, prev7.spendMicros - last7.spendMicros);

  return c.json({
    balanceMicros: wallet.balanceMicros,
    wallet,
    series,
    last24: {
      ...last24,
      period: usageWindow(24),
      previous: { requests: prev24Requests, spendMicros: prev24Spend },
    },
    last7: { ...last7, period: usageWindow(24 * 7), previous: { spendMicros: prev7Spend } },
  });
});

/**
 * GET /wallet — the balance, the ledger, and what the balance is doing.
 *
 * The burn block is what turns "you have $248" into a decision: at the current
 * rate that is N days, and the previous week's spend is the honest basis for it.
 */
portal.get("/wallet", (c) => {
  const user = c.get("user");
  const s = getUserWalletSummary(user.id);
  return c.json({
    balanceMicros: s.balanceMicros,
    balanceUsd: microsToUsd(s.balanceMicros),
    spend7Usd: microsToUsd(s.spend7Micros),
    spend30Usd: microsToUsd(s.spend30Micros),
    dailyBurnUsd: microsToUsd(s.dailyBurnMicros),
    runwayDays: s.runwayDays,
    toppedUpUsd: microsToUsd(s.toppedUpMicros),
    grantUsd: microsToUsd(s.grantMicros),
    debitedUsd: microsToUsd(s.debitedMicros),
    refundedUsd: microsToUsd(s.refundedMicros),
    lowBalanceAlertUsd: user.lowBalanceThresholdMicros != null ? microsToUsd(user.lowBalanceThresholdMicros) : null,
    transactions: getTransactions(user.id, 50).map((t) => ({
      id: t.id,
      amountUsd: microsToUsd(t.amountMicros),
      type: t.type,
      ref: t.ref,
      balanceAfterUsd: microsToUsd(t.balanceAfterMicros),
      createdAt: t.createdAt,
    })),
  });
});

// ── Top-up requests (contact us for credit) ───────────────────────────────────

/** Ask the operator for credit. Emails the support inbox when SMTP is set up. */
portal.post("/topup-requests", async (c) => {
  const user = c.get("user");
  if (!topupRequestsEnabled()) {
    return c.json({ error: "Manual top-up requests are turned off. Top up online instead." }, 403);
  }
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const amountUsd = Number(data.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    return c.json({ error: "Enter the amount of credit you'd like, in USD." }, 400);
  }
  if (amountUsd > 100000) return c.json({ error: "That amount is too large." }, 400);

  const message = String(data.message ?? "").trim().slice(0, 1000);
  const req = createTopupRequest(user.id, usdToMicros(amountUsd), message);

  // Notify the operator; best-effort, the request is queued either way.
  await sendTopupRequestToAdmin(user.email ?? user.displayName, amountUsd, message);

  return c.json({
    id: req.id,
    amountUsd: microsToUsd(req.amountMicros),
    status: req.status,
    createdAt: req.createdAt,
  }, 201);
});

/** The user's own top-up requests, most recent first. */
portal.get("/topup-requests", (c) => {
  const user = c.get("user");
  return c.json(
    getTopupRequestsByUser(user.id).map((r) => ({
      id: r.id,
      amountUsd: microsToUsd(r.amountMicros),
      message: r.message,
      status: r.status,
      adminNote: r.adminNote,
      createdAt: r.createdAt,
      resolvedAt: r.resolvedAt,
    }))
  );
});

// ── Gift codes ────────────────────────────────────────────────────────────────

/** Plain-language reasons a code will not redeem, so the portal can say why. */
const GIFT_REDEEM_MESSAGES: Record<string, string> = {
  not_found: "That gift code is not valid. Check it and try again.",
  disabled: "That gift code has been switched off.",
  expired: "That gift code has expired.",
  exhausted: "That gift code has already been fully redeemed.",
  already_redeemed: "You have already redeemed this gift code.",
};

/**
 * Redeem a gift code for the signed-in user.
 *
 * A short, deliberate rate limit: an unauthenticated attacker is stopped by the
 * session requirement, but an authenticated one could otherwise walk the code
 * space. Ten attempts a minute is plenty for a real user who mistypes, and far
 * too few to guess a 60-bit code.
 */
const giftRedeemLimiter = new RateLimiter({ max: 10, windowMs: 60 * 1000, enabled: rateLimitEnabled() });

portal.post("/gift-codes/redeem", async (c) => {
  const user = c.get("user");
  const limited = rateLimit(c, giftRedeemLimiter);
  if (limited) return limited;

  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const code = String(data.code ?? "").trim();
  if (!code) return c.json({ error: "Enter a gift code." }, 400);

  const result = redeemGiftCode(code, user.id);
  if (!result.ok) {
    // 404 for a code that does not exist (nothing to confirm), 409 for one that
    // exists but cannot be taken right now — a distinction the portal turns into
    // different copy.
    return c.json(
      { error: GIFT_REDEEM_MESSAGES[result.error] ?? "That gift code could not be redeemed.", code: result.error },
      result.error === "not_found" ? 404 : 409
    );
  }

  return c.json({
    ok: true,
    kind: result.kind,
    creditUsd: microsToUsd(result.creditMicros),
    tokens: result.tokens,
    balanceUsd: microsToUsd(getWallet(user.id).balanceMicros),
  });
});

/** The signed-in user's gift-code redemption history, for the Wallet/Overview. */
portal.get("/gift-codes", (c) => {
  const user = c.get("user");
  return c.json(
    getUserGiftRedemptions(user.id).map((r) => ({
      id: r.id,
      code: r.code,
      kind: r.kind,
      creditUsd: microsToUsd(r.creditMicros),
      tokens: r.tokens,
      redeemedAt: r.redeemedAt,
    }))
  );
});

// ── Referral program ──────────────────────────────────────────────────────────

/**
 * The signed-in user's referral summary: their code, a ready-to-share link, the
 * per-side rewards, and who they've referred. 404-equivalent (disabled shape)
 * when the program is off, so the portal hides the tab.
 */
portal.get("/referral", (c) => {
  const user = c.get("user");
  const referral = resolvedReferral();
  if (!referral.enabled) {
    return c.json({ enabled: false });
  }
  const stats = getReferralStats(user.id);
  return c.json({
    enabled: true,
    code: stats.code,
    link: `${resolvedPublicUrl()}/#ref=${encodeURIComponent(stats.code)}`,
    refereeRewardUsd: referral.refereeRewardUsd,
    referrerRewardUsd: referral.referrerRewardUsd,
    count: stats.count,
    earnedUsd: microsToUsd(stats.earnedMicros),
    invitees: stats.invitees.map((i) => ({
      displayName: i.displayName,
      email: i.email,
      createdAt: i.createdAt,
      rewardUsd: microsToUsd(i.rewardMicros),
      // False when the referral was recorded but paid nothing (a duplicate IP),
      // so the portal can show why an entry earned no credit.
      rewarded: i.rewarded,
    })),
  });
});

export default portal;
