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
import { resolvedPublicUrl, signupGrantUsd, requireEmailVerification, brandName, resolvedReferral } from "../settings.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import {
  isEmailConfigured,
  sendVerification,
  sendPasswordReset,
  sendTopupRequestToAdmin,
} from "../services/mailer.js";
import { issueToken, verifyToken } from "../auth/session.js";
import {
  availableProviders,
  beginLogin,
  completeLogin,
  isProviderAvailable,
} from "../auth/socialOauth.js";
import {
  getUserById,
  getUserByEmail,
  getPasswordHash,
  createUser,
  updateUser,
  findOrCreateOAuthUser,
  getWallet,
  adjustWallet,
  getTransactions,
  getPublishedCatalog,
  getCatalogEntry,
  getUserUsage,
  getUserUsageLogs,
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
} from "../store/userRepos.js";
import {
  createApiKey,
  getApiKeysByUser,
  getApiKeyById,
  updateApiKey,
  rotateApiKey,
  deleteApiKey,
  getComboByName,
  getComboActivity,
} from "../store/repos.js";
import type { ApiKeyPolicy } from "../store/repos.js";
import { routeRequest } from "./v1.js";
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

/**
 * The client's IP for referral de-duplication.
 *
 * Behind the reverse proxy brouter is designed to run behind (see DEPLOY.md),
 * the real client address is in `X-Forwarded-For` (first hop) or `X-Real-IP`;
 * a direct connection has neither, and we return null rather than guess — the
 * referral then simply skips the duplicate check. Only the first XFF entry is
 * trusted; the rest can be spoofed by the client.
 */
function clientIp(c: Context): string | null {
  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const real = c.req.header("x-real-ip");
  return real?.trim() || null;
}

/** Public shape of the signed-in user plus wallet, for the portal to render. */
function meView(user: User) {
  const wallet = getWallet(user.id);
  const last24 = getUserUsage(user.id, 24);
  const allTime = getUserUsage(user.id, 24 * 365 * 20);
  const spend24Usd = microsToUsd(last24.spendMicros);
  const balanceUsd = microsToUsd(wallet.balanceMicros);
  // A crude runway: at the last 24h's burn, how many days of credit remain.
  const runwayDays = spend24Usd > 0 ? Math.floor(balanceUsd / spend24Usd) : null;
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    hasPassword: user.hasPassword,
    createdAt: user.createdAt,
    wallet: { balanceMicros: wallet.balanceMicros, balanceUsd },
    // The low-balance alert the user set (USD), or null when off. Shown and edited
    // on the Settings tab.
    lowBalanceAlertUsd: user.lowBalanceThresholdMicros != null ? microsToUsd(user.lowBalanceThresholdMicros) : null,
    usage: {
      last24: { ...last24, spendUsd: spend24Usd },
      total: { requests: allTime.requests, spendUsd: microsToUsd(allTime.spendMicros) },
      runwayDays,
    },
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
    social: availableProviders(),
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
  }));
  return c.json(entries);
});

portal.post("/register", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const email = String(data.email ?? "").trim().toLowerCase();
  const password = String(data.password ?? "");
  const displayName = String(data.displayName ?? "").trim();

  if (!EMAIL_RE.test(email)) return c.json({ error: "Enter a valid email address." }, 400);
  if (password.length < 8) return c.json({ error: "Password must be at least 8 characters." }, 400);
  if (getUserByEmail(email)) return c.json({ error: "An account with this email already exists." }, 409);

  const passwordHash = await hashPassword(password);

  /**
   * Verification gate: when the admin requires it AND email is configured, the
   * account is created unverified and a code is emailed. The client is told to
   * collect the code rather than being handed a session token, so an unverified
   * account cannot sign in. If email is not configured the requirement cannot be
   * met, so the account is created verified — better than locking everyone out.
   */
  const mustVerify = requireEmailVerification() && isEmailConfigured();
  const user = createUser({ email, passwordHash, displayName, emailVerified: !mustVerify });

  // Attach a referral if a valid code was supplied. Done at account creation
  // (before verification) so the link is recorded even if the user takes a while
  // to confirm; the reward itself is only granted once the account is active —
  // here for the immediate path, or in verify-email for the gated path.
  applyReferral(user.id, data.referralCode);

  if (mustVerify) {
    const code = issueEmailToken(user.id, email, "verify");
    await sendVerification(email, code);
    return c.json({ verificationRequired: true, email }, 201);
  }

  // Optional signup credit, so a new account can try a paid combo without a top-up.
  const grant = signupGrantUsd();
  if (grant > 0) {
    adjustWallet(user.id, usdToMicros(grant), "signup_grant", "signup");
  }
  grantReferralReward(user.id, clientIp(c));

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
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const email = String(data.email ?? "").trim().toLowerCase();
  const user = email ? getUserByEmail(email) : null;

  // Always answer the same way, so this cannot be used to probe which emails
  // have accounts. Only actually send when there is an unverified account.
  if (user && !user.emailVerified && isEmailConfigured()) {
    await sendVerification(email, issueEmailToken(user.id, email, "verify"));
  }
  return c.json({ ok: true });
});

portal.post("/login", async (c) => {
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
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const email = String(data.email ?? "").trim().toLowerCase();
  const user = email ? getUserByEmail(email) : null;

  if (user && getPasswordHash(user.id) && isEmailConfigured()) {
    await sendPasswordReset(email, issueEmailToken(user.id, email, "reset"));
  }
  // Same answer whether or not the account exists — no enumeration oracle.
  return c.json({ ok: true });
});

/** Finish a reset: a valid code plus a new password sets it and signs the user in. */
portal.post("/reset-password", async (c) => {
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
  const begun = beginLogin(provider);
  if (!begun) return c.json({ error: `${provider} sign-in is not configured.` }, 404);
  return c.redirect(begun.url);
});

/**
 * OAuth redirect target. Finishes the login, then bounces to the portal with the
 * session token in the URL fragment (`/app#token=…`), which the SPA reads and
 * stores. A fragment never reaches the server or the logs.
 */
portal.get("/oauth/:provider/callback", async (c) => {
  const provider = c.req.param("provider") as OAuthProviderId;
  if (provider !== "google" && provider !== "github") return c.html(errorPage("Unknown provider"));

  const code = c.req.query("code");
  const state = c.req.query("state");
  const err = c.req.query("error_description") || c.req.query("error");
  if (err) return c.html(errorPage(err));
  if (!code || !state) return c.html(errorPage("Missing code or state"));

  try {
    const profile = await completeLogin(provider, code, state);
    const user = findOrCreateOAuthUser(provider, profile.providerUserId, profile.email, profile.displayName);
    if (user.disabled) return c.html(errorPage("This account is disabled."));
    const token = issueToken(user);
    // Redirect with the token in the fragment; the portal app stores it and cleans the URL.
    return c.redirect(`${resolvedPublicUrl()}/#token=${encodeURIComponent(token)}`);
  } catch (error: any) {
    return c.html(errorPage(error.message || "Sign-in failed"));
  }
});

function errorPage(message: string): string {
  const safe = String(message).replace(/[<>&]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[ch]!));
  return `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in failed</title>
<style>body{font-family:system-ui;background:#0b0d12;color:#e6e9ef;display:grid;place-items:center;height:100vh;margin:0}
.card{max-width:28rem;padding:2rem;text-align:center}a{color:#7aa2ff}</style></head>
<body><div class="card"><h1>Sign-in failed</h1><p>${safe}</p><p><a href="/app">Return to the portal</a></p></div></body></html>`;
}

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
  const patch: { displayName?: string; lowBalanceThresholdMicros?: number | null; lowBalanceNotifiedAt?: string | null } = {};
  if (typeof data.displayName === "string") patch.displayName = data.displayName.trim();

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
      status,
      /**
       * The recent-activity strip, exactly as the admin tab shows it: per-call
       * ticks (ok + latency), rolling success rate, average latency and TPS. The
       * portal renders the same sparkline from these so a user sees live health,
       * not just a one-word label.
       */
      activity: act
        ? { ticks: act.ticks, successRate: act.successRate, avgLatencyMs: act.avgLatencyMs, tps: act.tps }
        : null,
    };
  });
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
    return c.json({ error: `The model '@${comboName}' is not available.` }, 403);
  }

  const resolved = keyId ? playgroundKeyById(user.id, keyId) : playgroundKeyFor(user.id, comboName);
  if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);
  const key = resolved.key;

  const response = await routeRequest(
    { model: `@${comboName}`, messages: [{ role: "user", content: prompt }], stream: false },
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

function keyView(key: { id: string; label: string; keyPreview: string; enabled: boolean; allowedCombos: string[]; requestCount: number; lastUsedAt: string | null; createdAt: string }) {
  return {
    id: key.id,
    label: key.label,
    keyPreview: key.keyPreview,
    enabled: key.enabled,
    allowedCombos: key.allowedCombos,
    requestCount: key.requestCount,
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
      tokens: (r.promptTokens ?? 0) + (r.completionTokens ?? 0),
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
      spendUsd: microsToUsd(detail.totals.spendMicros),
    },
    logs: detail.logs,
  });
});

portal.post("/keys", async (c) => {
  const user = c.get("user");
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const policy: ApiKeyPolicy = {
    userId: user.id,
    // A user's key is always scoped to combos — it can never call a bare model or
    // a combo the operator has not published to the catalogue.
    allowedCombos: sanitizeCombos(data.allowedCombos),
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

portal.get("/usage", (c) => {
  const user = c.get("user");
  const hours = Number(c.req.query("hours")) || 24 * 7;
  return c.json({
    summary: getUserUsage(user.id, hours),
    logs: getUserUsageLogs(user.id, 100),
  });
});

portal.get("/wallet", (c) => {
  const user = c.get("user");
  const wallet = getWallet(user.id);
  return c.json({
    balanceMicros: wallet.balanceMicros,
    balanceUsd: microsToUsd(wallet.balanceMicros),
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
