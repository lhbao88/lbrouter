import Database from "better-sqlite3";
import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";
import { config } from "../config.js";
import { clearStatementCache } from "./stmtCache.js";

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (db) return db;

  // Ensure data directory exists
  if (!existsSync(config.DATA_DIR)) {
    mkdirSync(config.DATA_DIR, { recursive: true });
  }

  const dbPath = join(config.DATA_DIR, "brouter.sqlite");
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  /**
   * WAL's default is NORMAL, which is durable across an application crash and
   * only risks the last transactions on a power loss — the same trade the
   * database already took by choosing WAL, so naming it changes nothing.
   */
  db.pragma("synchronous = NORMAL");
  /**
   * Page cache and sort scratch. better-sqlite3's default cache is ~16 MB, tiny
   * for a usage table scanned by the dashboard, and temp_store=FILE puts every
   * large GROUP BY through disk. Explicit sizes keep the busy window off the
   * page cache; `mmap_size` is a ceiling SQLite only maps as needed.
   */
  db.pragma("cache_size = -65536");
  db.pragma("temp_store = MEMORY");
  db.pragma("mmap_size = 268435456");
  db.pragma("busy_timeout = 5000");

  runMigrations(db);

  return db;
}

function runMigrations(db: Database.Database) {
  const version = db.pragma("user_version", { simple: true }) as number;

  if (version < 1) {
    console.log("Running migration 001...");
    migration001(db);
    db.pragma("user_version = 1");
  }

  if (version < 2) {
    console.log("Running migration 002...");
    migration002(db);
    db.pragma("user_version = 2");
  }

  if (version < 3) {
    console.log("Running migration 003...");
    migration003(db);
    db.pragma("user_version = 3");
  }

  if (version < 4) {
    console.log("Running migration 004...");
    migration004(db);
    db.pragma("user_version = 4");
  }

  if (version < 5) {
    console.log("Running migration 005...");
    migration005(db);
    db.pragma("user_version = 5");
  }

  if (version < 6) {
    console.log("Running migration 006...");
    migration006(db);
    db.pragma("user_version = 6");
  }

  if (version < 7) {
    console.log("Running migration 007...");
    migration007(db);
    db.pragma("user_version = 7");
  }

  if (version < 8) {
    console.log("Running migration 008...");
    migration008(db);
    db.pragma("user_version = 8");
  }

  if (version < 9) {
    console.log("Running migration 009...");
    migration009(db);
    db.pragma("user_version = 9");
  }

  if (version < 10) {
    console.log("Running migration 010...");
    migration010(db);
    db.pragma("user_version = 10");
  }

  if (version < 11) {
    console.log("Running migration 011...");
    migration011(db);
    db.pragma("user_version = 11");
  }

  if (version < 12) {
    console.log("Running migration 012...");
    migration012(db);
    db.pragma("user_version = 12");
  }

  if (version < 13) {
    console.log("Running migration 013...");
    migration013(db);
    db.pragma("user_version = 13");
  }

  if (version < 14) {
    console.log("Running migration 014...");
    migration014(db);
    db.pragma("user_version = 14");
  }

  if (version < 15) {
    console.log("Running migration 015...");
    migration015(db);
    db.pragma("user_version = 15");
  }

  if (version < 16) {
    console.log("Running migration 016...");
    migration016(db);
    db.pragma("user_version = 16");
  }

  if (version < 17) {
    console.log("Running migration 017...");
    migration017(db);
    db.pragma("user_version = 17");
  }

  if (version < 18) {
    console.log("Running migration 018...");
    migration018(db);
    db.pragma("user_version = 18");
  }

  if (version < 19) {
    console.log("Running migration 019...");
    migration019(db);
    db.pragma("user_version = 19");
  }

  if (version < 20) {
    console.log("Running migration 020...");
    migration020(db);
    db.pragma("user_version = 20");
  }

  if (version < 21) {
    console.log("Running migration 021...");
    migration021(db);
    db.pragma("user_version = 21");
  }

  if (version < 22) {
    console.log("Running migration 022...");
    migration022(db);
    db.pragma("user_version = 22");
  }

  if (version < 23) {
    console.log("Running migration 023...");
    migration023(db);
    db.pragma("user_version = 23");
  }

  if (version < 24) {
    console.log("Running migration 024...");
    migration024(db);
    db.pragma("user_version = 24");
  }

  if (version < 25) {
    console.log("Running migration 025...");
    migration025(db);
    db.pragma("user_version = 25");
  }

  if (version < 26) {
    console.log("Running migration 026...");
    migration026(db);
    db.pragma("user_version = 26");
  }

  if (version < 27) {
    console.log("Running migration 027...");
    migration027(db);
    db.pragma("user_version = 27");
  }

  if (version < 28) {
    console.log("Running migration 028...");
    migration028(db);
    db.pragma("user_version = 28");
  }

  if (version < 29) {
    console.log("Running migration 029...");
    migration029(db);
    db.pragma("user_version = 29");
  }

  if (version < 30) {
    console.log("Running migration 030...");
    migration030(db);
    db.pragma("user_version = 30");
  }

  if (version < 31) {
    console.log("Running migration 031...");
    migration031(db);
    db.pragma("user_version = 31");
  }

  if (version < 32) {
    console.log("Running migration 032...");
    migration032(db);
    db.pragma("user_version = 32");
  }

  if (version < 33) {
    console.log("Running migration 033...");
    migration033(db);
    db.pragma("user_version = 33");
  }

  if (version < 34) {
    console.log("Running migration 034...");
    migration034(db);
    db.pragma("user_version = 34");
  }

  if (version < 35) {
    console.log("Running migration 035...");
    migration035(db);
    db.pragma("user_version = 35");
  }

  if (version < 36) {
    console.log("Running migration 036...");
    migration036(db);
    db.pragma("user_version = 36");
  }

  if (version < 37) {
    console.log("Running migration 037...");
    migration037(db);
    db.pragma("user_version = 37");
  }

  if (version < 38) {
    console.log("Running migration 038...");
    migration038(db);
    db.pragma("user_version = 38");
  }

  if (version < 39) {
    console.log("Running migration 039...");
    migration039(db);
    db.pragma("user_version = 39");
  }

  console.log(`Database ready at version ${db.pragma("user_version", { simple: true })}`);
}

/**
 * Online top-ups: one row per checkout a payment provider was asked to open,
 * and one row per webhook delivery a provider sent.
 *
 * `payment_orders` is written *before* the provider is called, so a payment can
 * never arrive for a checkout this server has no record of. It carries what the
 * buyer was promised (`amountMicros` of credit), what the provider says was
 * charged (`chargedMicros` in `chargedCurrency` — tax may make it larger), what
 * reached the wallet (`creditedMicros`) and what has since been taken back
 * (`refundedMicros`, which partial refunds accumulate). `extOrderId` is the
 * provider's id for the payment (Stripe PaymentIntent, PayPal capture, Waffo
 * order); refunds often name only that id, and the unique index keeps one
 * provider payment from ever being booked to two orders.
 *
 * `payment_events` records every verified delivery by the provider's own event
 * id, in the same transaction that applies it — so a retry of an event that was
 * applied is a no-op, and a retry of one whose processing failed is processed
 * again. `outcome` says what the delivery did ("credited …", "no order
 * matched …"), which is the first thing an operator needs when a buyer says
 * they paid and nothing arrived.
 *
 * `provider` is free text so a provider can be added without a migration;
 * `mode` ("test"/"live") is captured per row because a test-mode event must
 * never be credited to a live order.
 */
function migration018(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_orders (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      provider TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'live',
      amountMicros INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'created',
      chargedMicros INTEGER NOT NULL DEFAULT 0,
      chargedCurrency TEXT,
      creditedMicros INTEGER NOT NULL DEFAULT 0,
      refundedMicros INTEGER NOT NULL DEFAULT 0,
      sessionId TEXT,
      checkoutUrl TEXT,
      extOrderId TEXT,
      error TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      paidAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_payment_orders_user ON payment_orders(userId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_payment_orders_session ON payment_orders(provider, sessionId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_orders_ext ON payment_orders(provider, extOrderId)
      WHERE extOrderId IS NOT NULL AND extOrderId <> '';

    CREATE TABLE IF NOT EXISTS payment_events (
      provider TEXT NOT NULL,
      eventId TEXT NOT NULL,
      eventType TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'live',
      orderId TEXT,
      outcome TEXT,
      payload TEXT NOT NULL,
      receivedAt TEXT NOT NULL,
      PRIMARY KEY (provider, eventId)
    );
    CREATE INDEX IF NOT EXISTS idx_payment_events_received ON payment_events(receivedAt);
  `);
}

/**
 * Per-user low-balance alerts.
 *
 * A user opts in by setting a threshold (in micro-USD); when their wallet drops
 * below it the mailer sends one alert and stamps `lowBalanceNotifiedAt`, so the
 * warning is not re-sent every sweep. The stamp is cleared once the balance rises
 * back above the threshold (a top-up), so a later dip alerts again. Null threshold
 * = off, which is every account until they turn it on.
 */
function migration016(db: Database.Database) {
  addColumn(db, "users", "lowBalanceThresholdMicros", "INTEGER");
  addColumn(db, "users", "lowBalanceNotifiedAt", "TEXT");
}

/**
 * A composite index for the portal's per-user range queries.
 *
 * A user's usage rows are reached by joining `api_keys` on `userId` and then
 * filtering `ts` — the shape behind the Usage tab's breakdown, its paged log,
 * and its CSV export. The two existing single-column indexes (`idx_usage_ts`,
 * `idx_usage_apikey`) let SQLite use one or the other but not both, so a range
 * scan for one busy key ended up reading every row that key had ever written.
 * The pair covers the join key and the range together.
 */
function migration017(db: Database.Database) {
  db.exec("CREATE INDEX IF NOT EXISTS idx_usage_apikey_ts ON usage(apiKeyId, ts)");
}

/**
 * Referral anti-abuse: record the signup IP behind each referral, and whether it
 * was rewarded, so a second signup from an IP the same referrer already used can
 * be recorded but pay nothing.
 *
 * `signupIp` is nullable — a request with no derivable IP (a direct socket with
 * no forwarded header) simply skips the duplicate check rather than blocking the
 * referral. `rewarded` lets the ledger keep a row for an unrewarded (duplicate)
 * referral, so the referrer sees the attempt was recorded but not paid, and an
 * audit can tell a farmed signup from a real one. Existing rows predate the
 * column and read back as rewarded=1 (they were paid when created).
 */
function migration015(db: Database.Database) {
  addColumn(db, "referrals", "signupIp", "TEXT");
  addColumn(db, "referrals", "rewarded", "INTEGER NOT NULL DEFAULT 1");
  db.exec("CREATE INDEX IF NOT EXISTS idx_referrals_ip ON referrals(referrerId, signupIp)");
}

/**
 * Referral program: every account gets a shareable code, and a new account may
 * name one at signup. Both sides can be rewarded with wallet credit.
 *
 * Additive:
 *  - `users.referralCode` is a short unique code minted for each account (filled
 *    lazily for accounts that predate this — see `ensureReferralCode`).
 *  - `users.referredBy` records the referrer's user id, set once at signup and
 *    never changed, so the relationship is immutable and self-referral is
 *    impossible (a brand-new account has no id to give itself).
 *  - `referrals` is the audit ledger: one row per successful referral, holding
 *    both reward amounts actually granted and when they were. Rewards flow
 *    through the same wallet ledger (`adjustWallet`) as every other credit, so
 *    the money trail stays single-source.
 *
 * Amounts and the on/off switch are admin settings, not columns, so they can
 * change without a migration; the `referrals` row captures what was granted at
 * the time, which is what an audit needs.
 */
function migration014(db: Database.Database) {
  addColumn(db, "users", "referralCode", "TEXT");
  addColumn(db, "users", "referredBy", "TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users(referralCode)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referredBy)");

  db.exec(`
    CREATE TABLE IF NOT EXISTS referrals (
      id TEXT PRIMARY KEY,
      referrerId TEXT NOT NULL,
      refereeId TEXT NOT NULL UNIQUE,
      referrerRewardMicros INTEGER NOT NULL DEFAULT 0,
      refereeRewardMicros INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrerId, createdAt);
  `);
}

/**
 * Email flows and the support desk: verification/reset codes, and a top-up
 * request queue.
 *
 * All additive. `email_tokens` holds short-lived codes for two flows kept in one
 * table (like `replay_state`): a 6-digit `verify` code emailed on signup, and a
 * long random `reset` token for a forgotten password. `kind` separates them and
 * `expiresAt` lets a single sweep drop both. A code is single-use — `usedAt`
 * stamps when it was consumed — so a leaked or replayed code cannot be reused.
 *
 * `topup_requests` is the "contact us for credit" queue: a signed-in user asks
 * for an amount, an admin approves (which tops the wallet up through the same
 * ledger) or rejects. Kept as its own table rather than folded into
 * `credit_transactions` because a request has a lifecycle (pending → resolved)
 * and a message, which a ledger row does not.
 */
function migration013(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_tokens (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      email TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('verify','reset')),
      code TEXT NOT NULL,
      expiresAt INTEGER NOT NULL,
      usedAt INTEGER,
      createdAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(userId, kind);
    CREATE INDEX IF NOT EXISTS idx_email_tokens_expiry ON email_tokens(expiresAt);

    CREATE TABLE IF NOT EXISTS topup_requests (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      amountMicros INTEGER NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      adminNote TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      resolvedAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_topup_requests_status ON topup_requests(status, createdAt);
    CREATE INDEX IF NOT EXISTS idx_topup_requests_user ON topup_requests(userId, createdAt);
  `);
}

/**
 * Multi-tenant user portal: accounts, social logins, a credit wallet, a ledger,
 * and a public combo catalogue.
 *
 * brouter began as a single-operator tool — one ADMIN_PASSWORD, and API keys the
 * operator minted for their own apps. This turns it into an API backend end users
 * sign up for: they register (email/password, Google, GitHub), create their own
 * `br_...` keys, and attach admin-published combos that may be free or paid. Paid
 * usage draws down a wallet measured in micro-USD (integer math, so no float
 * drift on money).
 *
 * Every table is additive and every existing row is untouched:
 *  - `api_keys.userId` is nullable, so an operator key created before this (or by
 *    the admin dashboard) reads back NULL and behaves exactly as before — no
 *    wallet, no catalogue restriction.
 *  - The wallet lives apart from `users` and all money moves through
 *    `credit_transactions`, so a payment gateway added later only has to insert a
 *    ledger row and adjust the balance — no schema reshaping.
 *  - `combo_catalog` is a projection over `combos`, not a replacement: the admin's
 *    routing config (`combos`) and the public storefront stay decoupled, and a
 *    combo that is never published simply has no catalogue row.
 */
function migration012(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      passwordHash TEXT,
      passwordSalt TEXT,
      displayName TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin')),
      emailVerified INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_oauth (
      provider TEXT NOT NULL CHECK(provider IN ('google','github')),
      providerUserId TEXT NOT NULL,
      userId TEXT NOT NULL,
      email TEXT,
      createdAt TEXT NOT NULL,
      PRIMARY KEY (provider, providerUserId)
    );
    CREATE INDEX IF NOT EXISTS idx_user_oauth_user ON user_oauth(userId);

    CREATE TABLE IF NOT EXISTS wallets (
      userId TEXT PRIMARY KEY,
      balanceMicros INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS credit_transactions (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      amountMicros INTEGER NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('topup','bonus','debit','adjustment','signup_grant')),
      ref TEXT,
      balanceAfterMicros INTEGER NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_credit_tx_user ON credit_transactions(userId, createdAt);

    CREATE TABLE IF NOT EXISTS combo_catalog (
      comboName TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','hidden')),
      access TEXT NOT NULL DEFAULT 'free' CHECK(access IN ('free','paid')),
      priceInputPerMTokensMicros INTEGER NOT NULL DEFAULT 0,
      priceOutputPerMTokensMicros INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
  `);

  // NULL userId = an operator/admin key, which is every key that predates the
  // portal. A user's own keys carry their id, which is what scopes the wallet
  // gate and the per-user key list.
  addColumn(db, "api_keys", "userId", "TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(userId)");
}

/**
 * Per-combo health counters.
 *
 * Combos, unlike connections, had no rolling stats of their own — the only
 * per-combo signal was the usage log, which is time-bounded and resets when it
 * is cleared. This adds a `stats` column holding the same JSON shape as a
 * connection's, folded once per client request rather than per upstream call,
 * so the Combos tab can show a success rate and a "failing" state without a
 * scan of the log on every render.
 *
 * A pure additive `ADD COLUMN` with no default: existing rows read back NULL,
 * which `rowToCombo` turns into `DEFAULT_COMBO_STATS`. No data is rewritten, so
 * a running deployment keeps every combo exactly as it was.
 */
/**
 * Cache-token prices in the catalogue.
 *
 * A catalogue entry used to price only fresh input and output, which meant a
 * cached prompt was billed one of two wrong ways depending on the upstream:
 * Anthropic reports `input_tokens` *excluding* the cache halves, so a cache read
 * was simply free to the buyer (the operator paid for it and recovered
 * nothing); OpenAI reports `prompt_tokens` *including* the cached prefix, so a
 * cache read was billed at the full input rate and the buyer got no benefit from
 * a cache the router had just paid to write.
 *
 * Both halves are now priced on their own. NULL means "not set", and the billing
 * hook applies the upstream convention instead of a made-up constant: a read is
 * a tenth of the input price and a write a quarter more, which is what the
 * providers charge relative to fresh input. An operator who negotiated
 * different rates — or who wants to pass the cache saving on in full — sets
 * them explicitly. 0 stays a deliberate "charge nothing", so NULL and 0 must
 * stay distinguishable.
 */
function migration019(db: Database.Database) {
  addColumn(db, "combo_catalog", "priceCacheReadPerMTokensMicros", "INTEGER");
  addColumn(db, "combo_catalog", "priceCacheWritePerMTokensMicros", "INTEGER");
}

/**
 * Per-account UI language.
 *
 * The portal and its transactional email can be shown in English or Simplified
 * Chinese. The choice is a preference of the account, not of the browser, so it
 * is stored here and follows a user across devices. NULL means "never chosen":
 * the portal keeps the browser's last choice and email falls back to English,
 * so an install that never touches this behaves exactly as before.
 */
function migration021(db: Database.Database) {
  addColumn(db, "users", "locale", "TEXT");
}

/**
 * Per-connection "never leak the host IP" pin.
 *
 * A proxy assignment only ever decided *which* proxy to use; if every proxy was
 * down the request still went out from this host's own address. For an account
 * signed in as a personal CLI that is the one thing the assignment exists to
 * prevent — the account would be seen talking from an IP it never signed in
 * from. `proxyPinned` makes the pin mean "this egress or nothing".
 *
 * Existing rows are backfilled to the safe answer for account-login
 * connections: every `oauth` connection already assigned a proxy is marked
 * pinned, so the protection applies without anyone revisiting each one. API-key
 * connections are left unpinned — a paid key the operator owns has no identity
 * to leak, and a down proxy there is better ridden out by falling back to
 * direct than by failing every request.
 */
function migration022(db: Database.Database) {
  addColumn(db, "connections", "proxyPinned", "INTEGER NOT NULL DEFAULT 0");
  db.exec(
    "UPDATE connections SET proxyPinned = 1 WHERE authType = 'oauth' AND proxyIds NOT IN ('', '[]')"
  );
}

/**
 * Per-key requests-per-minute cap.
 *
 * Distinct from `requestLimit`, which is a lifetime total: RPM bounds the *rate*,
 * so a busy client is throttled for a minute rather than exhausting its whole
 * allowance in a burst. Nullable so every existing key keeps its old behaviour
 * (no rate limit) until an operator sets one.
 */
function migration023(db: Database.Database) {
  addColumn(db, "api_keys", "rpmLimit", "INTEGER");
}

/**
 * Per-key spend cap, in micro-USD.
 *
 * `spendLimitMicros` is the ceiling an owner sets on a key (null = no cap);
 * `spendMicros` is what the key has spent so far, so the gate can refuse a key
 * that has reached its budget the same way it refuses one past its token cap.
 * A portal user wants a per-key budget ("give this app $20, then stop") that is
 * independent of the account balance, which the token cap only approximates.
 * Existing keys backfill to no cap and zero spend, so nothing is retroactively
 * blocked.
 */
function migration024(db: Database.Database) {
  addColumn(db, "api_keys", "spendLimitMicros", "INTEGER");
  addColumn(db, "api_keys", "spendMicros", "INTEGER NOT NULL DEFAULT 0");
}

/**
 * Record the money actually charged for each request, frozen at write time.
 *
 * Every usage-derived spend figure (the per-key card, the Usage tab, exports, the
 * Overview) used to be *recomputed* from the row's tokens × the combo's *current*
 * catalog price on every read. That made history mutable: lowering a combo's price
 * (a discount, a correction) silently rewrote past spend, so a key's "$ spent" no
 * longer matched the ledger it had actually been charged — a key that had spent
 * $2.01 could report $1.82 the moment its model was repriced.
 *
 * `costMicros` is the exact micro-USD the billing hook debited when the row was
 * written (0 for a free combo, an operator key, or a failed call). Summing it is
 * now the single honest answer to "what did this cost", and it cannot move when a
 * price changes. Existing rows are backfilled once from the current prices — the
 * best estimate available for history that predates this column — and thereafter
 * are frozen.
 */
function migration025(db: Database.Database) {
  addColumn(db, "usage", "costMicros", "INTEGER NOT NULL DEFAULT 0");
  // The same traffic as if every prompt token were billed fresh at the charge-time
  // input price — stored alongside so the "cache saved" figure stays on the same
  // frozen basis as costMicros rather than mixing in today's prices.
  addColumn(db, "usage", "uncachedCostMicros", "INTEGER NOT NULL DEFAULT 0");
  db.exec(`
    UPDATE usage SET
      costMicros = (
        SELECT CAST(
          (usage.promptTokens * c.priceInputPerMTokensMicros
           + usage.cacheReadTokens * COALESCE(c.priceCacheReadPerMTokensMicros, (c.priceInputPerMTokensMicros + 5) / 10)
           + usage.cacheWriteTokens * COALESCE(c.priceCacheWritePerMTokensMicros, (c.priceInputPerMTokensMicros * 5 + 2) / 4)
           + usage.completionTokens * c.priceOutputPerMTokensMicros) / 1000000.0
        AS INTEGER)
        FROM combo_catalog c WHERE c.comboName = usage.combo AND c.access = 'paid'
      ),
      uncachedCostMicros = (
        SELECT CAST(
          ((usage.promptTokens + usage.cacheReadTokens + usage.cacheWriteTokens) * c.priceInputPerMTokensMicros
           + usage.completionTokens * c.priceOutputPerMTokensMicros) / 1000000.0
        AS INTEGER)
        FROM combo_catalog c WHERE c.comboName = usage.combo AND c.access = 'paid'
      )
    WHERE EXISTS (
      SELECT 1 FROM combo_catalog c WHERE c.comboName = usage.combo AND c.access = 'paid'
    )
  `);
}

/**
 * Rebuild history's cost from the ledger, the source of truth.
 *
 * migration025 backfilled `costMicros` from the *current* catalog price, which is
 * wrong exactly in the case that motivated it: a combo that was discounted (or
 * has since been repriced) prices the old rows at today's number, so a key's spend
 * still did not match what was charged. The debit row in `credit_transactions` —
 * written when the call was billed, ref `usage:<id>:<combo>` — is the real number.
 *
 * For every usage row a debit exists for, overwrite `costMicros` with the
 * magnitude of that debit, and `uncachedCostMicros` with the charge-time uncached
 * cost derived from the same settled figure (so cache-saved stays consistent with
 * the frozen spend). Rows with no debit (free combos, operator keys, failed calls)
 * keep the 0 they should have. Idempotent: running it twice changes nothing.
 */
function migration026(db: Database.Database) {
  realignUsageCostFromLedger(db);
}

/**
 * A free-text operator note on a connection's provider.
 *
 * The Connections tab groups keys by provider (a registry id, or an endpoint URL
 * for a compatible gateway). An operator wants to record something about that
 * provider — whose key it is, what plan it is on, a "this one is the paid
 * fallback" reminder, a warning that its free tier resets monthly. There was
 * nowhere to put it, so it lived in the operator's head or a sticky note.
 *
 * The note is at the provider level but stored per connection, copied to every
 * connection in the group (the same way `endpointName` is), so a group with
 * several keys reads one note rather than a blank on all but the first. Empty
 * for every existing row, so nothing changes until an operator writes one.
 */
function migration028(db: Database.Database) {
  addColumn(db, "connections", "note", "TEXT NOT NULL DEFAULT ''");
}

/**
 * Deposit bonuses: a new `bonus` type in the credit ledger.
 *
 * A deposit bonus is free credit added on top of a top-up (e.g. "pay $1, get
 * $4"). It is written as its own ledger row so the books keep promotional
 * credit apart from money actually paid — the spend breakdown and the admin
 * view can then tell "granted" from "bought". The CHECK constraint on
 * `credit_transactions.type` has to admit the new value, and SQLite cannot
 * alter a CHECK in place, so the table is rebuilt around the same data.
 */
function migration029(db: Database.Database) {
  db.exec(`
    CREATE TABLE credit_transactions_new (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      amountMicros INTEGER NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('topup','bonus','debit','adjustment','signup_grant')),
      ref TEXT,
      balanceAfterMicros INTEGER NOT NULL,
      createdAt TEXT NOT NULL
    );
    INSERT INTO credit_transactions_new (id, userId, amountMicros, type, ref, balanceAfterMicros, createdAt)
      SELECT id, userId, amountMicros, type, ref, balanceAfterMicros, createdAt FROM credit_transactions;
    DROP TABLE credit_transactions;
    ALTER TABLE credit_transactions_new RENAME TO credit_transactions;
    CREATE INDEX IF NOT EXISTS idx_credit_tx_user ON credit_transactions(userId, createdAt);
  `);
}

/**
 * Earn-free-tokens rewards: one row per task a user was handed and the outcome
 * of the network's callback.
 *
 * A row is written when the portal issues an entry link, so the session exists
 * before any reward can arrive (the callback names it by `transaction_id`). The
 * network then calls back with reward, and the row records what was actually
 * granted — `rewardedUnits`, in tokens or micro-USD per the operator's setting.
 * `txId` is the network's own transaction id and is UNIQUE per provider, which
 * is what makes a retried or duplicated callback credit exactly once.
 *
 * `debug` callbacks are never written here (they test the endpoint only), and a
 * reversal flips `status` to `reversed` and zeroes the credited amount, so the
 * daily cap and history reflect what really stands.
 */
function migration030(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reward_events (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      provider TEXT NOT NULL,
      sessionId TEXT,
      txId TEXT,
      rewardUnits INTEGER NOT NULL DEFAULT 0,
      currencyUsd REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      detail TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      rewardedAt TEXT,
      UNIQUE(provider, txId)
    );
    CREATE INDEX IF NOT EXISTS idx_reward_events_user ON reward_events(userId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_reward_events_session ON reward_events(provider, sessionId);
  `);
}

/**
 * An active-request time budget for a published combo.
 *
 * The storefront can say "this combo is available for three hours of use",
 * where "use" means time the combo was actually serving requests — not wall
 * clock since publication. The counting copies the serverless convention
 * (Modal, Cloud Run): a request opens a window of `idleTimeoutSecs` that keeps
 * running after the response; windows that overlap count once, and a gap longer
 * than the window contributes only the window itself. So a burst of traffic
 * ticks down roughly in real time, while a combo nobody calls never advances.
 *
 * `timeBudgetSecs` NULL (or 0) means unlimited, which is every combo that has
 * never been given a budget, so this is a pure additive change. When the
 * accumulator reaches the budget, the storefront auto-hides the entry
 * (`enabled = 0`, `visibility = 'hidden'`) rather than deleting anything — the
 * admin resets the counter or raises the budget to bring it back.
 *
 * `lastBudgetTickAt` lives here rather than reusing `combos.stats.lastUsedAt`:
 * the latter is a JSON blob in a different table, and the accumulator has to be
 * updated in the same atomic statement as its own last-tick marker.
 */
function migration031(db: Database.Database) {
  addColumn(db, "combo_catalog", "timeBudgetSecs", "INTEGER");
  addColumn(db, "combo_catalog", "idleTimeoutSecs", "INTEGER NOT NULL DEFAULT 60");
  addColumn(db, "combo_catalog", "activeTimeSecs", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "combo_catalog", "lastBudgetTickAt", "TEXT");
}

/**
 * A durable record of the client IP behind each successful sign-up, so the
 * per-IP daily cap survives a process restart.
 *
 * The in-memory `RateLimiter` already throttles registrations per IP, but it
 * resets whenever the server restarts — a cap that a reboot wipes is not a cap
 * an abuser respects. This table is the durable backstop: one row per account
 * created, carrying the IP and the moment, pruned to a rolling window by the
 * caller. `userId` lets an account deletion take its own sign-up trace with it.
 */
function migration032(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signup_ips (
      id TEXT PRIMARY KEY,
      ip TEXT NOT NULL,
      userId TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_signup_ips_ip ON signup_ips(ip, createdAt);
    CREATE INDEX IF NOT EXISTS idx_signup_ips_user ON signup_ips(userId);
  `);
}

/**
 * Earned free-model tokens as dated grants, not one running total.
 *
 * Until now every token a user earned — a gift code or a completed survey —
 * bumped a single `users.giftTokensGranted` counter that the budget check added
 * to the operator's allowance. That counter is a *lifetime total*: it never goes
 * down as the user spends, so someone who earned 1M today had 6M of daily
 * allowance today, tomorrow, and forever, and finishing the day at 5.5M of 6M
 * did not reduce it at all. The operator's model is different: the daily
 * allowance is the base plus whatever earned tokens are *left*, and unused ones
 * expire after a configured number of days.
 *
 * So each earning becomes its own grant row with an amount and an expiry.
 * Spending draws from the grants oldest-first (they expire soonest), and the
 * daily ceiling is the base plus the unspent, unexpired remainder. `remaining`
 * is stored rather than recomputed from usage so a reversal takes back exactly
 * what the grant still holds — and a grant already partly spent cannot be taken
 * back twice.
 *
 * Existing lifetime totals are carried over as one grant each, so nobody who
 * earned before this migration loses what they had.
 */
function migration033(db: Database.Database) {
  // (The carry-over below runs once, guarded by user_version, so a plain INSERT
  // is right — a second run would double every balance.)
  db.exec(`
    CREATE TABLE IF NOT EXISTS reward_token_grants (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      source TEXT NOT NULL,
      ref TEXT,
      amount INTEGER NOT NULL,
      remaining INTEGER NOT NULL,
      expiresAt TEXT,
      createdAt TEXT NOT NULL,
      UNIQUE(userId, source, ref)
    );
    CREATE INDEX IF NOT EXISTS idx_reward_grants_user ON reward_token_grants(userId, createdAt);
  `);

  // Carry over the old running totals as a single non-expiring grant each, so a
  // user who earned tokens before this migration keeps them. `expiresAt` NULL
  // means "never" — deliberately generous for balances earned under the old rule.
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO reward_token_grants (id, userId, source, ref, amount, remaining, expiresAt, createdAt)
      SELECT lower(hex(randomblob(8))), id, 'carryover', NULL, giftTokensGranted, giftTokensGranted, NULL, '${now}'
        FROM users WHERE COALESCE(giftTokensGranted, 0) > 0;
  `);
}

/**
 * The client IP each request came from, so the Usage log can show whether two
 * accounts are actually the same person behind one machine.
 *
 * Nullable and unbackfilled: rows written before this column existed keep NULL,
 * because the address was never captured for them and inventing one would be
 * worse than an honest blank. The value is whatever `clientIp()` derived at the
 * edge — the socket peer, or the proxy-appended hop when TRUST_PROXY is on — so
 * it is exactly as trustworthy as that setting, and forged only when the
 * deployment exposes the port directly, where every IP-bearing feature is
 * already subject to the same caveat.
 *
 * Indexed because the point is to group by it: "which accounts share an IP" is a
 * GROUP BY over a window, and the Usage tab's own lookup filters on the column.
 */
function migration034(db: Database.Database) {
  addColumn(db, "usage", "clientIp", "TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_usage_client_ip ON usage(clientIp, ts)");
}

/**
 * Per-combo request and token rate limits.
 *
 * A published combo is a shared model, and one heavy user could saturate the
 * upstream accounts behind it for everyone. These are the ceilings that stop
 * that, set per combo so a cheap bulk model and a scarce premium one can be
 * governed differently.
 *
 * Both default to 0 = "no combo-specific limit", which means the platform's
 * general default applies (the per-key RPM every self-service key is created
 * with). A positive value overrides that for this combo. RPM is counted per
 * combo per API key so two apps do not share one budget; TPM is counted per
 * combo across all callers, because tokens are the shared upstream resource the
 * limit exists to protect.
 */
function migration035(db: Database.Database) {
  addColumn(db, "combo_catalog", "rpmLimit", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "combo_catalog", "tpmLimit", "INTEGER NOT NULL DEFAULT 0");
}

/**
 * One-hour prompt-cache writes, and the conversation pins that keep them warm.
 *
 * Anthropic bills an hour-long cache write at twice the input price, not the
 * 1.25x of its five-minute cache, so the hour part of `cacheWriteTokens` has to
 * be stored apart to price a row correctly — see `migration010` and
 * `costMicros`. Every other provider writes 0 here, as do rows from before.
 *
 * `affinity_pins` persists the routing affinity for conversations that named
 * themselves with an explicit `prompt_cache_key`: an in-memory pin dies on
 * restart (or a PM2 reload) mid-conversation, and the next turn lands on
 * another account and re-pays the write. Keys the router inferred from the
 * prefix are not stored — there are too many, and an agent usually supplies a
 * key anyway.
 *
 * `usage(combo, ts)` serves the combo activity window, which scans the whole
 * usage table per dashboard refresh and had no index on `combo`.
 */
function migration036(db: Database.Database) {
  addColumn(db, "usage", "cacheWrite1hTokens", "INTEGER NOT NULL DEFAULT 0");
  db.exec(`
    CREATE TABLE IF NOT EXISTS affinity_pins (
      key TEXT PRIMARY KEY,
      connectionId TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_affinity_pins_at ON affinity_pins(at);
    CREATE INDEX IF NOT EXISTS idx_usage_combo_ts ON usage(combo, ts);
  `);
}

/**
 * Gift codes: a redeemable secret that grants either wallet credit or a block of
 * extra free-model tokens when a user redeems it.
 *
 * A gift code is minted by the operator and handed out (a promo, a support
 * apology, a launch giveaway). Two reward kinds, because the two things a user
 * can be given are not the same currency:
 *
 *  - `credit` grants wallet balance, through the ordinary ledger (`adjustWallet`,
 *    type `topup`), so it spends exactly like a top-up on any paid model.
 *  - `tokens` grants free-model tokens. These are *not* wallet money — they
 *    extend the account's free-model allowance — so they are tracked on the code
 *    row and summed per user, and the gateway adds that sum to the operator's
 *    own free-token limit when it checks the budget. No ledger row: they are not
 *    dollars, and mixing them into `credit_transactions` would corrupt spend.
 *
 * `maxRedemptions` caps how many accounts may redeem one code (a batch giveaway);
 * 0 means unlimited. `redeemedCount` tracks it. `expiresAt` (ISO) ends the code
 * on a date; null means no expiry, distinct from an empty string. `enabled`
 * lets the operator switch a code off without deleting its redemption history.
 * `gift_redemptions` is the per-user ledger: (codeId, userId) is unique, so a
 * single account can never redeem the same code twice, and it records what was
 * granted at the moment of redemption — a code later edited does not rewrite
 * history.
 *
 * `users.giftTokensGranted` (a denormalised running total) lets the budget check
 * read an account's gift tokens with no join; the redemptions table stays the
 * audit source and a redeemer may be re-summed from it if they ever disagree.
 */
function migration027(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gift_codes (
      code TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('credit','tokens')),
      creditMicros INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      maxRedemptions INTEGER NOT NULL DEFAULT 0,
      redeemedCount INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      expiresAt TEXT,
      createdAt TEXT NOT NULL,
      createdBy TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gift_codes_created ON gift_codes(createdAt);

    CREATE TABLE IF NOT EXISTS gift_redemptions (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      userId TEXT NOT NULL,
      kind TEXT NOT NULL,
      creditMicros INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
      redeemedAt TEXT NOT NULL,
      UNIQUE(code, userId)
    );
    CREATE INDEX IF NOT EXISTS idx_gift_redemptions_code ON gift_redemptions(code);
    CREATE INDEX IF NOT EXISTS idx_gift_redemptions_user ON gift_redemptions(userId, redeemedAt);
  `);
  // A running total of gift tokens per account, read by the free-model budget
  // check without a join. 0 for every existing account, so nothing changes until
  // a code is redeemed.
  addColumn(db, "users", "giftTokensGranted", "INTEGER NOT NULL DEFAULT 0");
}

/**
 * Overwrite each usage row's `costMicros` with the amount actually debited for it
 * (ledger ref `usage:<id>:<combo>`), and re-derive `uncachedCostMicros` from that
 * settled figure so cache-saved stays consistent. Rows with no debit are left
 * alone. Exported so a test can run it against seeded data; idempotent.
 */
export function realignUsageCostFromLedger(db: Database.Database): void {
  db.exec(`
    UPDATE usage
    SET costMicros = (
          SELECT -ct.amountMicros FROM credit_transactions ct
          WHERE ct.type = 'debit' AND ct.ref LIKE 'usage:' || usage.id || ':%'
          ORDER BY ct.createdAt DESC LIMIT 1
        ),
        uncachedCostMicros = (
          SELECT CAST(
            -ct.amountMicros
            -- Same ratio derivation as cost + uncached share the same formula:
            -- uncached = cost * (p + cr + cw + c*rOut) / (p + cr*rRead + cw*rWrite + c*rOut)
            * (
                usage.promptTokens + usage.cacheReadTokens + usage.cacheWriteTokens
                + usage.completionTokens * COALESCE(
                    (SELECT 1.0 * c.priceOutputPerMTokensMicros / c.priceInputPerMTokensMicros
                     FROM combo_catalog c WHERE c.comboName = usage.combo), 1.0)
              )
            * 1.0
            / NULLIF(
                usage.promptTokens
                + usage.cacheReadTokens * COALESCE(
                    (SELECT 1.0 * c.priceCacheReadPerMTokensMicros / c.priceInputPerMTokensMicros
                     FROM combo_catalog c WHERE c.comboName = usage.combo), 0.1)
                + usage.cacheWriteTokens * COALESCE(
                    (SELECT 1.0 * c.priceCacheWritePerMTokensMicros / c.priceInputPerMTokensMicros
                     FROM combo_catalog c WHERE c.comboName = usage.combo), 1.25)
                + usage.completionTokens * COALESCE(
                    (SELECT 1.0 * c.priceOutputPerMTokensMicros / c.priceInputPerMTokensMicros
                     FROM combo_catalog c WHERE c.comboName = usage.combo), 1.0),
              0)
          AS INTEGER)
          FROM credit_transactions ct
          WHERE ct.type = 'debit' AND ct.ref LIKE 'usage:' || usage.id || ':%'
          ORDER BY ct.createdAt DESC LIMIT 1
        )
    WHERE EXISTS (
      SELECT 1 FROM credit_transactions ct
      WHERE ct.type = 'debit' AND ct.ref LIKE 'usage:' || usage.id || ':%'
    )
  `);
}

function migration011(db: Database.Database) {
  addColumn(db, "combos", "stats", "TEXT");
}

/**
 * Per-model relative cost for the "cheapest" combo strategy.
 *
 * A JSON array index-aligned with `models`, holding an operator-assigned cost
 * per member (its input price, or a blend). Only the *order* of members is
 * derived from it — the cheapest healthy model answers, a failure climbs to the
 * next-cheapest — so this never touches billing, which stays with the catalogue.
 *
 * Nullable: NULL means "no costs set", and every combo written before this
 * migration keeps routing by its strategy exactly as it did.
 *
 * The `STRATEGY` CHECK constraint has to grow to admit `cheapest`, and SQLite
 * cannot alter a constraint in place, so this rebuilds the table — the same way
 * migration002 did when `weighted` was added. A stricter CHECK would otherwise
 * reject every `cheapest` combo at insert time with a bare constraint error.
 */
function migration020(db: Database.Database) {
  const comboSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='combos'")
    .get() as { sql: string } | undefined;

  // A brand-new install already created the table with `cheapest` and `costs`
  // (see migration001's CREATE), so there is nothing to rebuild.
  if (comboSql?.sql.includes("'cheapest'")) return;

  const hasCosts = (db.prepare("PRAGMA table_info(combos)").all() as Array<{ name: string }>).some(
    (c) => c.name === "costs"
  );
  // `stats` was added by migration011 and every combo row carries it; a rebuild
  // that dropped it would break the very createCombo that follows.
  const hasStats = (db.prepare("PRAGMA table_info(combos)").all() as Array<{ name: string }>).some(
    (c) => c.name === "stats"
  );

  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`
    CREATE TABLE combos_new (
      name TEXT PRIMARY KEY,
      strategy TEXT NOT NULL CHECK(strategy IN ('fallback','round-robin','fusion','weighted','cheapest')),
      models TEXT NOT NULL,
      judgeModel TEXT,
      stickyLimit INTEGER DEFAULT 1,
      tuning TEXT,
      weights TEXT,
      costs TEXT,
      description TEXT,
      stats TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    INSERT INTO combos_new (name, strategy, models, judgeModel, stickyLimit, tuning, weights, costs, description, stats, createdAt, updatedAt)
      SELECT name, strategy, models, judgeModel, stickyLimit, tuning, weights,
        ${hasCosts ? "costs" : "NULL"}, description, ${hasStats ? "stats" : "NULL"}, createdAt, updatedAt FROM combos;
    DROP TABLE combos;
    ALTER TABLE combos_new RENAME TO combos;
  `);
  db.exec("PRAGMA foreign_keys = ON");
}

/**
 * Prompt-cache token accounting on the usage log.
 *
 * Providers report cache hits/writes *apart* from the prompt count — Anthropic's
 * `input_tokens` already excludes them, OpenAI nests `cached_tokens` under
 * `prompt_tokens_details`, Gemini has `cachedContentTokenCount` — so folding
 * them into `promptTokens` would both double-count and hide the saving. They get
 * their own columns, defaulting to 0 for every row written before caching was
 * tracked.
 */
function migration010(db: Database.Database) {
  addColumn(db, "usage", "cacheReadTokens", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "usage", "cacheWriteTokens", "INTEGER NOT NULL DEFAULT 0");
}

/**
 * Opaque conversation state that has to survive a restart.
 *
 * Two providers will not accept a replayed turn without it, and neither value
 * can be reconstructed, so losing the cache is not a degraded reply — it is a
 * hard 400 on the *next* turn, which an agent experiences as the model
 * re-calling the same tool forever:
 *
 *  - Gemini 3.x attaches a `thoughtSignature` to every `functionCall` and
 *    rejects a replay that lost it. An OpenAI-shaped client has nowhere to carry
 *    it, so it is cached against the call id brouter minted.
 *  - xAI's Responses backend expects the `reasoning` items of the previous turn
 *    to be replayed alongside the tool results.
 *
 * This table replaces the in-process Map that held the Gemini signatures. The
 * Map was correct on a laptop and wrong on a server: every `systemctl restart`
 * emptied it, so any agent mid-conversation at deploy time had its next turn
 * rejected. Keeping the value in the database makes the state outlive the
 * process, which is what the provider's contract actually requires of a relay.
 *
 * `kind` separates the two families so one table serves both; `key` is whatever
 * they are looked up by. Expiry is stored rather than implied, so the sweep does
 * not have to know either family's TTL.
 */
function migration009(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS replay_state (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      expiresAt INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (kind, key)
    );
    CREATE INDEX IF NOT EXISTS idx_replay_state_expiry ON replay_state(expiresAt);
  `);
}

/** Add a column only if it is missing — keeps migrations idempotent. */
function addColumn(db: Database.Database, table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * A prefix for the models of a self-hosted endpoint.
 *
 * Model ids are addressed `prefix/model-id`, and the prefix came from the
 * registry alias — which is `custom` for *every* compatible endpoint. Two
 * gateways that both serve `deepseek-v4.1-flash` therefore produced the same
 * address twice, and a combo or a client key naming it could not say which
 * server was meant. The column gives each endpoint a prefix of its own.
 *
 * Empty means "use the registry alias", which is what every row written before
 * this migration does, so existing combos keep resolving exactly as they did.
 */
function migration007(db: Database.Database) {
  addColumn(db, "connections", "modelPrefix", "TEXT NOT NULL DEFAULT ''");
}

/**
 * Per-connection request pacing, stored as a JSON blob.
 *
 * Nullable on purpose: NULL means "use the default for this connection's auth
 * category" (see resolvePacing), which is what every row written before this
 * migration gets — so account-login connections start out gated and API-key
 * ones unthrottled without anyone touching them.
 */
function migration008(db: Database.Database) {
  addColumn(db, "connections", "pacing", "TEXT");
}

/**
 * A user-chosen name for a self-hosted endpoint.
 *
 * Every "openai-compatible" connection is one registry entry, so the provider
 * picker, the connections grid and the combo builder all called them the same
 * thing — "OpenAI-compatible" — and the only way to tell MiniMax from NVIDIA
 * was to read the URL. The endpoint's name is a property of the *server*, not of
 * the key: two keys against one gateway are one endpoint with a name, which is
 * why this lives on the connection rather than replacing its label.
 *
 * Empty means "no name given", and every read falls back to the registry's
 * display name, so rows written before this column existed keep rendering.
 */
function migration006(db: Database.Database) {
  addColumn(db, "connections", "endpointName", "TEXT NOT NULL DEFAULT ''");
}

function migration005(db: Database.Database) {
  // Per-key policy: optional expiry, model/combo scoping, and usage caps. All
  // nullable/empty by default so every existing key keeps working unchanged —
  // no expiry, no scope, no limit. `allowedModels`/`allowedCombos` are JSON
  // arrays; `tokensUsed` accumulates alongside the existing `requestCount`.
  addColumn(db, "api_keys", "expiresAt", "TEXT");
  addColumn(db, "api_keys", "allowedModels", "TEXT NOT NULL DEFAULT '[]'");
  addColumn(db, "api_keys", "allowedCombos", "TEXT NOT NULL DEFAULT '[]'");
  addColumn(db, "api_keys", "requestLimit", "INTEGER");
  addColumn(db, "api_keys", "tokenLimit", "INTEGER");
  addColumn(db, "api_keys", "tokensUsed", "INTEGER NOT NULL DEFAULT 0");
}

function migration004(db: Database.Database) {
  // Attribute each request to the client API key that made it. Nullable because
  // existing rows have no answer and internal calls have no client key.
  addColumn(db, "usage", "apiKeyId", "TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_usage_apikey ON usage(apiKeyId)");
}

function migration003(db: Database.Database) {
  // Per-connection endpoint override, so one self-hosted provider entry can
  // serve many different local servers (Ollama, vLLM, LM Studio, LiteLLM).
  // Empty string means "use the registry baseUrl".
  addColumn(db, "connections", "baseUrl", "TEXT NOT NULL DEFAULT ''");
}

function migration002(db: Database.Database) {
  // Connections: load balancing + per-connection models + telemetry
  addColumn(db, "connections", "weight", "INTEGER NOT NULL DEFAULT 1");
  addColumn(db, "connections", "priority", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "connections", "models", "TEXT NOT NULL DEFAULT '[]'");
  addColumn(db, "connections", "stats", "TEXT NOT NULL DEFAULT '{}'");

  // Combos: weighted strategy + description
  addColumn(db, "combos", "weights", "TEXT");
  addColumn(db, "combos", "description", "TEXT");

  // API keys: usability + tracking
  addColumn(db, "api_keys", "keyPreview", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "api_keys", "lastUsedAt", "TEXT");
  addColumn(db, "api_keys", "requestCount", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "api_keys", "enabled", "INTEGER NOT NULL DEFAULT 1");

  // Usage: keep the failure reason for debugging
  addColumn(db, "usage", "error", "TEXT");

  // Settings key/value store
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
  `);

  // The combos CHECK constraint predates the "weighted" strategy. SQLite cannot
  // alter a constraint in place, so rebuild the table when the old one is present.
  const comboSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='combos'")
    .get() as { sql: string } | undefined;

  if (comboSql?.sql.includes("'fusion'") && !comboSql.sql.includes("'weighted'")) {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`
      CREATE TABLE combos_new (
        name TEXT PRIMARY KEY,
        strategy TEXT NOT NULL CHECK(strategy IN ('fallback','round-robin','fusion','weighted','cheapest')),
        models TEXT NOT NULL,
        judgeModel TEXT,
        stickyLimit INTEGER DEFAULT 1,
        tuning TEXT,
        weights TEXT,
        costs TEXT,
        description TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      INSERT INTO combos_new (name, strategy, models, judgeModel, stickyLimit, tuning, weights, description, createdAt, updatedAt)
        SELECT name, strategy, models, judgeModel, stickyLimit, tuning, weights, description, createdAt, updatedAt FROM combos;
      DROP TABLE combos;
      ALTER TABLE combos_new RENAME TO combos;
    `);
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function migration001(db: Database.Database) {
  db.exec(`
    -- Proxies (outbound proxy configuration)
    CREATE TABLE IF NOT EXISTS proxies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('http','https','socks5')),
      noProxy TEXT NOT NULL DEFAULT '',
      isActive INTEGER NOT NULL DEFAULT 1,
      strictProxy INTEGER NOT NULL DEFAULT 1,
      testStatus TEXT NOT NULL DEFAULT 'unknown' CHECK(testStatus IN ('unknown','ok','fail')),
      lastTestedAt TEXT,
      lastEgressIp TEXT,
      lastError TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    -- Connections (provider credentials + proxy assignment)
    CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      label TEXT NOT NULL,
      authType TEXT NOT NULL CHECK(authType IN ('apikey','oauth')),
      credentials TEXT NOT NULL,
      proxyIds TEXT NOT NULL DEFAULT '[]',
      proxyStrategy TEXT NOT NULL DEFAULT 'none' CHECK(proxyStrategy IN ('none','round-robin','random')),
      enabled INTEGER NOT NULL DEFAULT 1,
      cooldownUntil TEXT,
      lastError TEXT,
      weight INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 0,
      models TEXT NOT NULL DEFAULT '[]',
      stats TEXT NOT NULL DEFAULT '{}',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    -- Combos (model groups with strategies)
    CREATE TABLE IF NOT EXISTS combos (
      name TEXT PRIMARY KEY,
      strategy TEXT NOT NULL CHECK(strategy IN ('fallback','round-robin','fusion','weighted','cheapest')),
      models TEXT NOT NULL,
      judgeModel TEXT,
      stickyLimit INTEGER DEFAULT 1,
      tuning TEXT,
      weights TEXT,
      costs TEXT,
      description TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    -- API keys (client authentication)
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      keyHash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      keyPreview TEXT NOT NULL DEFAULT '',
      lastUsedAt TEXT,
      requestCount INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL
    );

    -- Usage logs
    CREATE TABLE IF NOT EXISTS usage (
      id TEXT PRIMARY KEY,
      ts TEXT NOT NULL,
      combo TEXT,
      model TEXT NOT NULL,
      provider TEXT NOT NULL,
      connectionId TEXT NOT NULL,
      proxyId TEXT,
      status INTEGER NOT NULL,
      latencyMs INTEGER NOT NULL,
      promptTokens INTEGER NOT NULL DEFAULT 0,
      completionTokens INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      apiKeyId TEXT
    );

    -- Settings (key/value)
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts);
    CREATE INDEX IF NOT EXISTS idx_usage_provider ON usage(provider);
    CREATE INDEX IF NOT EXISTS idx_usage_connection ON usage(connectionId);
    CREATE INDEX IF NOT EXISTS idx_usage_apikey ON usage(apiKeyId);
  `);
}

/**
 * Outbound broadcast queue, so a send larger than the relay's daily allowance
 * can be spread across days instead of failing part-way through.
 *
 * A transactional provider like Brevo allows a few hundred messages a day on
 * its free tier. A broadcast to more accounts than that used to run the loop
 * through every address; the relay accepted the first N and then started
 * rejecting with a quota error, and the admin saw a long list of failures with
 * no way to resume. The queue turns the broadcast into *rows*: one per
 * recipient, each with a state, so the run is resumable, observable, and can be
 * paced against whatever allowance is left today.
 *
 *  - `state` is `pending` → `sent` | `failed`. A `pending` row is what the
 *    drainer will attempt; anything else is final and never resent, so a retry
 *    of the same broadcast cannot double-mail someone.
 *  - `batchId` groups the rows of one admin send, so the dashboard can report
 *    "120 of 340 sent, 220 waiting for tomorrow's allowance" for one broadcast.
 *  - The rendered bodies are stored once per *batch* (`broadcast_batches`), not
 *    per row: the body is identical for every recipient, and a 2 KB template
 *    times 5,000 users is not a payload SQLite should carry 5,000 times.
 *  - `quotaDay` on a batch records the local date the batch was started, for
 *    reporting; the allowance itself is counted from `sent_at` on the queue
 *    rows, so it survives a restart and does not depend on clock skew between
 *    the counter and the rows.
 */
function migration037(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS broadcast_batches (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      html TEXT NOT NULL,
      text TEXT NOT NULL,
      total INTEGER NOT NULL,
      createdBy TEXT,
      createdAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS broadcast_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batchId TEXT NOT NULL,
      email TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      lastError TEXT,
      nextAttemptAt TEXT,
      sentAt TEXT,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (batchId) REFERENCES broadcast_batches(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_broadcast_queue_state ON broadcast_queue(state);
    CREATE INDEX IF NOT EXISTS idx_broadcast_queue_batch ON broadcast_queue(batchId);
    CREATE INDEX IF NOT EXISTS idx_broadcast_queue_sentAt ON broadcast_queue(sentAt);
  `);
}

/**
 * Request headers a compatible endpoint's server requires.
 *
 * A JSON object of header names to values, stored per connection but describing
 * the endpoint: every key on a URL shares it, the same way `endpointName` and
 * `modelPrefix` are shared. Its reason to exist is the relay that refuses any
 * caller it cannot identify as a named coding agent — a server-side gate with
 * nothing protocol-shaped to translate, so the operator states the identity.
 *
 * Default `'{}'` rather than `''`, matching `models` (`'[]'`) and `stats`
 * (`'{}'`): every JSON column holds a parseable literal, so a reader never has to
 * know which empty spelling a row predates.
 */
function migration038(db: Database.Database) {
  addColumn(db, "connections", "headers", "TEXT NOT NULL DEFAULT '{}'");
}

/**
 * A canonical form of each account's email, so one mailbox cannot register many
 * accounts through `+tag` sub-addressing or (for Gmail) dotted aliases.
 *
 * `email` is stored exactly as the person typed it — mail must keep reaching
 * them. The comparison key lives beside it and is null for an account with no
 * email (OAuth-only) or one created before this migration, whose email the
 * portal backfills lazily (see `backfillCanonicalEmails`). A partial UNIQUE
 * index on a non-null key would be the strongest guard, but SQLite cannot add a
 * UNIQUE index to a table with a NULL-tolerant column that already holds
 * duplicates; the register path checks canonical equality instead, and the
 * index below merely speeds that lookup.
 */
function migration039(db: Database.Database) {
  addColumn(db, "users", "emailCanonical", "TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_users_email_canonical ON users(emailCanonical)"
  );
  // Existing rows get their key computed by the store layer on open, which has
  // the canonicaliser; doing it in TypeScript keeps one implementation of the
  // rule rather than a SQL approximation that could drift from it.
}

/**
 * Whether the database has been opened, without opening it.
 *
 * The replay cache is consulted from the translate layer, which tests exercise
 * directly and without a database. Calling `getDb()` from there would create a
 * real database file as a side effect of a pure translation test, so the cache
 * checks first and falls back to memory-only when nothing is open. In the server
 * this is always true: `start()` opens the database before it listens.
 */
export function isDbOpen(): boolean {
  return db !== null;
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
    // Statements belong to the handle that built them; keep none across a close.
    clearStatementCache();
  }
}
