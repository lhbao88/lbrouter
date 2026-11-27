/**
 * Runtime settings: the handful of knobs that are worth changing without a
 * restart, declared once so the API can validate them and the dashboard can
 * render them.
 *
 * Everything here is read through {@link getSettings}, which caches. The store
 * itself is a key/value table with no schema, so an unvalidated write happily
 * accepts a typo'd key and the setting the user believed they changed simply
 * goes on not existing.
 */

import { getSetting, setSetting } from "./store/repos.js";
import { publicBaseUrl } from "./config.js";

export interface SettingOption {
  value: string;
  label: string;
}

export interface SettingDef {
  key: string;
  label: string;
  help: string;
  type: "number" | "boolean" | "select" | "string";
  default: number | boolean | string;
  min?: number;
  max?: number;
  unit?: string;
  placeholder?: string;
  /**
   * A secret whose stored value must never be sent back to the browser.
   * {@link getEffectiveSettings} replaces a set one with {@link SECRET_MASK}; a
   * PATCH carrying that mask is treated as "unchanged" so the real value stays.
   */
  secret?: boolean;
  /** Groups fields under a heading in the settings form. */
  group?: string;
  /** For `select`: the allowed values, in the order the dashboard lists them. */
  options?: SettingOption[];
}

/** Shown in place of a stored secret, so the dashboard never receives the real one. */
export const SECRET_MASK = "••••••••";

export const SETTING_DEFS: SettingDef[] = [
  {
    key: "publicUrl",
    label: "Public URL",
    help: "The address clients reach this server on, e.g. https://api.example.com. Shown in the connection examples and used to build OAuth redirect URIs. Leave blank to derive it from the server's own host and port.",
    type: "string",
    default: "",
    placeholder: "https://api.example.com",
    group: "General",
  },
  {
    key: "requestTimeoutMs",
    label: "Request timeout",
    help: "How long a non-streaming upstream request may take before it is abandoned.",
    type: "number",
    default: 300_000,
    min: 5_000,
    max: 900_000,
    unit: "ms",
    group: "General",
  },
  {
    key: "streamTimeoutMs",
    label: "Stream start timeout",
    help: "How long to wait for a streaming reply to start: headers, then the first event. An upstream that answers 200 and then sends nothing for this long is abandoned and the next account or combo member is tried. Long generations are unaffected — only the initial wait is capped.",
    type: "number",
    default: 120_000,
    min: 5_000,
    max: 900_000,
    unit: "ms",
    group: "General",
  },
  {
    key: "proxyConnectTimeoutMs",
    label: "Proxy connect timeout",
    help: "How long a request may spend opening a connection through an assigned proxy: dialling the proxy, then the tunnel and TLS handshake to the upstream host. undici's own default is 10 s and it fails the request the moment it lapses, with no retry and no fallback — so a slow residential proxy reports 'Connect Timeout Error' on real traffic while the proxy list still shows it Working.",
    type: "number",
    default: 10_000,
    min: 2_000,
    max: 60_000,
    unit: "ms",
    group: "General",
  },
  {
    key: "balanceMode",
    label: "Load balancing",
    help: "How the router picks among several accounts of the same provider. Priority follows the per-account priority number strictly (lowest first); Weighted shares traffic by weight; Round-robin rotates evenly; Least latency prefers the fastest-responding account. Every mode falls through to the next account when one fails.",
    type: "select",
    default: "weighted",
    group: "General",
    options: [
      { value: "weighted", label: "Weighted — share by capacity" },
      { value: "priority", label: "Priority — strict account order" },
      { value: "round-robin", label: "Round-robin — rotate evenly" },
      { value: "least-latency", label: "Least latency — prefer the fastest" },
    ],
  },
  {
    key: "maxFailurePenalty",
    label: "Failure damping",
    help: "Load balancing halves a connection's share once per consecutive failure, up to this many times. 0 disables damping; 3 means a failing connection drops to 1/8 of its weight.",
    type: "number",
    default: 3,
    min: 0,
    max: 6,
    unit: "halvings",
    group: "General",
  },
  {
    key: "autoCooldownThreshold",
    label: "Auto-cooldown failures",
    help: "How many consecutive upstream failures (5xx, timeouts, rate limits — not client errors) a connection may rack up before it is parked out of rotation for the duration below. 0 disables auto-cooldown; 3 means the fourth failure in a row parks the account.",
    type: "number",
    default: 3,
    min: 0,
    max: 20,
    unit: "failures",
    group: "General",
  },
  {
    key: "autoCooldownMs",
    label: "Auto-cooldown duration",
    help: "How long a connection parked by the auto-cooldown threshold stays out of rotation. A flaky account returns by itself when this lapses, so no manual intervention is needed. Ignored when the failure threshold is 0.",
    type: "number",
    default: 300_000,
    min: 1_000,
    max: 3_600_000,
    unit: "ms",
    group: "General",
  },
  {
    key: "contextAwareRouting",
    label: "Context-aware routing",
    help: "When a combo member's context window is known and the request is longer than it, move that member to the back of the chain so a larger model answers first instead of burning a failed round-trip. A member whose window is unknown is never moved.",
    type: "boolean",
    default: true,
    group: "General",
  },
  {
    key: "usageRetentionDays",
    label: "Usage log retention",
    help: "Older request logs are deleted automatically. 0 keeps everything, which grows the database without bound.",
    type: "number",
    default: 30,
    min: 0,
    max: 365,
    unit: "days",
    group: "General",
  },
  {
    key: "promptCacheFirstTurn",
    label: "Cache static prefix on first turn",
    help: "Cache stable tools and system prompts from the first turn when automatic prompt caching is enabled. Useful for repeated agent sessions; cache writes may cost extra on one-shot traffic.",
    type: "boolean",
    default: false,
    group: "General",
  },
  {
    key: "cacheAffinityTtlSeconds",
    label: "Cache affinity lifetime",
    help: "Keep conversations on their previous account for this many seconds after a successful turn. Match this to the upstream cache lifetime. This does not change the upstream cache TTL.",
    type: "number",
    default: 300,
    min: 1,
    max: 86400,
    unit: "seconds",
    group: "General",
  },
  {
    key: "passExhaustedTtlSeconds",
    label: "Exhausted-pass demotion lifetime",
    help: "When a combo member answers 402 (a used-up pass, insufficient balance), it is put behind the other members for this many seconds instead of being retried first on every request. Set to the interval your provider refills the pass — 0 keeps the plain per-request behaviour.",
    type: "number",
    default: 1800,
    min: 0,
    max: 604800,
    unit: "seconds",
    group: "General",
  },
  {
    key: "cacheAffinityMaxEntries",
    label: "Cache affinity capacity",
    help: "Maximum remembered conversation/model pairs. Oldest successful turns are evicted when full.",
    type: "number",
    default: 4096,
    min: 1,
    max: 100000,
    group: "General",
  },
  {
    key: "promptCacheTtl",
    label: "Automatic cache lifetime",
    help: "How long the automatically placed breakpoints on tools and system prompts live. \"short\" is Anthropic's five-minute cache, written at 1.25x the input price. \"long\" keeps them for an hour, written at 2x — worth it only for sessions whose turns are spread out. A conversation's growing tail always uses the short cache. Ignored when the client places its own breakpoints.",
    type: "select",
    options: [
      { value: "short", label: "Short — five minutes (1.25x write)" },
      { value: "long", label: "Long — one hour (2x write)" },
    ],
    default: "short",
    group: "General",
  },
  {
    key: "promptCacheAuto",
    label: "Automatic prompt caching",
    help: "Add cache breakpoints on stable tools/system and a growing conversation for Anthropic upstreams. Long tool turns can use a fourth breakpoint on prior history. Existing client breakpoints are preserved. Cache hits depend on upstream token thresholds, TTL and exact prefix matching.",
    type: "boolean",
    default: true,
    group: "General",
  },

  // ── User portal: signups & social login ─────────────────────────────────────
  {
    key: "signupEnabled",
    label: "Allow new sign-ups",
    help: "When off, new visitors cannot create an account: the register form is blocked and the sign-up link is replaced with a notice. Existing accounts can still sign in, including with Google/GitHub.",
    type: "boolean",
    default: true,
    group: "User portal",
  },
  {
    key: "signupDisabledMessage",
    label: "Sign-up closed notice",
    help: "The message shown to a visitor who tries to register while sign-ups are off. Leave blank for the default wording.",
    type: "string",
    default: "",
    placeholder: "Registration is temporarily disabled. Please check back later.",
    group: "User portal",
  },
  {
    key: "signupGrantUsd",
    label: "Signup credit",
    help: "Credit (USD) given to a brand-new account, so it can try a paid model before a top-up. 0 means no signup bonus.",
    type: "number",
    default: 0,
    min: 0,
    max: 1000,
    unit: "USD",
    group: "User portal",
  },
  {
    key: "defaultUserRpmLimit",
    label: "Default requests per minute",
    help: "Per-minute request cap applied automatically to API keys users create themselves, so one user cannot flood the shared upstream accounts. 0 means no default limit. Admins can still set a different cap on any individual key, and a published combo with no RPM limit of its own falls back to this value.",
    type: "number",
    default: 60,
    min: 0,
    max: 100000,
    unit: "req/min",
    group: "User portal",
  },
  {
    key: "maxKeysPerUser",
    label: "Maximum API keys per user",
    help: "How many keys one account (or its admin-created siblings) may hold. Each key has its own per-minute budget, so an unbounded key count multiplies a user's effective rate and lets a script pile up keys to abuse later. 0 means unlimited. Admins can still create any number of operator keys.",
    type: "number",
    default: 5,
    min: 0,
    max: 100,
    unit: "keys",
    group: "User portal",
  },
  {
    key: "maxSignupsPerIpPerDay",
    label: "Sign-ups per IP per day",
    help: "How many new accounts one IP address may create in 24 hours, counted in the database so a restart does not reset it. Protects against a single machine registering many accounts. 0 means unlimited. Reads X-Forwarded-For only when TRUST_PROXY is on.",
    type: "number",
    default: 10,
    min: 0,
    max: 1000,
    unit: "sign-ups/day",
    group: "User portal",
  },
  {
    key: "blockedEmailDomains",
    label: "Blocked email domains",
    help: "Disposable/throwaway email domains refused at sign-up, on top of the built-in list (guerrillamail, mailinator, yopmail, tempmail, …). Comma-separated, e.g. \"example.com, junk.org\". An exact domain match; a ban never blocks an address that is already registered.",
    type: "string",
    default: "",
    placeholder: "guerrillamailblock.com, mailinator.com",
    group: "User portal",
  },
  {
    key: "allowedEmailDomains",
    label: "Allowed email domains (allow-list)",
    help: "When set, sign-up accepts ONLY these email domains and refuses every other with an on-screen notice — e.g. \"gmail.com\" or \"gmail.com, outlook.com, proton.me\". Subdomains of a listed domain are allowed too. Leave blank to accept any domain (subject to the block list above). Applies to new sign-ups only; existing accounts are untouched. Social (Google/GitHub) sign-in is not affected.",
    type: "string",
    default: "",
    placeholder: "gmail.com",
    group: "User portal",
  },
  {
    key: "freeTokenLimit",
    label: "Free-model token budget per user",
    help: "Tokens (input + output + cache) each account may spend on free combos within the period below. Once reached, free models stop for that user until the period resets; paid models still work if they have credit. 0 means unlimited.",
    type: "number",
    default: 0,
    min: 0,
    max: 1000000000,
    unit: "tokens",
    group: "User portal",
  },
  {
    key: "freeTokenPeriod",
    label: "Free-model budget resets",
    help: "How often each account's free-model token budget refreshes. Daily and monthly reset on the calendar; lifetime is a one-off allowance that never resets. Ignored when the budget above is 0.",
    type: "select",
    default: "lifetime",
    options: [
      { value: "daily", label: "Daily — resets each day" },
      { value: "monthly", label: "Monthly — resets each month" },
      { value: "lifetime", label: "Lifetime — never resets" },
    ],
    group: "User portal",
  },
  {
    key: "earnedTokenExpiryDays",
    label: "Earned tokens expire after",
    help: "How many days a token earned from a survey or gift code keeps raising the free-model allowance. Unused tokens lapse after this; 0 means they never expire. Tokens already spent are unaffected.",
    type: "number",
    default: 30,
    min: 0,
    max: 3650,
    unit: "days",
    group: "Rewards",
  },
  {
    key: "referralEnabled",
    label: "Referral program",
    help: "Give each user a referral link. When someone signs up with it, both can be rewarded with credit (amounts below). Turning this off hides referral UI and stops new rewards; existing balances are untouched.",
    type: "boolean",
    default: false,
    group: "User portal",
  },
  {
    key: "referralRefereeRewardUsd",
    label: "Referral reward — new user",
    help: "Credit (USD) given to a new account that signs up with a referral code. 0 means the invitee gets nothing.",
    type: "number",
    default: 0,
    min: 0,
    max: 1000,
    unit: "USD",
    group: "User portal",
  },
  {
    key: "referralReferrerRewardUsd",
    label: "Referral reward — referrer",
    help: "Credit (USD) given to the referrer when someone signs up with their code. Granted once per referred account.",
    type: "number",
    default: 0,
    min: 0,
    max: 1000,
    unit: "USD",
    group: "User portal",
  },
  {
    key: "topupRequestsEnabled",
    label: "Manual top-up requests",
    help: "Let users ask you for credit by hand (the 'Ask the operator for credit' link). Turn it off to offer only online payment — the request form and its API are then hidden and refused.",
    type: "boolean",
    default: true,
    group: "User portal",
  },
  {
    key: "googleAuthEnabled",
    label: "Google sign-in",
    help: "Show the 'Continue with Google' button on the portal. Requires the Google client ID and secret below to be set.",
    type: "boolean",
    default: false,
    group: "User portal",
  },
  {
    key: "googleClientId",
    label: "Google client ID",
    help: "OAuth client ID from Google Cloud Console. Authorized redirect URI: <Public URL>/api/portal/oauth/google/callback",
    type: "string",
    default: "",
    placeholder: "1234-abc.apps.googleusercontent.com",
    group: "User portal",
  },
  {
    key: "googleClientSecret",
    label: "Google client secret",
    help: "The paired client secret. Stored encrypted-at-rest is not applied, but it is never sent back to this form once set.",
    type: "string",
    default: "",
    secret: true,
    placeholder: "GOCSPX-…",
    group: "User portal",
  },
  {
    key: "githubAuthEnabled",
    label: "GitHub sign-in",
    help: "Show the 'Continue with GitHub' button on the portal. Requires the GitHub client ID and secret below to be set.",
    type: "boolean",
    default: false,
    group: "User portal",
  },
  {
    key: "githubClientId",
    label: "GitHub client ID",
    help: "OAuth app client ID from GitHub. Authorization callback URL: <Public URL>/api/portal/oauth/github/callback",
    type: "string",
    default: "",
    placeholder: "Iv1.…",
    group: "User portal",
  },
  {
    key: "githubClientSecret",
    label: "GitHub client secret",
    help: "The paired client secret. Never sent back to this form once set.",
    type: "string",
    default: "",
    secret: true,
    placeholder: "…",
    group: "User portal",
  },
  {
    key: "requireEmailVerification",
    label: "Require email verification",
    help: "New email/password accounts must confirm a code sent to their inbox before they can sign in. Needs SMTP configured below. Social logins are always trusted (the provider verified the address).",
    type: "boolean",
    default: true,
    group: "User portal",
  },
  {
    key: "turnstileSiteKey",
    label: "Turnstile site key",
    help: "Cloudflare Turnstile (a CAPTCHA-style bot check) on the sign-up form. Paste the site key and the secret key below to turn it on; leave both blank to disable. Create a widget at dash.cloudflare.com → Turnstile.",
    type: "string",
    default: "",
    placeholder: "0x4AAAAAAA…",
    group: "User portal",
  },
  {
    key: "turnstileSecretKey",
    label: "Turnstile secret key",
    help: "The paired secret key. Never sent to the browser. Turnstile is only active when both keys are set.",
    type: "string",
    default: "",
    secret: true,
    placeholder: "0x4AAAAAAA…",
    group: "User portal",
  },

  // ── Payments ──────────────────────────────────────────────────────────────
  // Each provider is switched on by its credentials alone, and every change
  // applies on the next request. Secrets are write-only (the form gets the mask
  // back). The admin Payments tab shows each provider's webhook URL and status.
  {
    key: "paymentCreditPacks",
    label: "Credit packs",
    help: "The amounts users can buy, in USD, comma-separated ($1–$10,000, up to eight). Each becomes a button in the portal's Add funds dialog; the wallet receives the full amount.",
    type: "string",
    default: "10,25,50,100,250",
    placeholder: "10,25,50,100,250",
    group: "Payments",
  },
  {
    key: "paymentDepositBonus",
    label: "Deposit bonus",
    help: "Credit added free on top of every top-up, as \"pay:bonus\" (e.g. \"1:4\" gives $1 for every $1 paid). A paid checkout, an approved top-up request and an admin credit grant all qualify. Empty turns bonuses off.",
    type: "string",
    default: "",
    placeholder: "1:4",
    group: "Payments",
  },
  {
    key: "waffoMerchantId",
    label: "Waffo merchant ID",
    help: "From pancake.waffo.ai. With the private key and product ID below, this turns on Waffo checkout (cards, Apple Pay, Google Pay), with Waffo as merchant of record.",
    type: "string",
    default: "",
    placeholder: "MER_…",
    group: "Payments",
  },
  {
    key: "waffoPrivateKey",
    label: "Waffo private key",
    help: "The RSA private key (PEM) registered with Waffo; every request is signed with it. Paste it whole — line breaks may be lost and are restored.",
    type: "string",
    default: "",
    placeholder: "-----BEGIN PRIVATE KEY-----",
    secret: true,
    group: "Payments",
  },
  {
    key: "waffoProductId",
    label: "Waffo product ID",
    help: "One one-time product created in the Waffo dashboard (e.g. \"API credit\"). Each checkout sells it at the chosen pack's price, so its own price does not matter.",
    type: "string",
    default: "",
    placeholder: "PROD_…",
    group: "Payments",
  },
  {
    key: "waffoEnvironment",
    label: "Waffo environment",
    help: "The environment the key above belongs to. Test charges nothing; a test payment is never credited to a live order.",
    type: "select",
    default: "live",
    options: [
      { value: "live", label: "Live" },
      { value: "test", label: "Test" },
    ],
    group: "Payments",
  },
  {
    key: "paypalClientId",
    label: "PayPal client ID",
    help: "developer.paypal.com → Apps & Credentials → your REST app's client ID. With the secret below, this turns on PayPal checkout.",
    type: "string",
    default: "",
    placeholder: "A…",
    group: "Payments",
  },
  {
    key: "paypalClientSecret",
    label: "PayPal client secret",
    help: "The REST app's secret.",
    type: "string",
    default: "",
    secret: true,
    group: "Payments",
  },
  {
    key: "paypalMode",
    label: "PayPal mode",
    help: "Sandbox takes the credentials of a sandbox app and moves no real money.",
    type: "select",
    default: "live",
    options: [
      { value: "live", label: "Live" },
      { value: "sandbox", label: "Sandbox" },
    ],
    group: "Payments",
  },
  {
    key: "paypalWebhookId",
    label: "PayPal webhook ID",
    help: "The ID PayPal shows for the webhook you add to the app (URL on the admin Payments tab). Needed to verify PayPal's notifications: without it, refunds are not taken back and a buyer who never returns from PayPal is not charged.",
    type: "string",
    default: "",
    placeholder: "WH-…",
    group: "Payments",
  },
  {
    key: "stripeSecretKey",
    label: "Stripe secret key",
    help: "dashboard.stripe.com → Developers → API keys. sk_test_… moves no real money; sk_live_… does. Turns on Stripe checkout.",
    type: "string",
    default: "",
    placeholder: "sk_live_…",
    secret: true,
    group: "Payments",
  },
  {
    key: "stripeWebhookSecret",
    label: "Stripe webhook secret",
    help: "The signing secret (whsec_…) of the webhook endpoint you add in Stripe (URL on the admin Payments tab). Without it no Stripe payment is credited.",
    type: "string",
    default: "",
    placeholder: "whsec_…",
    secret: true,
    group: "Payments",
  },
  // ── Rewards (earn free tokens by completing surveys) ────────────────────────
  // Survey/offer networks host the tasks; each calls back to this server, signed,
  // when a user completes one, and this server credits the user. A network is on
  // as soon as its credentials below are filled in — several may run at once, and
  // the portal lists every live one so a user has more than one place to look for
  // a task. An install that configures nothing behaves exactly as before.
  {
    key: "rewardKind",
    label: "Reward type",
    help: "What a completed task grants. Tokens extend the free-model allowance (like a gift code); credit adds wallet balance spendable on any paid model.",
    type: "select",
    default: "tokens",
    options: [
      { value: "tokens", label: "Free-model tokens" },
      { value: "credit", label: "Wallet credit" },
    ],
    group: "Rewards",
  },
  {
    key: "rewardExchangeRate",
    label: "Exchange rate (units per $1)",
    help: "How many of your units one US dollar earned from a task turns into. The survey network sends US dollars; this server multiplies by this rate. TheoremReach requires at least 10.",
    type: "number",
    default: 1000000,
    min: 10,
    max: 1000000000,
    group: "Rewards",
  },
  {
    key: "rewardCurrencyName",
    label: "Currency name (singular)",
    help: "The unit shown to the user in the survey wall, e.g. 'token'. Must match the singular/plural set on your network app.",
    type: "string",
    default: "token",
    placeholder: "token",
    group: "Rewards",
  },
  {
    key: "rewardDailyTokenCap",
    label: "Daily reward cap",
    help: "Most units (tokens, or USD-cents when the type is credit) one account may earn from tasks in a day. 0 means no cap. A cap keeps the free-token cost of a task from outrunning what the task pays back.",
    type: "number",
    default: 0,
    min: 0,
    max: 1000000000,
    group: "Rewards",
  },
  {
    key: "theoremReachApiKey",
    label: "TheoremReach API key",
    help: "From theoremreach.com/developer/apps. Goes in the offerwall entry link so TheoremReach knows the app.",
    type: "string",
    default: "",
    secret: true,
    group: "Rewards",
  },
  {
    key: "theoremReachSecret",
    label: "TheoremReach secret key",
    help: "The app's secret, shown in the TheoremReach dashboard. Signs the entry link and verifies every reward callback — without it a callback cannot be trusted and no credit is given.",
    type: "string",
    default: "",
    secret: true,
    group: "Rewards",
  },
  {
    key: "theoremReachPartnerId",
    label: "TheoremReach partner ID",
    help: "Your publisher/partner ID from the TheoremReach dashboard. Required on the entry link.",
    type: "string",
    default: "",
    group: "Rewards",
  },
  {
    key: "cpxAppId",
    label: "CPX Research App ID",
    help: "The numeric App ID from your CPX Research publisher dashboard (e.g. 37962). Goes in the offerwall URL so CPX knows the app.",
    type: "string",
    default: "",
    placeholder: "37962",
    group: "Rewards",
  },
  {
    key: "cpxSecureHash",
    label: "CPX Research App Secure Hash",
    help: "The 'App Secure Hash' from your CPX dashboard. Builds the signed offerwall link and verifies every reward callback — without it a callback cannot be trusted and no credit is given.",
    type: "string",
    default: "",
    secret: true,
    group: "Rewards",
  },
  {
    key: "cpxLocalUnit",
    label: "CPX reward unit",
    help: "What CPX puts in the callback's amount_local, which follows your CPX Reward Settings. 'CPX currency' (the usual choice): you set Currency Name = token and Currency Factor = your units per USD on CPX, so amount_local already IS tokens and is credited as-is. 'USD': you set CPX's currency to USD with factor 1, so amount_local is dollars and this server multiplies it by the exchange rate above. Getting this wrong is off by the factor — a million times too many or too few.",
    type: "select",
    default: "cpx",
    options: [
      { value: "cpx", label: "CPX currency (token/points from CPX)" },
      { value: "usd", label: "US dollars (multiply by the rate above)" },
    ],
    group: "Rewards",
  },
  {
    key: "ayetAdslotId",
    label: "ayeT AdSlot ID",
    help: "From ayeT's Placements / Apps page, after creating a Website placement with an Offerwall adslot. Goes in the offerwall link so ayeT knows which placement is calling.",
    type: "string",
    default: "",
    placeholder: "12345",
    group: "Rewards",
  },
  {
    key: "ayetApiKey",
    label: "ayeT API key",
    help: "From ayeT's Account Settings. Signs every callback (HMAC-SHA256 in the X-Ayetstudios-Security-Hash header) — without it a callback cannot be trusted and no credit is given.",
    type: "string",
    default: "",
    secret: true,
    group: "Rewards",
  },

  // ── Email (SMTP) ────────────────────────────────────────────────────────────
  {
    key: "smtpHost",
    label: "SMTP host",
    help: "Mail server hostname, e.g. smtp.gmail.com or smtp.sendgrid.net. Leave blank to disable all email (verification, password reset, notifications).",
    type: "string",
    default: "",
    placeholder: "smtp.example.com",
    group: "Email (SMTP)",
  },
  {
    key: "smtpPort",
    label: "SMTP port",
    help: "465 for implicit TLS, 587 for STARTTLS, 25 for plaintext relays.",
    type: "number",
    default: 587,
    min: 1,
    max: 65535,
    group: "Email (SMTP)",
  },
  {
    key: "smtpSecure",
    label: "Implicit TLS",
    help: "On for port 465 (TLS from the first byte). Off for 587/25, which upgrades with STARTTLS.",
    type: "boolean",
    default: false,
    group: "Email (SMTP)",
  },
  {
    key: "smtpUser",
    label: "SMTP username",
    help: "The login for the mail server. For Gmail this is the full address; for an API relay it is often the literal word 'apikey'.",
    type: "string",
    default: "",
    placeholder: "you@example.com",
    group: "Email (SMTP)",
  },
  {
    key: "smtpPass",
    label: "SMTP password",
    help: "The mail server password or app password / API key. Never sent back to this form once set.",
    type: "string",
    default: "",
    secret: true,
    placeholder: "app password",
    group: "Email (SMTP)",
  },
  {
    key: "smtpFrom",
    label: "From address",
    help:
      "The sending address, e.g. no-reply@example.com. The brand name is used as " +
      "the display name unless you set one: Support <no-reply@example.com>. " +
      "Defaults to the SMTP username.",
    type: "string",
    default: "",
    placeholder: "no-reply@example.com",
    group: "Email (SMTP)",
  },
  {
    key: "brandName",
    label: "Brand name",
    help: "The product name shown in emails and on the portal.",
    type: "string",
    default: "lbrouter",
    placeholder: "lbrouter",
    group: "Email (SMTP)",
  },
  {
    key: "supportEmail",
    label: "Support email",
    help: "Where top-up requests and other user notifications are sent. Defaults to the From address.",
    type: "string",
    default: "",
    placeholder: "support@example.com",
    group: "Email (SMTP)",
  },
  {
    key: "emailDailyLimit",
    label: "Daily sending limit",
    help:
      "Most messages the relay will accept in one day, across all broadcasts. " +
      "Set it to your provider's allowance (Brevo free is 300, SendGrid 100, " +
      "Resend 100). A broadcast larger than the remainder is queued and " +
      "continues automatically the next day; 0 means unlimited, which is right " +
      "for a self-hosted relay with no cap.",
    type: "number",
    default: 0,
    min: 0,
    max: 1000000,
    group: "Email (SMTP)",
  },
  {
    key: "emailSendIntervalMs",
    label: "Pause between messages",
    help:
      "Milliseconds to wait between two messages in a broadcast. 0 sends back " +
      "to back. A relay that rate-limits (Brevo: ~10 per second) wants 100–200; " +
      "a slow free relay wants more.",
    type: "number",
    default: 100,
    min: 0,
    max: 10000,
    group: "Email (SMTP)",
  },

];

const DEFS_BY_KEY = new Map(SETTING_DEFS.map((def) => [def.key, def]));

import type { BalanceMode } from "./strategies/connectionPool.js";

export interface Settings {
  publicUrl: string;
  requestTimeoutMs: number;
  streamTimeoutMs: number;
  proxyConnectTimeoutMs: number;
  balanceMode: BalanceMode;
  maxFailurePenalty: number;
  autoCooldownThreshold: number;
  autoCooldownMs: number;
  contextAwareRouting: boolean;
  usageRetentionDays: number;
  promptCacheAuto: boolean;
  promptCacheTtl: "short" | "long";
  promptCacheFirstTurn: boolean;
  cacheAffinityTtlSeconds: number;
  cacheAffinityMaxEntries: number;
  passExhaustedTtlSeconds: number;
  signupEnabled: boolean;
  signupDisabledMessage: string;
  signupGrantUsd: number;
  defaultUserRpmLimit: number;
  maxKeysPerUser: number;
  maxSignupsPerIpPerDay: number;
  blockedEmailDomains: string;
  allowedEmailDomains: string;
  freeTokenLimit: number;
  freeTokenPeriod: string;
  earnedTokenExpiryDays: number;
  referralEnabled: boolean;
  referralRefereeRewardUsd: number;
  referralReferrerRewardUsd: number;
  topupRequestsEnabled: boolean;
  googleAuthEnabled: boolean;
  googleClientId: string;
  googleClientSecret: string;
  githubAuthEnabled: boolean;
  githubClientId: string;
  githubClientSecret: string;
  requireEmailVerification: boolean;
  turnstileSiteKey: string;
  turnstileSecretKey: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPass: string;
  smtpFrom: string;
  brandName: string;
  supportEmail: string;
  /** Most broadcast messages the relay may accept per local day; 0 = no cap. */
  emailDailyLimit: number;
  /** Millisecond pause between two messages in a broadcast. */
  emailSendIntervalMs: number;
  /**
   * Payment provider credentials. These live here rather than in the
   * environment because they are the one setting an operator must be able to
   * add *and test* without taking the server down: a wrong key simply leaves
   * that provider switched off until it is fixed.
   */
  waffoMerchantId: string;
  waffoPrivateKey: string;
  waffoEnvironment: string;
  waffoProductId: string;
  paypalClientId: string;
  paypalClientSecret: string;
  paypalWebhookId: string;
  paypalMode: string;
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  paymentCreditPacks: string;
  paymentDepositBonus: string;
  rewardKind: string;
  rewardExchangeRate: number;
  rewardCurrencyName: string;
  rewardDailyTokenCap: number;
  theoremReachApiKey: string;
  theoremReachSecret: string;
  theoremReachPartnerId: string;
  cpxAppId: string;
  cpxSecureHash: string;
  cpxLocalUnit: string;
  ayetAdslotId: string;
  ayetApiKey: string;
}

/**
 * Coerce and range-check one value, or say why it cannot be stored.
 *
 * Numbers arrive as strings from HTML form fields, so a numeric string is
 * accepted; an empty or non-numeric one is not, because Number("") is 0 and
 * would silently set a timeout to zero.
 */
export function validateSetting(
  key: string,
  raw: unknown
): { value: number | boolean | string } | { error: string } {
  const def = DEFS_BY_KEY.get(key);
  if (!def) {
    return {
      error: `Unknown setting "${key}". Known settings: ${SETTING_DEFS.map((d) => d.key).join(", ")}`,
    };
  }

  if (def.type === "boolean") {
    if (typeof raw === "boolean") return { value: raw };
    if (raw === "true") return { value: true };
    if (raw === "false") return { value: false };
    return { error: `${def.label} must be true or false` };
  }

  if (def.type === "select") {
    const allowed = def.options ?? [];
    const match = allowed.find((o) => o.value === raw);
    if (!match) {
      return {
        error: `${def.label} must be one of: ${allowed.map((o) => o.value).join(", ")}`,
      };
    }
    return { value: match.value };
  }

  if (def.type === "string") {
    if (typeof raw !== "string") return { error: `${def.label} must be text` };
    const trimmed = raw.trim();

    // A secret left at the mask means "keep the stored value" — the form was
    // shown the mask, not the real secret, so echoing it back must not overwrite.
    if (def.secret && trimmed === SECRET_MASK) return { value: SECRET_MASK };

    // A malformed public URL would silently break every example and OAuth
    // redirect. Empty is allowed — it means "derive from host/port".
    if (def.key === "publicUrl" && trimmed) {
      try {
        const url = new URL(trimmed);
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          return { error: "Public URL must start with http:// or https://" };
        }
      } catch {
        return { error: "Public URL is not a valid URL, e.g. https://api.example.com" };
      }
      return { value: trimmed.replace(/\/+$/, "") };
    }
    // Secrets and client IDs are stored verbatim — a trailing character could be
    // meaningful, so only the URL is slash-trimmed.
    return { value: trimmed };
  }

  const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return { error: `${def.label} must be a number` };

  const min = def.min ?? Number.NEGATIVE_INFINITY;
  const max = def.max ?? Number.POSITIVE_INFINITY;
  if (num < min || num > max) {
    return { error: `${def.label} must be between ${min} and ${max}${def.unit ? ` ${def.unit}` : ""}` };
  }

  return { value: Math.round(num) };
}

/** Schema for the dashboard, so the settings form is not hand-maintained twice. */
export function describeSettings(): SettingDef[] {
  return SETTING_DEFS.map((def) => ({ ...def }));
}

/**
 * Cached because {@link getSettings} is on the hot path — the balancer reads
 * `maxFailurePenalty` once per candidate per request, and a SQLite round trip
 * per candidate is pure waste. The TTL is a backstop for writes that bypass
 * {@link updateSetting}; ordinary writes invalidate immediately.
 */
let cache: { value: Settings; at: number } | null = null;
const CACHE_TTL_MS = 5_000;

export function getSettings(): Settings {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;

  const value: Settings = {
    publicUrl: readString("publicUrl"),
    requestTimeoutMs: readNumber("requestTimeoutMs"),
    streamTimeoutMs: readNumber("streamTimeoutMs"),
    proxyConnectTimeoutMs: readNumber("proxyConnectTimeoutMs"),
    balanceMode: readSelect("balanceMode") as BalanceMode,
    maxFailurePenalty: readNumber("maxFailurePenalty"),
    autoCooldownThreshold: readNumber("autoCooldownThreshold"),
    autoCooldownMs: readNumber("autoCooldownMs"),
    contextAwareRouting: readBoolean("contextAwareRouting"),
    usageRetentionDays: readNumber("usageRetentionDays"),
    promptCacheAuto: readBoolean("promptCacheAuto"),
    promptCacheTtl: readSelect("promptCacheTtl") === "long" ? "long" : "short",
    promptCacheFirstTurn: readBoolean("promptCacheFirstTurn"),
    cacheAffinityTtlSeconds: readNumber("cacheAffinityTtlSeconds"),
    cacheAffinityMaxEntries: readNumber("cacheAffinityMaxEntries"),
    passExhaustedTtlSeconds: readNumber("passExhaustedTtlSeconds"),
    signupEnabled: readBoolean("signupEnabled"),
    signupDisabledMessage: readString("signupDisabledMessage"),
    signupGrantUsd: readNumber("signupGrantUsd"),
    defaultUserRpmLimit: readNumber("defaultUserRpmLimit"),
    maxKeysPerUser: readNumber("maxKeysPerUser"),
    maxSignupsPerIpPerDay: readNumber("maxSignupsPerIpPerDay"),
    blockedEmailDomains: readString("blockedEmailDomains"),
    allowedEmailDomains: readString("allowedEmailDomains"),
    freeTokenLimit: readNumber("freeTokenLimit"),
    freeTokenPeriod: readSelect("freeTokenPeriod"),
    earnedTokenExpiryDays: readNumber("earnedTokenExpiryDays"),
    referralEnabled: readBoolean("referralEnabled"),
    referralRefereeRewardUsd: readNumber("referralRefereeRewardUsd"),
    referralReferrerRewardUsd: readNumber("referralReferrerRewardUsd"),
    topupRequestsEnabled: readBoolean("topupRequestsEnabled"),
    googleAuthEnabled: readBoolean("googleAuthEnabled"),
    googleClientId: readString("googleClientId"),
    googleClientSecret: readString("googleClientSecret"),
    githubAuthEnabled: readBoolean("githubAuthEnabled"),
    githubClientId: readString("githubClientId"),
    githubClientSecret: readString("githubClientSecret"),
    requireEmailVerification: readBoolean("requireEmailVerification"),
    turnstileSiteKey: readString("turnstileSiteKey"),
    turnstileSecretKey: readString("turnstileSecretKey"),
    smtpHost: readString("smtpHost"),
    smtpPort: readNumber("smtpPort"),
    smtpSecure: readBoolean("smtpSecure"),
    smtpUser: readString("smtpUser"),
    smtpPass: readString("smtpPass"),
    smtpFrom: readString("smtpFrom"),
    brandName: readString("brandName"),
    supportEmail: readString("supportEmail"),
    emailDailyLimit: readNumber("emailDailyLimit"),
    emailSendIntervalMs: readNumber("emailSendIntervalMs"),
    // A stored setting wins; an unset one falls back to the environment, so an
    // install that configures payments from `.env` (and never opens the form)
    // keeps working exactly as documented.
    waffoMerchantId: readString("waffoMerchantId", process.env.WAFFO_MERCHANT_ID),
    waffoPrivateKey: readString("waffoPrivateKey", process.env.WAFFO_PRIVATE_KEY),
    waffoEnvironment: readSelect("waffoEnvironment", process.env.WAFFO_ENVIRONMENT === "test" ? "test" : "live"),
    waffoProductId: readString("waffoProductId", process.env.WAFFO_PRODUCT_ID),
    paypalClientId: readString("paypalClientId", process.env.PAYPAL_CLIENT_ID),
    paypalClientSecret: readString("paypalClientSecret", process.env.PAYPAL_CLIENT_SECRET),
    paypalWebhookId: readString("paypalWebhookId", process.env.PAYPAL_WEBHOOK_ID),
    paypalMode: readSelect("paypalMode", process.env.PAYPAL_MODE === "sandbox" ? "sandbox" : "live"),
    stripeSecretKey: readString("stripeSecretKey", process.env.STRIPE_SECRET_KEY),
    stripeWebhookSecret: readString("stripeWebhookSecret", process.env.STRIPE_WEBHOOK_SECRET),
    paymentCreditPacks: readString("paymentCreditPacks", process.env.PAYMENT_CREDIT_PACKS),
    paymentDepositBonus: readString("paymentDepositBonus", process.env.PAYMENT_DEPOSIT_BONUS),
    rewardKind: readSelect("rewardKind", process.env.REWARD_KIND === "credit" ? "credit" : ""),
    rewardExchangeRate: readNumber("rewardExchangeRate"),
    rewardCurrencyName: readString("rewardCurrencyName", process.env.REWARD_CURRENCY_NAME),
    rewardDailyTokenCap: readNumber("rewardDailyTokenCap"),
    theoremReachApiKey: readString("theoremReachApiKey", process.env.THEOREMREACH_API_KEY),
    theoremReachSecret: readString("theoremReachSecret", process.env.THEOREMREACH_SECRET),
    theoremReachPartnerId: readString("theoremReachPartnerId", process.env.THEOREMREACH_PARTNER_ID),
    cpxAppId: readString("cpxAppId", process.env.CPX_APP_ID),
    cpxSecureHash: readString("cpxSecureHash", process.env.CPX_SECURE_HASH),
    cpxLocalUnit: readSelect("cpxLocalUnit", process.env.CPX_LOCAL_UNIT === "usd" ? "usd" : "cpx"),
    ayetAdslotId: readString("ayetAdslotId", process.env.AYET_ADSLOT_ID),
    ayetApiKey: readString("ayetApiKey", process.env.AYET_API_KEY),
  };

  cache = { value, at: Date.now() };
  return value;
}

/**
 * Read one select value, falling back to the default when what is stored is not
 * one of the declared options — the same defensive stance `readNumber` takes
 * for a range that shrank under a value written before it.
 */
function readSelect(key: keyof Settings, env: string = ""): string {
  const def = DEFS_BY_KEY.get(key)!;
  const fallback = env && (def.options ?? []).some((o) => o.value === env) ? env : (def.default as string);
  const stored = getSetting<unknown>(key, fallback);
  return (def.options ?? []).some((o) => o.value === stored)
    ? (stored as string)
    : fallback;
}

/**
 * Read one string setting, falling back to the default when nothing (or a
 * non-string) is stored.
 */
function readString(key: keyof Settings, env: string | undefined = ""): string {
  const def = DEFS_BY_KEY.get(key)!;
  const fallback = (env ?? "").trim() || (def.default as string);
  const stored = getSetting<unknown>(key, fallback);
  return typeof stored === "string" ? stored : fallback;
}

/** Read one boolean setting, defaulting when nothing usable is stored. */
function readBoolean(key: keyof Settings): boolean {
  const def = DEFS_BY_KEY.get(key)!;
  const stored = getSetting<unknown>(key, def.default);
  if (typeof stored === "boolean") return stored;
  return stored === "true" ? true : stored === "false" ? false : Boolean(def.default);
}

/**
 * Read one number, clamping whatever is stored.
 *
 * A value written before a range changed — or by hand — must not be able to
 * put the router into a state its own API would reject.
 */
function readNumber(key: keyof Settings): number {
  const def = DEFS_BY_KEY.get(key)!;
  const fallback = def.default as number;
  const stored = getSetting<unknown>(key, fallback);
  const num = typeof stored === "number" ? stored : Number(stored);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(def.max ?? Infinity, Math.max(def.min ?? -Infinity, num));
}

/** Write one already-validated setting and drop the cache. */
export function updateSetting(key: string, value: number | boolean | string): void {
  // A secret submitted as the mask means "unchanged" — never persist the mask
  // over the real value.
  const def = DEFS_BY_KEY.get(key);
  if (def?.secret && value === SECRET_MASK) return;
  setSetting(key, value);
  cache = null;
}

/**
 * Current values merged over defaults — what the dashboard displays.
 *
 * A set secret is replaced with {@link SECRET_MASK} so the real client secret is
 * never sent to the browser; an unset one reads as empty so the form shows it
 * blank. The internal readers ({@link resolvedSocialAuth}) use {@link getSettings},
 * which returns the true values.
 */
export function getEffectiveSettings(): Settings {
  cache = null; // an admin read should never show a stale value
  const value = { ...getSettings() };
  for (const def of SETTING_DEFS) {
    if (!def.secret) continue;
    const key = def.key as keyof Settings;
    if (typeof value[key] === "string" && value[key]) {
      (value as any)[key] = SECRET_MASK;
    }
  }
  return value;
}

/**
 * The social-login configuration the portal actually runs on, reading the true
 * (unmasked) secret values. A provider is "on" only when its toggle is set AND
 * both its client id and secret are present, so a half-filled form never shows a
 * button that cannot complete a login.
 */
export function resolvedSocialAuth(): {
  google: { enabled: boolean; clientId: string; clientSecret: string };
  github: { enabled: boolean; clientId: string; clientSecret: string };
} {
  const s = getSettings();
  return {
    google: {
      enabled: s.googleAuthEnabled && Boolean(s.googleClientId && s.googleClientSecret),
      clientId: s.googleClientId,
      clientSecret: s.googleClientSecret,
    },
    github: {
      enabled: s.githubAuthEnabled && Boolean(s.githubClientId && s.githubClientSecret),
      clientId: s.githubClientId,
      clientSecret: s.githubClientSecret,
    },
  };
}

/** The signup credit grant in USD (0 = none), as the portal reads it. */
export function signupGrantUsd(): number {
  return getSettings().signupGrantUsd;
}

/**
 * The per-minute request cap a freshly self-service API key gets, or null for
 * none. 0 in the setting means "no default limit", so a key made before the
 * operator sets one keeps the old unlimited behaviour.
 */
export function defaultUserRpmLimit(): number | null {
  const limit = getSettings().defaultUserRpmLimit;
  return limit > 0 ? limit : null;
}

/** The window a free-token budget is measured over. */
export type FreeTokenPeriod = "daily" | "monthly" | "lifetime";

/**
 * The free-token budget per account and the window it resets on.
 *
 * 0 (the default) means no cap, matching the other "0 = off" settings. A user's
 * spend against it is summed from the usage log's free-combo rows since
 * {@link freeTokenWindowStart}, so it holds across all their keys and needs no
 * separate counter to keep in sync.
 */
export function freeTokenBudget(): { limit: number; period: FreeTokenPeriod } | null {
  const s = getSettings();
  if (!(s.freeTokenLimit > 0)) return null;
  const period = s.freeTokenPeriod === "daily" || s.freeTokenPeriod === "monthly"
    ? s.freeTokenPeriod
    : "lifetime";
  return { limit: s.freeTokenLimit, period };
}

/**
 * Whether any survey/offer network is configured — the portal shows the rewards
 * tab and the landing advertises it only when this is true.
 *
 * The reward configuration itself (the live networks and the shared payout) lives
 * in `./rewards`, which reads the settings directly; this is the one-line gate
 * for callers that only need the boolean.
 */
export function rewardsAvailable(): boolean {
  const s = getSettings();
  return Boolean(
    (s.theoremReachApiKey && s.theoremReachSecret) || (s.cpxAppId && s.cpxSecureHash) || (s.ayetAdslotId && s.ayetApiKey)
  );
}

/**
 * When the current budget window opened, or null for "no lower bound" (lifetime).
 *
 * Daily resets at local midnight, monthly at the first of the local month — both
 * calendar-based (not rolling), matching how a user thinks of "today" and "this
 * month". Returned as an ISO string so the usage query compares it to the stored
 * `ts` (which is also UTC ISO) directly.
 */
export function freeTokenWindowStart(period: FreeTokenPeriod): string | null {
  if (period === "lifetime") return null;
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), period === "daily" ? now.getDate() : 1);
  return start.toISOString();
}

/** Whether new email/password accounts must verify their address before sign-in. */
export function requireEmailVerification(): boolean {
  return getSettings().requireEmailVerification;
}

/** The maximum number of API keys one user may hold; null means unlimited. */
export function maxKeysPerUser(): number | null {
  const limit = getSettings().maxKeysPerUser;
  return limit > 0 ? limit : null;
}

/** The daily sign-up cap per client IP; null means unlimited. */
export function maxSignupsPerIpPerDay(): number | null {
  const limit = getSettings().maxSignupsPerIpPerDay;
  return limit > 0 ? limit : null;
}

/** The operator's extra blocked email domains, as a parsed list. */
export function blockedEmailDomains(): string[] {
  return String(getSettings().blockedEmailDomains || "")
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * The operator's allow-list of email domains. Empty means "no restriction" —
 * any domain is accepted (subject to the block list). A non-empty list restricts
 * sign-up to exactly those domains and their subdomains.
 */
export function allowedEmailDomains(): string[] {
  return String(getSettings().allowedEmailDomains || "")
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

/** The Turnstile keys, for the CAPTCHA gate on sign-up. */
export function turnstileKeys(): { siteKey: string; secretKey: string } {
  const s = getSettings();
  return { siteKey: s.turnstileSiteKey?.trim() ?? "", secretKey: s.turnstileSecretKey?.trim() ?? "" };
}

/** Whether a visitor may create a new account. Off closes registration only — existing users still sign in. */
export function registrationEnabled(): boolean {
  return getSettings().signupEnabled;
}

/** The message shown to a visitor who tries to register while sign-ups are off. */
export function signupDisabledNotice(): string {
  const stored = getSettings().signupDisabledMessage?.trim();
  return stored || "Registration is temporarily disabled. Please check back later.";
}

/**
 * Whether users may ask the operator for credit by hand (the "Ask the operator
 * for credit" link and its API). On by default so an install that never touches
 * the setting keeps its existing behaviour; an operator who takes money online
 * only can turn it off to hide and refuse the request form.
 */
export function topupRequestsEnabled(): boolean {
  return getSettings().topupRequestsEnabled;
}

/** The brand name shown in emails and on the portal. */
export function brandName(): string {
  const stored = getSettings().brandName?.trim();
  // "brouter" was the default before the rebrand; treat it as unset so an
  // install that never edited the setting shows the current name.
  if (!stored || stored === "brouter") return "lbrouter";
  return stored;
}

/**
 * The referral program's configuration, as the portal reads it. `enabled` is
 * true only when the switch is on *and* at least one side pays something — a
 * program that rewards nobody is pointless to show.
 */
export function resolvedReferral(): {
  enabled: boolean;
  refereeRewardUsd: number;
  referrerRewardUsd: number;
} {
  const s = getSettings();
  return {
    enabled: s.referralEnabled && (s.referralRefereeRewardUsd > 0 || s.referralReferrerRewardUsd > 0),
    refereeRewardUsd: s.referralRefereeRewardUsd,
    referrerRewardUsd: s.referralReferrerRewardUsd,
  };
}

/**
 * The SMTP configuration the mailer runs on, with the true (unmasked) password.
 * `configured` is false when no host is set, in which case email is simply off —
 * verification/reset flows fall back to not sending, and callers check this.
 */
export function resolvedSmtp(): {
  configured: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  support: string;
} {
  const s = getSettings();
  const address = s.smtpFrom.trim() || s.smtpUser.trim();
  return {
    configured: Boolean(s.smtpHost.trim()),
    host: s.smtpHost.trim(),
    port: s.smtpPort,
    secure: s.smtpSecure,
    user: s.smtpUser.trim(),
    pass: s.smtpPass,
    from: withBrand(displayName(address), address),
    support: s.supportEmail.trim() || address,
  };
}

/**
 * A configured sender can be a bare address (`admin@example.com`) or an already
 * formatted `Name <address>` pair. Return only the display-name half, or "" when
 * there is none.
 */
function displayName(sender: string): string {
  const match = sender.match(/^\s*"?([^"<]*?)"?\s*<[^>]+>\s*$/);
  return match ? match[1].trim() : "";
}

/** Return only the bare address out of a "Name <addr>" value or a bare address. */
function bareAddress(sender: string): string {
  const match = sender.match(/<([^>]+)>/);
  return (match ? match[1] : sender).trim();
}

/**
 * Build the From header, giving the sending address the brand's display name.
 *
 * Mail clients show the *display name*, not the address, so an operator who
 * typed only `admin@lbrouter.com` into "From address" saw "admin" in every
 * inbox — the local part of the address — while the product, the subjects and
 * the body all said Lbrouter. The brand is what recipients should see, so it
 * becomes the name unless the operator already chose one ("Support <a@b>" is
 * kept as Support).
 */
function withBrand(configured: string, sender: string): string {
  const name = configured || brandName();
  const address = bareAddress(sender);
  if (!address) return "";
  return `"${name.replace(/"/g, '\\"')}" <${address}>`;
}

/**
 * The origin clients actually reach this server on, preferring the admin-set
 * `publicUrl` setting over the `PUBLIC_URL` env and finally the bind address.
 *
 * Lives here rather than in config.ts because it reads the settings store, which
 * config.ts cannot import (config is imported by the store itself). This is the
 * value every connection example, `/v1` base and OAuth redirect should use, so a
 * domain typed into Settings takes effect without a restart or an env edit.
 */
export function resolvedPublicUrl(): string {
  const fromSetting = readString("publicUrl").trim().replace(/\/+$/, "");
  if (fromSetting) return fromSetting;
  return publicBaseUrl();
}
