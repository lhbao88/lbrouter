/* brouter developer portal — vanilla JS SPA */

const TOKEN_KEY = "brouter_portal_token";

/**
 * Read the saved session token, from wherever it was stored.
 *
 * "Remember me" decides the store: localStorage survives a browser restart,
 * sessionStorage is cleared when the tab closes. On boot we don't know which was
 * used, so check both — persistent first.
 */
function readStoredToken() {
  try { return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || ""; }
  catch { return ""; }
}

/** Save the token in the chosen store, clearing the other so only one copy lives. */
function storeToken(token, remember) {
  try {
    (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, token);
    (remember ? sessionStorage : localStorage).removeItem(TOKEN_KEY);
  } catch { /* storage denied (private mode) — the in-memory token still works */ }
}

/** Forget the token in both stores. */
function clearStoredToken() {
  try { localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(TOKEN_KEY); }
  catch { /* ignore */ }
}

// ── Colour scheme ─────────────────────────────────────────────────────────
/*
 * Light, dark, or whatever the machine asks for — the same preference the admin
 * dashboard keeps, under the same key, so the two surfaces do not disagree
 * about how the product looks.
 *
 * Stored as a *preference* rather than a resolved colour, because "system" has
 * to keep following the desktop. `index.html` resolves it inline before the
 * first paint (this file loads at the end of the body, which would be a frame
 * too late); everything here re-applies and persists.
 */
const THEME_KEY = "brouter_theme";
const THEME_MODES = ["system", "light", "dark"];
const THEME_ICON = { system: "◐", light: "☀", dark: "☾" };

function themePreference() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return THEME_MODES.includes(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

function systemTheme() {
  return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** Resolve the preference and put it on <html>, where the stylesheet reads it. */
function applyTheme(preference) {
  document.documentElement.dataset.theme = preference === "system" ? systemTheme() : preference;
  for (const id of ["themeToggle", "landingThemeToggle"]) {
    const button = document.getElementById(id);
    if (!button) continue;
    button.textContent = THEME_ICON[preference];
    button.title = `Theme: ${preference} — click for the next one`;
    button.setAttribute("aria-label", button.title);
  }
}

function cycleTheme() {
  const next = THEME_MODES[(THEME_MODES.indexOf(themePreference()) + 1) % THEME_MODES.length];
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* Storage is full or denied; the choice lasts for this page only. */
  }
  applyTheme(next);
}
window.cycleTheme = cycleTheme;

// Follow the desktop for as long as the preference is `system`.
matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
  if (themePreference() === "system") applyTheme("system");
});

applyTheme(themePreference());

/**
 * Localisation. I18N translates the DOM in place (see public/i18n.js); here we
 * boot it and keep the account's stored language in step. A signed-in user's
 * choice is saved on the server (PATCH /me) so it follows them to any device;
 * the local choice still applies instantly, before any request returns.
 */
if (window.I18N) {
  I18N.init();
  // Push a toggle to the account, if signed in. Fire-and-forget: a failed save
  // must not undo the local switch the user just made.
  I18N.onChange((lang) => {
    if (state.token) api("PATCH", "/me", { locale: lang }).catch(() => {});
  });
}

const state = {
  token: readStoredToken(),
  me: null,
  meta: null,
  keys: [],
  catalog: [],
  wallet: null,
  usage: null,
  authMode: "login", // "login" | "register"
  // A referral code captured from the /#ref= link, replayed at register.
  pendingReferral: "",
  // Online top-up options (GET /payments/providers); null until loaded.
  payments: null,
};

// ── API ──────────────────────────────────────────────────────────────────

async function api(method, path, body, auth = true) {
  const headers = {};
  if (auth && state.token) headers.Authorization = `Bearer ${state.token}`;
  if (body) headers["Content-Type"] = "application/json";

  const res = await fetch(`/api/portal${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  if (res.status === 401 && auth) {
    clearStoredToken();
    state.token = "";
    showAuth();
    throw new Error("Session expired — sign in again.");
  }

  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    // Carry structured flags the caller may branch on (e.g. an unverified login
    // that should open the code screen instead of showing an error).
    if (data && typeof data === "object") Object.assign(err, data);
    throw err;
  }
  return data;
}

// The base URL for client requests comes from the portal meta endpoint (no
// admin auth needed) — falls back to the current origin.
async function loadMeta() {
  try {
    state.meta = await api("GET", "/meta", null, false);
  } catch {
    /* fall back to origin below */
  }
  if (!state.meta) state.meta = { baseUrl: `${location.origin}/v1` };
  updateAsideCode();
  applyBrand();
  renderFreeAllowance();
  renderEarnTokens();
}

/**
 * Advertise the rewarded-task ("earn free tokens") feature on the landing,
 * but only when the operator has turned it on — otherwise the section stays
 * hidden rather than dangling a dead promise. The flag comes from /meta.
 */
function renderEarnTokens() {
  const section = document.getElementById("earnTokens");
  if (!section) return;
  section.hidden = !state.meta?.rewardsEnabled;
}

/**
 * Advertise the operator's free-model token allowance on the landing page.
 *
 * The budget comes from the admin setting via /meta. When it is off (unlimited
 * is "0", so no budget), the section stays hidden rather than promising a free
 * tier that does not exist. A number is formatted compactly ("500k", "1M") so
 * the headline reads at a glance.
 */
function renderFreeAllowance() {
  const section = document.getElementById("freeAllowance");
  if (!section) return;
  const ft = state.meta?.freeTokens;
  if (!ft || !(ft.limit > 0)) {
    section.hidden = true;
    return;
  }
  const per = ft.period === "daily" ? "a day" : ft.period === "monthly" ? "a month" : "for life";
  document.getElementById("freeAllowanceTitle").textContent =
    `${compactTokens(ft.limit)} free tokens ${per}`;
  document.getElementById("freeAllowanceSub").textContent =
    "Use any free model on the gateway, on the house. No card, no subscription — mint a key and start in a minute.";
  section.hidden = false;
}

/** 500000 → "500k", 1500000 → "1.5M", 250 → "250". */
function compactTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v % 1_000_000 ? 1 : 0)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v % 1_000 ? 1 : 0)}k`;
  return String(v);
}

/**
 * Fill the sign-in aside's sample curl with the real base URL, so a signed-out
 * visitor sees the actual domain rather than the "https://…" placeholder. Uses
 * the same deepseek-v4.1-flash example model as the placeholder.
 */
function updateAsideCode() {
  const base = state.meta?.baseUrl || `${location.origin}/v1`;
  const aside = document.getElementById("asideCode");
  if (aside) {
    aside.textContent =
      `curl ${base}/chat/completions \\\n` +
      `  -H "Authorization: Bearer br_…" \\\n` +
      `  -d '{"model":"deepseek-v4.1-flash","messages":[…]}'`;
  }
  const landing = document.getElementById("landingCode");
  if (landing) {
    landing.textContent =
      `curl ${base}/chat/completions \\\n` +
      `  -H "Authorization: Bearer br_…" \\\n` +
      `  -d '{"model":"deepseek-v4.1-flash",\n` +
      `       "messages":[{"role":"user",\n` +
      `                    "content":"Hello"}]}'`;
  }
}

/** Put the operator's brand name into the landing chrome and page title. */
function applyBrand() {
  const brand = state.meta?.brandName;
  if (!brand) return;
  document.title = `${brand} — one endpoint, every model`;
  const set = (id) => { const el = document.getElementById(id); if (el) el.textContent = brand; };
  set("landingBrand");
  set("landingFootBrand");
  set("landingFootBrand2");
}

// ── Utilities ──────────────────────────────────────────────────────────────

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
};
function esc(s) {
  return String(s ?? "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
}
function usd(n) {
  return `$${Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * A per-million-token price, with enough precision to be truthful.
 *
 * A cache-read rate is routinely a fraction of a cent — $0.005/M against an
 * input price of $0.05/M — and `usd()`'s two decimals round that to $0.01, which
 * is double what the user is actually charged. Money totals keep the fixed two
 * decimals; unit rates get as many as they need, capped so the row stays even.
 */
/**
 * A spend total, which may legitimately be a fraction of a cent.
 *
 * `usd()` rounds to two decimals, and a period whose real spend is $0.000091
 * renders as "$0.00" — technically rounded, but it tells the user nothing was
 * charged when something was. Below a cent, the leading digits are shown
 * instead, with a "<$0.01" floor only when the amount is too small to print.
 */
function spendUsd(n) {
  const v = Number(n || 0);
  if (v === 0) return "$0.00";
  if (v >= 0.01) return usd(v);
  const s = v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  return s === "0.00" ? "<$0.01" : `$${s}`;
}

function priceUsd(n) {
  const v = Number(n || 0);
  if (v === 0) return "$0";
  /**
   * Two decimals at minimum — a cent is the smallest unit a reader expects to
   * see — and up to six, so a sub-cent cache rate is shown as the amount
   * actually charged ($0.0625) instead of a rounded one ($0.063). Capping at
   * three digits was itself a bug: it rounded a real rate and made the card
   * disagree with the bill.
   */
  return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}
function num(n) {
  return Number(n || 0).toLocaleString();
}
function relTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString();
}

function toast(message, isError = false) {
  const t = el("div", `toast${isError ? " error" : ""}`, esc(message));
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), 4200);
}

/**
 * The period label for a metric: the window a figure covers.
 *
 * Every number the portal shows is "over some period", and leaving that
 * implicit is what let Overview report lifetime spend while Usage reported a
 * week, with the two reading as contradictory. A period is passed as a string
 * here so the caller must decide what it is.
 */
function metricPeriod(hours) {
  if (hours === 24) return "24h";
  if (hours === 24 * 7) return "7d";
  if (hours === 24 * 30) return "30d";
  if (hours % 24 === 0) return `${hours / 24}d`;
  return `${hours}h`;
}

/**
 * A delta against the previous period of the same length.
 *
 * `tone` decides the colour, and is passed rather than inferred: more requests
 * is neither good nor bad, more spend is bad, more successful requests is good.
 * The component cannot know which, and guessing would put a comforting green on
 * a rising bill.
 */
function deltaHtml(current, previous, { tone = "neutral", asCurrency = false } = {}) {
  if (!previous) {
    // No baseline means no comparison. Saying "0%" here would imply the previous
    // period was measured and matched, which is a different claim.
    return current ? `<span class="metric-delta flat">New</span>` : "";
  }
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return `<span class="metric-delta flat">No change</span>`;
  const arrow = pct > 0 ? "▲" : "▼";
  const cls = tone === "neutral" ? "flat" : (pct > 0) === (tone === "up-is-good") ? "up" : "down";
  const amount = asCurrency ? ` · ${usd(Math.abs(current - previous))}` : "";
  return `<span class="metric-delta ${cls}" title="vs the previous period">${arrow} ${Math.abs(pct)}%${esc(amount)}</span>`;
}

/**
 * One headline figure: label, value, period, optional delta and sparkline.
 *
 * Used on every tab so a number is always rendered the same way, with the same
 * parts in the same place.
 */
function metric({ label, value, period, sub, delta = "", spark = "", tone = "" }) {
  return `
    <div class="metric">
      <div class="metric-top">
        <span class="metric-label">${esc(label)}</span>
        ${period ? `<span class="metric-period">${esc(period)}</span>` : ""}
      </div>
      <div class="metric-value ${tone}">${value}</div>
      ${(sub || delta) ? `<div class="metric-foot">${sub ? `<span class="metric-sub">${sub}</span>` : ""}${delta}</div>` : ""}
      ${spark ? `<div class="metric-spark">${spark}</div>` : ""}
    </div>`;
}

/**
 * A per-day bar series.
 *
 * Bars, not a line: each value is a count in a day-sized bucket, and a line
 * would draw a slope between Monday and Tuesday as though traffic had ramped
 * continuously. A non-zero day always gets a visible bar so a single request
 * does not render as nothing.
 */
function sparkline(points, { amountOf = (p) => p.requests, failOf = (p) => p.failures, label = "Per day" } = {}) {
  if (!points || !points.length) return "";
  const max = Math.max(...points.map(amountOf), 1);
  const bars = points
    .map((p) => {
      const v = amountOf(p);
      const fails = failOf(p) || 0;
      // Height is a percentage of the tallest day, with a 6% floor for any
      // non-zero value so "1 request" is not a sub-pixel sliver.
      const h = v === 0 ? 0 : Math.max(6, (v / max) * 100);
      const cls = v === 0 ? "" : fails > 0 && fails / v >= 0.5 ? "has-value is-fail" : "has-value";
      const title = `${p.day}: ${num(v)}${fails ? ` · ${num(fails)} failed` : ""}`;
      return `<span class="bar ${cls}" style="height:${h.toFixed(1)}%" title="${esc(title)}"></span>`;
    })
    .join("");
  return `<div class="sparkline" role="img" aria-label="${esc(label)}">${bars}</div>`;
}

/** The shape of the page about to load, so the wait is not a blank panel. */
function skeleton({ cards = 3, tall = true } = {}) {
  const cardBlocks = Array.from({ length: cards }, () => `<div class="skeleton"></div>`).join("");
  return `<div class="view-skeleton">${cards ? `<div class="grid grid-3">${cardBlocks}</div>` : ""}${tall ? `<div class="skeleton tall"></div>` : ""}</div>`;
}

/**
 * A failed load, with a way out.
 *
 * The raw server message is kept but demoted: it is useful when the operator is
 * the one reading, and alarming noise when a customer is. The retry button
 * matters more than the text — most failures here are a transient network blip,
 * and "reload the page" is not an instruction a professional service gives.
 */
function errorState(err, retryView) {
  return `
    <div class="error-state">
      <h3>Could not load this page</h3>
      <p>${esc(err?.message || "The request failed.")}</p>
      <button class="btn btn-sm" onclick="renderView('${esc(retryView)}')">Try again</button>
    </div>`;
}

/**
 * A breakdown panel: one row per group, bar length proportional to its share of
 * the largest, with failures split off inside the bar.
 *
 * Ported from the admin dashboard's Combos tab so the two surfaces read as one
 * product rather than two apps that happen to share a palette.
 */
/*
 * `amountOf` rather than `valueOf`: every plain object already inherits a
 * `valueOf` from Object.prototype, so a destructuring default for that name
 * never applies — the inherited method wins and the call fails on the first
 * row. Any name that is not already on Object.prototype will do; this one
 * also reads more like what it is.
 */
function breakdown(title, rows, { labelOf = (r) => r.name, amountOf = (r) => r.requests, format = (v) => num(v) } = {}) {
  if (!rows || !rows.length) {
    return `<div class="breakdown"><h4>${esc(title)}</h4><div class="breakdown-empty">No activity in this period.</div></div>`;
  }
  const max = Math.max(...rows.map(amountOf), 1);
  const body = rows
    .slice(0, 8)
    .map((row) => {
      const v = amountOf(row);
      const fails = row.failures || 0;
      const width = (v / max) * 100;
      // Same bar, split: a mostly-failing group is obvious without reading the
      // numbers.
      const failWidth = v ? (fails / v) * width : 0;
      const name = labelOf(row) || "(none)";
      return `
        <div class="breakdown-row">
          <div class="breakdown-head">
            <span class="breakdown-name" title="${esc(name)}">${esc(name)}</span>
            <span class="breakdown-num">${esc(format(v))}${fails ? ` · ${num(fails)} fail` : ""}</span>
          </div>
          <div class="breakdown-bar">
            <i style="width:${Math.max(0, width - failWidth).toFixed(1)}%"></i>
            ${failWidth > 0 ? `<i class="fail" style="width:${failWidth.toFixed(1)}%"></i>` : ""}
          </div>
        </div>`;
    })
    .join("");
  return `<div class="breakdown"><h4>${esc(title)}</h4>${body}</div>`;
}

// ── Auth screen ──────────────────────────────────────────────────────────

const PROVIDER_ICONS = {
  google:
    '<svg viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1Z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23Z"/><path fill="#FBBC05" d="M5.84 14.1a6.6 6.6 0 0 1 0-4.2V7.06H2.18a11 11 0 0 0 0 9.88l3.66-2.84Z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84C6.71 7.3 9.14 5.38 12 5.38Z"/></svg>',
  github:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 1a11 11 0 0 0-3.48 21.44c.55.1.75-.24.75-.53v-1.86c-3.06.67-3.7-1.47-3.7-1.47-.5-1.28-1.23-1.62-1.23-1.62-1-.68.08-.67.08-.67 1.1.08 1.68 1.14 1.68 1.14.98 1.68 2.57 1.2 3.2.91.1-.71.38-1.2.7-1.47-2.44-.28-5.01-1.22-5.01-5.44 0-1.2.43-2.18 1.13-2.95-.11-.28-.49-1.4.11-2.92 0 0 .93-.3 3.05 1.13a10.6 10.6 0 0 1 5.56 0c2.12-1.43 3.04-1.13 3.04-1.13.6 1.52.22 2.64.11 2.92.7.77 1.13 1.75 1.13 2.95 0 4.23-2.58 5.16-5.03 5.43.4.34.75 1.01.75 2.04v3.03c0 .3.2.64.76.53A11 11 0 0 0 12 1Z"/></svg>',
};

function renderSocial() {
  const wrap = $("#socialButtons");
  wrap.innerHTML = "";
  const providers = (state.providers && state.providers.social) || [];
  if (providers.length === 0) {
    $("#socialDivider").hidden = true;
    return;
  }
  $("#socialDivider").hidden = false;
  for (const p of providers) {
    const b = el("button", "social-btn");
    b.type = "button";
    b.innerHTML = `${PROVIDER_ICONS[p] || ""}<span>Continue with ${p[0].toUpperCase() + p.slice(1)}</span>`;
    b.onclick = () => {
      // Carry a captured invite code into the OAuth flow, so a social sign-up is
      // credited and linked to its referrer exactly like the register form.
      const ref = state.pendingReferral ? `?ref=${encodeURIComponent(state.pendingReferral)}` : "";
      location.href = `/api/portal/oauth/${p}/start${ref}`;
    };
    wrap.appendChild(b);
  }
}

/** Whether the admin has closed new sign-ups, per the last /meta we loaded. */
function registrationEnabled() {
  return state.meta?.registrationEnabled !== false;
}

/** The operator's "sign-ups are closed" wording, or a sensible default. */
function signupClosedMessage() {
  return state.meta?.registrationDisabledMessage || "Registration is temporarily disabled. Please check back later.";
}

/**
 * Explain that registration is closed. Shown instead of the register form, or
 * from the server's refusal on the rare chance the flag changed mid-session.
 */
function showRegistrationClosed() {
  modal({
    title: "Sign-ups are closed",
    sub: signupClosedMessage(),
    fields: "",
    confirmLabel: "Sign in",
    info: true,
    onConfirm: async () => {
      closeModal();
      showAuth("login");
    },
  });
}

/**
 * Explain that sign-up is limited to a fixed set of email domains, naming them.
 * The operator sets the allow-list in admin settings; this turns the server's
 * refusal into a clear notice instead of a terse inline error.
 */
function showEmailDomainRestricted(domains) {
  const list = Array.isArray(domains) ? domains.filter(Boolean) : [];
  const chips = list.length
    ? `<ul class="modal-domain-list">${list.map((d) => `<li><code>@${esc(d)}</code></li>`).join("")}</ul>`
    : "";
  modal({
    title: "Use an accepted email address",
    sub: "Sign-ups are limited to specific email providers. Please register with one of these:",
    fields: chips || `<p class="modal-hint">Please use an accepted email provider.</p>`,
    confirmLabel: "Got it",
    info: true,
    icon: ICON_ALERT,
    tone: "warn",
    onConfirm: async () => {
      closeModal();
      $("#authEmail")?.focus();
    },
  });
}

function showAuth(mode) {
  $("#landing")?.classList.add("hidden");
  $("#auth").classList.remove("hidden");
  $("#app").classList.add("hidden");
  // With sign-ups closed, there is no register screen to show — say why instead.
  if (mode === "register" && !registrationEnabled()) {
    showAuth("login");
    showRegistrationClosed();
    return;
  }
  if (mode === "login" || mode === "register") setAuthMode(mode);
}
window.showAuth = showAuth;

/** Show the logged-out marketing landing, hiding the auth + app shells. */
function showLanding() {
  $("#app").classList.add("hidden");
  $("#auth").classList.add("hidden");
  const landing = $("#landing");
  if (!landing) { showAuth("login"); return; }
  landing.classList.remove("hidden");
  loadPricing();
  loadLandingMeta();
  startLandingMotion();
}
window.showLanding = showLanding;

/** Smooth-scroll to a landing section by id. */
window.scrollToSection = function (e, id) {
  e?.preventDefault?.();
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
};
// Kept as an alias: the pricing nav link used this name before the page grew
// other sections.
window.scrollToPricing = function (e) {
  e?.preventDefault?.();
  document.getElementById("pricing")?.scrollIntoView({ behavior: "smooth", block: "start" });
};

/**
 * The playground, from a signed-out visitor's point of view.
 *
 * There is nothing to show them — the playground posts through a session — so
 * the honest move is to say so and open sign-up, rather than bouncing them to a
 * sign-in screen they did not ask for.
 */
window.openPlaygroundDemo = function () {
  showAuth("register");
};

/** Fill the landing's pricing grid from the public /pricing endpoint. */
async function loadPricing() {
  const grid = document.getElementById("pricingGrid");
  if (!grid || grid.dataset.loaded) return;
  let entries = [];
  try { entries = await api("GET", "/pricing", null, false); } catch { /* leave empty */ }
  grid.dataset.loaded = "1";
  if (!entries.length) {
    grid.innerHTML = `<p class="muted">No models published yet — check back soon.</p>`;
    return;
  }
  grid.innerHTML = entries.map((c) => `
    <div class="price-card">
      <h3>${esc(c.title)} <span class="pill ${c.access}">${c.access}</span></h3>
      ${c.description ? `<p class="muted">${esc(c.description)}</p>` : ""}
      <div class="price-amount">${
        c.access === "paid"
          ? `${priceUsd(c.priceInputPerMTokensUsd)} <span class="muted" style="font-size:12px">/ M in</span> · ${priceUsd(c.priceOutputPerMTokensUsd)} <span class="muted" style="font-size:12px">/ M out</span>`
          : "Free"
      }</div>
    </div>`).join("");
}

// ── Landing motion ────────────────────────────────────────────────────────

/**
 * The landing's live bits: the provider marquee, the hero's counters and the
 * sparkline, all from data the gateway already publishes.
 *
 * Everything here is decoration on top of a page that works without it — if the
 * request fails, each piece simply stays absent rather than showing a hole.
 */
async function loadLandingMeta() {
  if (state.landingMetaLoaded) return;
  state.landingMetaLoaded = true;

  const providers = [
    "OpenAI", "Anthropic", "Google Gemini", "DeepSeek", "xAI", "Mistral",
    "Groq", "Cerebras", "OpenRouter", "Together", "Fireworks", "Qwen",
    "Moonshot", "Z.AI", "MiniMax", "NVIDIA", "SambaNova", "Nebius",
  ];
  const marquee = document.getElementById("providerMarquee");
  if (marquee) {
    // The strip is two identical halves and animates by -50%, so the seam is
    // invisible and the loop never jumps.
    const chips = providers
      .map((p) => `<span class="provider-chip"><span class="chip-dot"></span><b>${esc(p)}</b></span>`)
      .join("");
    marquee.innerHTML = `<div class="marquee-track">${chips}${chips}</div>`;
  }

  let pricing = [];
  try { pricing = await api("GET", "/pricing", null, false); } catch { /* leave empty */ }

  // The eyebrow's model count is the number the catalogue actually publishes,
  // not a marketing figure.
  const modelCount = document.getElementById("heroModels");
  if (modelCount) modelCount.textContent = pricing.length ? num(pricing.length) : "—";

  // A small spend sparkline in the hero card, drawn from the same generator the
  // signed-in pages use, over a plausible fortnight. It is illustrative — a
  // signed-out visitor has no usage of their own to plot — so it is seeded
  // deterministically rather than randomly, to avoid a new shape on every load.
  const spark = document.getElementById("heroSpark");
  if (spark) {
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const points = Array.from({ length: 14 }, (_, i) => ({
      day: `d${i}`,
      requests: Math.round(6 + rand() * 14),
      failures: 0,
    }));
    spark.innerHTML = sparkline(points, { amountOf: (p) => p.requests, failOf: () => 0, label: "Illustrative daily spend" });
  }

  /**
   * The stat band, entirely from the published catalogue.
   *
   * Every figure is one the gateway can back: how many models this deployment
   * publishes, and how they split by access. Deliberately *not* "requests
   * routed" or "developers" — a landing page that claims volume it cannot
   * substantiate is the opposite of credible to the audience this is for, and
   * an operator running this for their own team would have to delete it.
   *
   * `statProtocols` is the one structural constant: the three client surfaces
   * the gateway accepts.
   */
  const paid = pricing.filter((p) => p.access === "paid").length;
  const free = pricing.length - paid;
  setCounter("statModels", pricing.length);
  setCounter("statPaid", paid);
  setCounter("statFree", free);
  setCounter("statProtocols", 3);
  setLabel("statPaidLabel", "Paid model", paid);
  setLabel("statFreeLabel", "Free model", free);
}

/** Pluralise a stat label off its own count. */
function setLabel(id, singular, n) {
  const el = document.getElementById(id);
  if (el) el.textContent = n === 1 ? singular : `${singular}s`;
}

/** Write a counter's target; the count-up itself happens when it scrolls in. */
function setCounter(id, value) {
  const el = document.getElementById(id);
  if (el) el.dataset.count = String(value);
}

/**
 * Start the landing's motion: the node field, the pointer parallax, the
 * scroll-driven reveals and the count-ups.
 *
 * Guarded against running twice (returning to the landing from the app) and
 * focused on what the visitor is looking at — the animation loop stops when the
 * tab is hidden, and the canvas is not drawn at all if the element is missing.
 */
function startLandingMotion() {
  startNodeField();
  startHeroParallax();
  startScrollReveal();
  startNavScrollState();
}

/**
 * A field of drifting nodes with routed edges between near neighbours, on a
 * 2D canvas.
 *
 * A hand-built canvas rather than a WebGL library: this is one layer of dots
 * and lines, and pulling in three.js or similar to draw it would cost more
 * bytes than the entire portal. It represents the product — traffic finding
 * paths between endpoints — and the pointer pushes the nodes, so the page feels
 * responsive without any element moving under the cursor.
 *
 * Colours are read from the stylesheet's custom properties — not hardcoded —
 * because the landing is themed: on a light stage the signal cyan is invisible,
 * and the whole field has to come back darker. Reading the tokens means the
 * canvas follows the theme switch with no second palette to keep in sync.
 */
function startNodeField() {
  const canvas = document.getElementById("landingCanvas");
  if (!canvas || canvas.dataset.running) return;
  canvas.dataset.running = "1";

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  /**
   * Resolve a CSS colour token to `r, g, b` so the alpha can be varied per
   * line. Reading through a probe element is what gets the *computed* value:
   * `getComputedStyle` on a custom property returns the token's text, which for
   * `color-mix(...)` is not a colour a canvas can use.
   */
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.appendChild(probe);
  function tokenRgb(name, fallback) {
    probe.style.color = `var(${name})`;
    const resolved = getComputedStyle(probe).color;
    const m = resolved.match(/(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/);
    return m ? `${m[1]}, ${m[2]}, ${m[3]}` : fallback;
  }

  let signal = "53, 224, 216";
  let violet = "124, 107, 255";
  let node = "150, 175, 220";
  function readPalette() {
    signal = tokenRgb("--stage-signal", signal);
    violet = tokenRgb("--stage-violet", violet);
    node = tokenRgb("--stage-node", node);
  }
  readPalette();
  // Re-read when the theme changes, so a switch mid-session repaints rather
  // than leaving a cyan mesh on a light page.
  new MutationObserver(readPalette).observe(document.documentElement, {
    attributes: true, attributeFilter: ["data-theme"],
  });

  // Density is tied to area, capped so a large monitor does not get a swarm.
  let nodes = [];
  let width = 0;
  let height = 0;
  let dpr = 1;
  const pointer = { x: -9999, y: -9999 };

  const LINK_DIST = 148;
  const POINTER_DIST = 190;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const target = Math.min(96, Math.round((width * height) / 19000));
    nodes = Array.from({ length: target }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      // Slow, and varied per node, so the field never pulses in unison.
      vx: (Math.random() - 0.5) * 0.22,
      vy: (Math.random() - 0.5) * 0.22,
      r: 0.7 + Math.random() * 1.1,
    }));
  }

  function frame() {
    if (document.hidden) { requestAnimationFrame(frame); return; }
    ctx.clearRect(0, 0, width, height);

    for (const n of nodes) {
      n.x += n.vx;
      n.y += n.vy;
      // Wrap rather than bounce: an edge is a seam, not a wall, and bouncing
      // reads as objects trapped in a box.
      if (n.x < -20) n.x = width + 20;
      if (n.x > width + 20) n.x = -20;
      if (n.y < -20) n.y = height + 20;
      if (n.y > height + 20) n.y = -20;

      // The pointer gently repels, so the field parts around the cursor.
      const dx = n.x - pointer.x;
      const dy = n.y - pointer.y;
      const pd = Math.hypot(dx, dy);
      if (pd < POINTER_DIST && pd > 0.01) {
        const push = (1 - pd / POINTER_DIST) * 0.55;
        n.x += (dx / pd) * push;
        n.y += (dy / pd) * push;
      }
    }

    // Links first, so nodes draw on top of them.
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const d2 = dx * dx + dy * dy;
        if (d2 > LINK_DIST * LINK_DIST) continue;
        const d = Math.sqrt(d2);
        // Faint, and fading with distance — the mesh should suggest structure
        // without becoming a visible grid.
        const alpha = (1 - d / LINK_DIST) * 0.3;
        ctx.strokeStyle = `rgba(${signal}, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 0.6;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }

    for (const n of nodes) {
      const near = Math.hypot(n.x - pointer.x, n.y - pointer.y) < POINTER_DIST;
      ctx.fillStyle = near ? `rgba(${violet}, 0.9)` : `rgba(${node}, 0.5)`;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fill();
    }

    requestAnimationFrame(frame);
  }

  resize();
  window.addEventListener("resize", resize);
  window.addEventListener("pointermove", (e) => {
    const rect = canvas.getBoundingClientRect();
    pointer.x = e.clientX - rect.left;
    pointer.y = e.clientY - rect.top;
  }, { passive: true });
  window.addEventListener("pointerleave", () => { pointer.x = -9999; pointer.y = -9999; });
  requestAnimationFrame(frame);
}

/**
 * Tilt the hero cards toward the pointer.
 *
 * The rest state is a fixed three-quarter view set in CSS; this only *adds* to
 * it, and is skipped entirely for a coarse pointer (no hover) or when the user
 * has asked for reduced motion — a large moving object is exactly what that
 * setting exists to stop.
 */
function startHeroParallax() {
  const stage = document.getElementById("heroStage");
  const stack = document.getElementById("heroStack");
  if (!stage || !stack || stage.dataset.running) return;
  stage.dataset.running = "1";

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;

  const BASE = { x: 8, y: -15, z: 1.5 };
  let raf = 0;
  let target = { ...BASE };

  stage.addEventListener("pointermove", (e) => {
    const rect = stage.getBoundingClientRect();
    // -0.5 … 0.5 from the centre of the stage.
    const px = (e.clientX - rect.left) / rect.width - 0.5;
    const py = (e.clientY - rect.top) / rect.height - 0.5;
    target = {
      x: BASE.x - py * 16,
      y: BASE.y + px * 20,
      z: BASE.z + px * 3,
    };
    if (!raf) raf = requestAnimationFrame(apply);
  });

  stage.addEventListener("pointerleave", () => {
    target = { ...BASE };
    if (!raf) raf = requestAnimationFrame(apply);
  });

  function apply() {
    raf = 0;
    stack.style.transform =
      `rotateX(${target.x.toFixed(2)}deg) rotateY(${target.y.toFixed(2)}deg) rotateZ(${target.z.toFixed(2)}deg)`;
  }
}

/**
 * Reveal sections as they scroll into view, and count the stats up.
 *
 * One IntersectionObserver for both: the reveal class is removed-once, and the
 * counter animates from zero to its `data-count` the first time it is seen.
 */
function startScrollReveal() {
  const targets = document.querySelectorAll(
    ".landing-section, .landing-cta-band, .landing-stats, .step, .feature, .price-card"
  );
  if (!targets.length) return;

  // No observer (or reduced motion) means show everything immediately — a
  // reveal that never fires would leave the page blank.
  if (!("IntersectionObserver" in window) || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    targets.forEach((t) => t.classList.add("revealed"));
    document.querySelectorAll("#landingStats b[data-count]").forEach((b) => {
      b.textContent = num(Number(b.dataset.count || 0));
    });
    return;
  }

  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("revealed");
      entry.target.querySelectorAll?.("b[data-count]").forEach(countUp);
      if (entry.target.matches("b[data-count]")) countUp(entry.target);
      io.unobserve(entry.target);
    }
  }, { rootMargin: "0px 0px -8% 0px", threshold: 0.12 });

  targets.forEach((t) => {
    t.classList.add("will-reveal");
    io.observe(t);
  });
}

/** Animate a number from 0 to its target, then stop. */
function countUp(el) {
  if (el.dataset.counted) return;
  el.dataset.counted = "1";
  const target = Number(el.dataset.count || 0);
  if (!Number.isFinite(target) || target <= 0) { el.textContent = num(0); return; }
  const duration = 950;
  const started = performance.now();
  const tick = (now) => {
    const p = Math.min(1, (now - started) / duration);
    // Ease-out, so it decelerates into the final value instead of stopping dead.
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = num(Math.round(target * eased));
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Give the sticky bar its hairline once the page moves under it. */
function startNavScrollState() {
  const nav = document.querySelector(".landing-nav");
  if (!nav || nav.dataset.running) return;
  nav.dataset.running = "1";
  const onScroll = () => nav.classList.toggle("scrolled", window.scrollY > 12);
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
}

function setAuthMode(mode) {
  state.authMode = mode;
  const register = mode === "register";
  $("#authTitle").textContent = register ? "Create your account" : "Welcome back";
  $("#authLead").textContent = register
    ? "Start routing to every model with one key."
    : "Sign in to manage your keys and credit.";
  $("#authSubmit").textContent = register ? "Create account" : "Sign in";
  $("#nameField").hidden = !register;
  // Consent to Terms + Privacy is a sign-up requirement (a payment/survey
  // network reviewing the site expects it); shown only when creating an account.
  const consentField = document.getElementById("consentField");
  if (consentField) consentField.hidden = !register;
  $("#switchPrompt").textContent = register ? "Already have an account?" : "New here?";
  $("#authToggle").textContent = register ? "Sign in" : "Create an account";
  // When sign-ups are closed there is no account to create, so drop the toggle
  // and the "New here?" prompt entirely rather than dangle a dead link.
  const signupOpen = registrationEnabled();
  $("#authToggle").hidden = !register && !signupOpen;
  $("#switchPrompt").hidden = !register && !signupOpen;
  $("#authPassword").autocomplete = register ? "new-password" : "current-password";
  // Forgot-password and remember-me only make sense on the sign-in view.
  const authRow = document.querySelector(".auth-row");
  if (authRow) authRow.style.display = register ? "none" : "";
  // A referral note appears on the register view when a code is in hand.
  const refNote = document.getElementById("authReferral");
  if (refNote) refNote.hidden = !(register && state.pendingReferral && state.meta?.referralEnabled);
  // Turnstile is shown only on the register view, and only when the operator has
  // configured a site key. It renders lazily on first reveal.
  if (register) renderTurnstile(); else hideTurnstile();
  // When sign-ups are limited to an allow-list, hint the accepted domains right
  // under the email field so people pick a valid one before they even submit.
  updateEmailDomainHint(register);
  $("#authError").textContent = "";
}

/**
 * Show, on the register view only, which email domains are accepted. Reads the
 * operator's allow-list from /meta; hidden when there is none.
 */
function updateEmailDomainHint(register) {
  const field = $("#authEmail")?.closest(".field");
  if (!field) return;
  let hint = field.querySelector(".field-hint-domains");
  const domains = Array.isArray(state.meta?.allowedEmailDomains) ? state.meta.allowedEmailDomains : [];
  if (!register || !domains.length) {
    if (hint) hint.remove();
    return;
  }
  if (!hint) {
    hint = document.createElement("small");
    hint.className = "field-hint field-hint-domains";
    field.appendChild(hint);
  }
  hint.textContent = `Use one of: ${domains.map((d) => `@${d}`).join(", ")}`;
}

// ── Turnstile (Cloudflare bot check on sign-up) ──────────────────────────────
// Loaded only when /meta supplies a site key, so a deployment without it pays
// nothing. The token is read on submit and reset after a failure (tokens are
// single-use). `turnstileToken` holds the last solved value.
let turnstileToken = null;
let turnstileWidgetId = null;
let turnstileLoading = null;

function turnstileSiteKey() {
  return state.meta?.turnstileSiteKey || "";
}

function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve();
  if (turnstileLoading) return turnstileLoading;
  turnstileLoading = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => { turnstileLoading = null; reject(new Error("Could not load the verification challenge.")); };
    document.head.appendChild(s);
  });
  return turnstileLoading;
}

async function renderTurnstile() {
  const wrap = document.getElementById("turnstileWrap");
  if (!wrap || !turnstileSiteKey()) return;
  wrap.hidden = false;
  if (turnstileWidgetId !== null) return; // already rendered
  try {
    await loadTurnstileScript();
  } catch (e) {
    $("#authError").textContent = e.message;
    return;
  }
  const el = document.getElementById("turnstileWidget");
  if (!el || !window.turnstile) return;
  el.innerHTML = "";
  turnstileWidgetId = window.turnstile.render(el, {
    sitekey: turnstileSiteKey(),
    callback: (token) => { turnstileToken = token; },
    "expired-callback": () => { turnstileToken = null; },
    "error-callback": () => { turnstileToken = null; },
  });
}

function hideTurnstile() {
  const wrap = document.getElementById("turnstileWrap");
  if (wrap) wrap.hidden = true;
}

/** Reset the widget so a failed sign-up can be retried (tokens are single-use). */
function resetTurnstile() {
  turnstileToken = null;
  if (window.turnstile && turnstileWidgetId !== null) {
    try { window.turnstile.reset(turnstileWidgetId); } catch { /* widget gone */ }
  }
}

$("#authToggle").addEventListener("click", () => {
  if (state.authMode === "login" && !registrationEnabled()) {
    showRegistrationClosed();
    return;
  }
  setAuthMode(state.authMode === "login" ? "register" : "login");
});

$("#forgotLink").addEventListener("click", () => openForgotPassword());

$("#authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#authError").textContent = "";
  const email = $("#authEmail").value.trim();
  const password = $("#authPassword").value;
  const displayName = $("#authName").value.trim();
  // "Remember me" only shows on the sign-in view; a new account defaults to
  // remembered, which is the friendlier expectation right after signing up.
  const remember = state.authMode === "register" ? true : ($("#authRemember")?.checked ?? true);
  try {
    // Signing up requires agreeing to the Terms and Privacy Policy.
    if (state.authMode === "register" && !$("#authConsent")?.checked) {
      $("#authError").textContent = "Please agree to the Terms of Service and Privacy Policy to create an account.";
      return;
    }
    // When Turnstile is on, the widget must have produced a token before we send.
    if (state.authMode === "register" && turnstileSiteKey() && !turnstileToken) {
      $("#authError").textContent = "Please complete the verification challenge.";
      return;
    }
    const path = state.authMode === "register" ? "/register" : "/login";
    const body = state.authMode === "register"
      ? { email, password, displayName, referralCode: state.pendingReferral || undefined, locale: window.I18N ? I18N.lang() : undefined, turnstileToken: turnstileToken || undefined }
      : { email, password };
    const data = await api("POST", path, body, false);
    // The server asks for a code when email verification is required.
    if (data.verificationRequired) {
      openVerify(email, remember);
      return;
    }
    onAuthenticated(data.token, remember);
  } catch (err) {
    // A login blocked purely for lack of verification: offer the code screen.
    if (err.verificationRequired) { openVerify(email, remember); return; }
    // The server refused because sign-ups were closed after the page loaded:
    // explain with the modal instead of a bare inline error.
    if (err.registrationDisabled) { showRegistrationClosed(); return; }
    // The operator restricts sign-up to an allow-list of email domains: say so
    // in a modal naming the accepted domains, rather than a terse inline error.
    if (err.emailDomainNotAllowed) { showEmailDomainRestricted(err.allowedEmailDomains || []); return; }
    // A rejected Turnstile token is single-use: reset so the user can retry.
    if (state.authMode === "register") resetTurnstile();
    $("#authError").textContent = err.message;
  }
});

/** Prompt for the emailed verification code, then sign in. */
function openVerify(email, remember = true) {
  modal({
    title: "Confirm your email",
    sub: `We sent a code to ${email}. Enter it to activate your account.`,
    fields: `
      <label class="field"><span>Verification code</span><input id="mCode" inputmode="numeric" placeholder="123456" autofocus></label>
      <div class="modal-hint"><button type="button" class="linklike" id="resendBtn">Resend code</button></div>`,
    confirmLabel: "Verify",
    onConfirm: async () => {
      const code = $("#mCode").value.trim();
      if (!code) throw new Error("Enter the code from your email.");
      const data = await api("POST", "/verify-email", { code }, false);
      closeModal();
      onAuthenticated(data.token, remember);
    },
  });
  // Wire the resend link after the modal renders.
  setTimeout(() => {
    const btn = document.getElementById("resendBtn");
    if (btn) btn.onclick = async () => {
      try { await api("POST", "/resend-verification", { email }, false); toast("A new code is on its way."); }
      catch (err) { toast(err.message, true); }
    };
  }, 30);
}

/** Forgot-password: request a reset code, then a screen to set a new password. */
function openForgotPassword() {
  const prefill = $("#authEmail").value.trim();
  modal({
    title: "Reset your password",
    sub: "Enter your email and we'll send a reset code.",
    fields: `<label class="field"><span>Email</span><input type="email" id="mFpEmail" value="${esc(prefill)}" placeholder="you@example.com" autofocus></label>`,
    confirmLabel: "Send reset code",
    onConfirm: async () => {
      const email = $("#mFpEmail").value.trim();
      if (!email) throw new Error("Enter your email.");
      await api("POST", "/forgot-password", { email }, false);
      closeModal();
      toast("If that account exists, a reset code is on its way.");
      openResetPassword("");
    },
  });
}

/** Enter a reset code + new password. Prefilled when arriving via an email link. */
function openResetPassword(code) {
  modal({
    title: "Set a new password",
    sub: "Paste the code from your email and choose a new password.",
    fields: `
      <label class="field"><span>Reset code</span><input id="mRpCode" value="${esc(code)}" placeholder="code from email" ${code ? "" : "autofocus"}></label>
      <label class="field"><span>New password</span><input type="password" id="mRpPass" autocomplete="new-password" placeholder="At least 8 characters" ${code ? "autofocus" : ""}></label>`,
    confirmLabel: "Set password & sign in",
    onConfirm: async () => {
      const c = $("#mRpCode").value.trim();
      const p = $("#mRpPass").value;
      if (!c) throw new Error("Enter the reset code from your email.");
      if (p.length < 8) throw new Error("Password must be at least 8 characters.");
      const data = await api("POST", "/reset-password", { code: c, password: p }, false);
      closeModal();
      onAuthenticated(data.token);
    },
  });
}

/**
 * Sign the user in. `remember` decides whether the token persists across browser
 * restarts (localStorage) or only for the tab session (sessionStorage). Social
 * logins and reset/verify flows default to remembering, since there is no
 * checkbox in those paths and a returning user expects to stay signed in.
 */
function onAuthenticated(token, remember = true) {
  state.token = token;
  storeToken(token, remember);
  $("#auth").classList.add("hidden");
  $("#app").classList.remove("hidden");
  bootApp();
}

function logout() {
  clearStoredToken();
  state.token = "";
  state.me = null;
  showLanding();
}
window.logout = logout;

// ── App shell / navigation ──────────────────────────────────────────────

document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (btn.dataset.view === currentView) return;
    // The hash is the record of where the user is; the hashchange listener below
    // does the switch, so a click and a Back button take the same path.
    location.hash = btn.dataset.view;
  });
});

/**
 * The view on screen. Kept in a module variable rather than read back off the
 * DOM, because a reload has to know the current view before anything is
 * rendered.
 */
let currentView = "overview";

/** Every view the rail offers, so a stale or hand-typed hash cannot reach one. */
const VIEWS = ["overview", "keys", "catalog", "playground", "usage", "wallet", "gift", "referral", "rewards", "settings"];

/** The view a hash names, or "overview" when it names nothing usable. */
function viewFromHash() {
  // A view may carry its own state after a "?" — the Usage tab keeps its range
  // and filters there so a reload or a shared link restores the same view. Only
  // the part before it names the view.
  const name = location.hash.replace(/^#/, "").split("?")[0];
  return VIEWS.includes(name) ? name : "overview";
}

/**
 * Show a view, and paint it.
 *
 * Called for the first view after sign-in and for every hash change, so a reload
 * — or Back and Forward — lands on the tab the user was last on instead of
 * snapping to Overview.
 */
async function switchView(view, { animate = true } = {}) {
  currentView = view;
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  /**
   * `.view.active` carries a short rise animation, which belongs to a tab the
   * user just moved to. On the first paint after a reload the page is not
   * arriving anywhere, and animating reads as a flicker on every refresh — so
   * the class goes on with the animation suppressed.
   */
  if (!animate) document.body.classList.add("no-view-anim");
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${view}`));
  await renderView(view);
  if (!animate) document.body.classList.remove("no-view-anim");
}

/**
 * One listener for every navigation: a rail click, Back/Forward, and a reload
 * that restores a hash all arrive here.
 *
 * The view is re-read from the current hash rather than from the event's own
 * `newURL`, so a click that only changes the hash and a Back that changes it
 * back are handled by exactly the same code.
 */
window.addEventListener("hashchange", () => {
  const next = viewFromHash();
  if (next !== currentView) switchView(next);
});

async function bootApp() {
  await loadMeta();
  await loadPaymentOptions();
  try {
    state.me = await api("GET", "/me");
  } catch (err) {
    toast(err.message, true);
    return;
  }
  // The account's saved language wins over whatever this browser last used, so
  // the UI follows the user across devices. Skipped while English (the default)
  // so a user who never chose does not get a pointless switch.
  if (state.me?.locale && window.I18N && I18N.lang() !== state.me.locale) {
    I18N.setLang(state.me.locale);
  }
  renderRailUser();
  // Show the Referral tab only when the program is on for this user.
  await refreshReferralNav();
  // Same for the "Earn tokens" tab: only when the operator has rewards on.
  await refreshRewardsNav();
  // The rail's balance strip; not awaited, so the tab paints without waiting on
  // chrome that can arrive a moment later.
  refreshRailSummary();
  // The view the hash names, restored without the tab-change animation.
  await switchView(viewFromHash(), { animate: false });
}

/** Reveal the Referral nav item when the program is enabled; hide otherwise. */
async function refreshReferralNav() {
  const nav = document.getElementById("navReferral");
  if (!nav) return;
  try {
    state.referral = await api("GET", "/referral");
  } catch {
    state.referral = { enabled: false };
  }
  nav.hidden = !state.referral?.enabled;
}

/** Reveal the "Earn tokens" nav item only when the operator has rewards configured. */
async function refreshRewardsNav() {
  const nav = document.getElementById("navRewards");
  if (!nav) return;
  try {
    state.rewards = await rewardsApi("GET", "/config");
  } catch {
    state.rewards = { enabled: false };
  }
  nav.hidden = !state.rewards?.enabled;
}

function renderRailUser() {
  $("#railUser").textContent = state.me?.email || state.me?.displayName || "Signed in";
}

async function renderView(view) {
  const target = $(`#view-${view}`);
  // The shape of what is coming, rather than the word "Loading…".
  target.innerHTML = skeleton({ cards: view === "overview" || view === "usage" ? 3 : 0, tall: true });
  try {
    if (view === "overview") await renderOverview(target);
    else if (view === "keys") await renderKeys(target);
    else if (view === "catalog") await renderCatalog(target);
    else if (view === "playground") await renderPlayground(target);
    else if (view === "usage") await renderUsage(target);
    else if (view === "wallet") await renderWallet(target);
    else if (view === "gift") await renderGift(target);
    else if (view === "referral") await renderReferral(target);
    else if (view === "rewards") await renderRewards(target);
    else if (view === "settings") await renderSettings(target);
  } catch (err) {
    target.innerHTML = errorState(err, view);
  }
}

/**
 * Keep the rail's balance and spend sparkline current.
 *
 * Fetched once per render of any tab that changes the figures, from `/summary`
 * so the rail and the page it sits beside do not disagree about the balance.
 */
async function refreshRailSummary() {
  const bar = document.getElementById("railBalance");
  if (!bar) return;
  try {
    const s = await api("GET", "/summary?days=14");
    state.summary = s;
    document.getElementById("railBalanceValue").textContent = usd(s.balanceMicros / 1e6);
    // The spark is only meaningful with a couple of days to compare: a single
    // day's spend draws one lone green bar that reads like a button, so it is
    // left out until there is an actual trend to show.
    const activeDays = (s.series || []).filter((p) => (p.spendMicros || 0) > 0).length;
    document.getElementById("railSpark").innerHTML = activeDays >= 2
      ? sparkline(
          s.series.map((p) => ({ ...p, requests: p.spendMicros })),
          { amountOf: (p) => p.spendMicros, failOf: () => 0, label: "Daily spend, last 14 days" }
        )
      : "";
    bar.hidden = false;
    bar.title = `Balance ${usd(s.balanceMicros / 1e6)} — view wallet`;
  } catch {
    // The rail is chrome; a failure here must not blank the page it frames.
    bar.hidden = true;
  }
}

// ── Overview ─────────────────────────────────────────────────────────────

/**
 * The deposit-bonus promo strip shown where a user decides about money.
 *
 * When the operator runs a bonus (a rate that actually adds credit), it belongs
 * in front of the user on the two pages they fund from — the overview and the
 * wallet — so a top-up is prompted by the offer rather than discovered inside a
 * dialog. Returns "" when no bonus is configured, so those pages stay byte-for-
 * byte as they were on an install that runs no promo.
 */
function bonusBanner() {
  const b = state.payments?.depositBonus;
  if (!b || !(b.bonusUsd > 0) || !(b.payUsd > 0)) return "";
  const total = b.payUsd + b.bonusUsd;
  const pct = Math.round((b.bonusUsd / b.payUsd) * 100);
  return `
    <div class="promo-banner" role="note">
      <div class="promo-badge">+${pct}%</div>
      <div class="promo-body">
        <div class="promo-title">Deposit bonus</div>
        <div class="promo-text">Top up ${usd(b.payUsd)} → get ${usd(total)} in credit</div>
      </div>
      <button class="btn btn-primary btn-sm" onclick="openTopupRequest()">Add funds</button>
    </div>`;
}

/**
 * The "earn free tokens" promo strip, shown on the Overview when the operator
 * has rewards enabled. Distinct from the bonus strip: this is about earning
 * tokens by completing tasks, not about topping up. Returns "" when off.
 */
function earnTokensBanner() {
  if (!state.meta?.rewardsEnabled) return "";
  const unit = state.rewards?.currencyName || "token";
  return `
    <div class="promo-banner promo-earn" role="note">
      <div class="promo-badge">+${esc(unit)}s</div>
      <div class="promo-body">
        <div class="promo-title">Earn free tokens</div>
        <div class="promo-text">Complete short surveys and offers — no payment needed.</div>
      </div>
      <button class="btn btn-primary btn-sm" onclick="goRewards()">Earn tokens</button>
    </div>`;
}

/** Jump to the Earn tokens tab, keeping the URL hash in step (as a nav click does). */
window.goRewards = function () {
  if (location.hash === "#rewards") switchView("rewards");
  else location.hash = "rewards";
};

async function renderOverview(target) {
  // One round trip for the figures the rail and this page share; /me supplies
  // the account and its labelled lifetime totals. Payment options are re-read
  // here so a promo the operator just switched on shows without a reload.
  const [m, summary, keys, catalog, logs] = await Promise.all([
    api("GET", "/me"),
    api("GET", "/summary?days=14"),
    api("GET", "/keys"),
    api("GET", "/catalog"),
    api("GET", "/usage?hours=24&limit=5"),
    loadPaymentOptions(),
  ]);
  state.me = m;
  state.summary = summary;
  state.catalog = catalog;
  state.keys = keys;

  const bal = m.wallet.balanceUsd;
  const runway = m.usage.runwayDays;
  let dotClass = "";
  let statusText = "Healthy";
  if (bal <= 0) { dotClass = "empty"; statusText = "Empty"; }
  else if (runway !== null && runway < 7) { dotClass = "low"; statusText = "Low — top up soon"; }

  const firstKey = keys[0];
  const base = state.meta?.baseUrl || `${location.origin}/v1`;
  const model = catalog[0]?.comboName ? catalog[0].comboName : "deepseek-v4.1-flash";
  const keyToken = firstKey ? firstKey.keyPreview : "br_…";

  // Free-model token budget, split into its two halves: the operator's daily
  // allowance (resets) and tokens earned from tasks (lapse, or never). A single
  // merged "used / limit" hides which part the user keeps, so each line names
  // its own cadence — and the earned line says when it expires.
  const ft = m.freeTokens;
  const resets = ft?.period === "daily" ? " / day" : ft?.period === "monthly" ? " / month" : "";
  const baseLimit = ft?.baseLimit ?? (ft?.limit != null ? Math.max(0, ft.limit - (ft.earnedTokens || 0)) : null);
  const earnedTokens = ft?.earnedTokens || 0;
  const expiryDays = ft?.earnedExpiryDays || 0;
  // Split what was spent the way the server draws it — base first — so the two
  // figures still add up to the total the user sees.
  const baseUsed = ft ? Math.min(ft.used || 0, baseLimit ?? 0) : 0;
  const earnedUsed = ft ? Math.max(0, (ft.used || 0) - (baseLimit ?? 0)) : 0;
  const spentBase = baseLimit != null && baseUsed >= baseLimit;

  const freeLines = ft && baseLimit != null && baseLimit > 0
    ? [
        `<span>Free models${resets} · <b>${num(Math.max(0, baseLimit - baseUsed))} of ${num(baseLimit)}</b> tokens left${
          spentBase ? " (daily allowance used up)" : ""
        }</span>`,
        earnedTokens > 0
          ? `<span class="hero-earned">Earned from tasks · <b>${num(Math.max(0, earnedTokens - earnedUsed))}</b> left · ${
              expiryDays > 0 ? `expires after ${expiryDays} day${expiryDays === 1 ? "" : "s"}` : "no expiry"
            }</span>`
          : "",
      ].join("")
    : "";

  const u = m.usage.last24;
  const prev = summary.last24.previous;
  const series = summary.series;
  // The previous period's token count is not returned (only requests and spend
  // are), so the token metric shows the split instead of a delta it cannot
  // compute honestly.
  const prevTokens = null;

  const activity = logs.logs.length
    ? `<div class="panel">
        <div class="panel-title">Recent activity <button class="btn btn-sm btn-ghost" onclick="switchView('usage')">View all</button></div>
        <table class="tbl">
          <thead><tr><th>When</th><th>Model</th><th>Status</th><th class="num">Tokens</th></tr></thead>
          <tbody>${logs.logs.map((r) => `
            <tr>
              <td>${relTime(r.ts)}</td>
              <td>${r.combo ? esc(catalogTitle(r.combo)) : `<span class="mono">${esc(r.model)}</span>`}</td>
              <td>${statusCell(r.status)}</td>
              <td class="num">${tokenCell(r)}</td>
            </tr>`).join("")}</tbody>
        </table>
      </div>`
    : `<div class="panel">
        <div class="panel-title">Recent activity</div>
        <div class="empty-state">
          <h3>No requests yet</h3>
          <p>Your first call will appear here. The example below is ready to paste.</p>
        </div>
      </div>`;

  target.innerHTML = `
    <div class="view-head">
      <h2>Account overview</h2>
      <p>Balance, usage over the last 24 hours, and where to go next.</p>
    </div>

    ${bonusBanner()}
    ${earnTokensBanner()}

    <div class="hero">
      <p class="hero-label">Credit balance</p>
      <div class="hero-amount">${usd(bal)}</div>
      <div class="hero-meta">
        <span class="hero-status"><span class="dot ${dotClass}"></span>${statusText}</span>
        <span>Burn rate · <b>${m.usage.dailyBurnUsd > 0 ? `${usd(m.usage.dailyBurnUsd)}/day` : "—"}</b></span>
        <span>Runway · <b>${runway === null ? "—" : `~${runway} days`}</b></span>
        ${freeLines}
        <span class="hero-actions">
          <button class="btn btn-primary btn-sm" onclick="switchView('wallet')">Add funds</button>
        </span>
      </div>
    </div>

    <div class="grid grid-3">
      ${metric({
        label: "Requests",
        value: num(u.requests),
        period: metricPeriod(u.period.hours),
        sub: `${num(u.failures)} failed`,
        delta: deltaHtml(u.requests, prev.requests),
        spark: sparkline(series, { amountOf: (p) => p.requests, label: "Requests per day, last 14 days" }),
      })}
      ${metric({
        label: "Tokens",
        value: num(tokenTotal(u)),
        period: metricPeriod(u.period.hours),
        sub: tokenSummary(u),
        // prevTokens is null (the previous period's token count is not returned),
        // so pass "" — a null delta would interpolate into the markup as "null".
        delta: prevTokens || "",
        spark: sparkline(series, { amountOf: (p) => p.requests, failOf: () => 0, label: "Traffic volume, last 14 days" }),
      })}
      ${metric({
        label: "Spend",
        value: usd(u.spendUsd),
        period: metricPeriod(u.period.hours),
        sub: `${usd(m.usage.total.spendUsd)} all-time · ${num(m.usage.total.requests)} requests`,
        // Spend rising is the one direction that is unambiguously bad news, so
        // this delta is coloured where the request count's is not.
        delta: deltaHtml(u.spendUsd, prev.spendMicros / 1e6, { tone: "up-is-bad", asCurrency: true }),
        spark: sparkline(series.map((p) => ({ ...p, requests: p.spendMicros })), { amountOf: (p) => p.spendMicros, failOf: () => 0, label: "Spend per day, last 14 days" }),
      })}
    </div>

    ${activity}

    <div class="panel quickstart">
      <div class="panel-title">First request${firstKey ? "" : " — create a key to begin"}</div>
      <pre>curl <span class="tok">${esc(base)}</span>/chat/completions \\
  -H "Authorization: Bearer <span class="tok">${esc(keyToken)}</span>" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"<span class="tok">${esc(model)}</span>","messages":[{"role":"user","content":"Hello"}]}'</pre>
      ${firstKey ? "" : `<p class="muted" style="margin:.8rem 0 0"><button class="btn btn-sm btn-primary" onclick="switchView('keys')">Create an API key</button></p>`}
    </div>
  `;
}


// ── API keys ─────────────────────────────────────────────────────────────

async function renderKeys(target) {
  const [keys, catalog, usage] = await Promise.all([
    api("GET", "/keys"),
    api("GET", "/catalog"),
    api("GET", "/keys/usage").catch(() => []),
  ]);
  state.keys = keys;
  state.catalog = catalog;
  // Usage-by-key, indexed so each card can show what that key has been doing.
  const usageById = new Map((usage || []).map((u) => [u.id, u]));

  const list = keys.length
    ? keys.map((k) => keyCard(k, usageById.get(k.id))).join("")
    : `<div class="empty-state"><h3>No keys yet</h3><p>Create a key, attach a model, and start routing.</p></div>`;

  target.innerHTML = `
    <div class="view-head"><h2>API keys</h2><p>Keys authenticate your clients. Each carries the models attached to it, and its secret is displayed once, at creation.</p></div>
    <div class="toolbar"><span></span><button class="btn btn-primary" onclick="openCreateKey()">Create key</button></div>
    <div class="cards">${list}</div>
  `;
}

function keyCard(k, usage) {
  const combos = (k.allowedCombos || []).length
    ? k.allowedCombos.map((c) => `<span class="chip">${esc(catalogTitle(c))}</span>`).join("")
    : `<span class="chip chip-all">All public models</span>`;
  // Expiry / spend-cap state, shown only when set, so a card with no limits is
  // not cluttered. The spend cap turns to a warning once the key hits it.
  const expired = k.expiresAt && new Date(k.expiresAt).getTime() <= Date.now();
  const limitChips = [];
  if (k.expiresAt) {
    limitChips.push(`<span class="chip ${expired ? "chip-warn" : ""}" title="Expires ${esc(k.expiresAt)}">${expired ? "expired" : `expires ${new Date(k.expiresAt).toLocaleDateString()}`}</span>`);
  }
  if (k.spendLimitUsd != null) {
    const hit = (k.spendUsd || 0) >= k.spendLimitUsd;
    limitChips.push(`<span class="chip ${hit ? "chip-warn" : ""}" title="This key has spent ${usd(k.spendUsd || 0)}">spent ${usd(k.spendUsd || 0)} / ${usd(k.spendLimitUsd)}</span>`);
  }
  return `
    <div class="card">
      <div class="card-row">
        <div>
          <h3>${esc(k.label)} ${k.enabled ? "" : '<span class="pill off">disabled</span>'}${expired ? ' <span class="pill off">expired</span>' : ""}</h3>
          <div class="mono muted">${esc(k.keyPreview)}</div>
        </div>
        <div style="display:flex;gap:.4rem;flex-wrap:wrap">
          <button class="btn btn-sm" onclick="openKeyDetail('${esc(k.id)}')">Usage</button>
          <button class="btn btn-sm btn-ghost" onclick="openKeyLimits('${esc(k.id)}')">Limits</button>
          <button class="btn btn-sm btn-ghost" onclick="openAttach('${esc(k.id)}')">Models</button>
          <button class="btn btn-sm btn-ghost" onclick="rotateKey('${esc(k.id)}')">Rotate</button>
          <button class="btn btn-sm btn-danger" onclick="deleteKey('${esc(k.id)}')">Delete</button>
        </div>
      </div>

      <!-- Per-key figures for the last 30 days, so a key's cost is attributable
           without opening its detail view. -->
      <div class="key-stats">
        <div class="key-stat"><span>Requests</span><b>${num(usage?.requests ?? k.requestCount)}</b></div>
        <div class="key-stat" title="All tokens billed: input, output, and prompt-cache reads/writes — the same total the Usage tab shows."><span>Tokens</span><b>${num(usage?.tokens ?? 0)}</b></div>
        <div class="key-stat"><span>Spend</span><b>${usd(usage?.spendUsd ?? 0)}</b></div>
        <div class="key-stat"><span>Last used</span><b title="${esc(k.lastUsedAt || "never")}">${relTime(k.lastUsedAt)}</b></div>
      </div>
      <p class="key-stat-note">Last 30 days${usage?.failures ? ` · ${num(usage.failures)} failed` : ""}</p>
      ${limitChips.length ? `<div class="key-limits">${limitChips.join("")}</div>` : ""}

      <div style="margin-top:.7rem">${combos}</div>
    </div>
  `;
}

/** Edit a key's expiry and spend cap after creation. */
window.openKeyLimits = function (keyId) {
  const k = state.keys.find((x) => x.id === keyId);
  if (!k) return;
  const dateVal = k.expiresAt ? new Date(k.expiresAt).toISOString().slice(0, 10) : "";
  modal({
    title: `Limits · ${k.label}`,
    sub: "Set when this key stops working and how much it may spend. Blank means no limit.",
    fields: `
      <div class="field-row">
        <label class="field"><span>Expires (optional)</span><input id="mKeyExpires" type="date" value="${esc(dateVal)}"></label>
        <label class="field"><span>Spend limit USD (optional)</span><input id="mKeySpend" type="number" min="0" step="0.01" placeholder="No limit" value="${k.spendLimitUsd != null ? esc(String(k.spendLimitUsd)) : ""}"></label>
      </div>
      <div class="field-note muted">This key has spent ${usd(k.spendUsd || 0)} so far. Raising the cap above that resumes it.</div>`,
    confirmLabel: "Save",
    onConfirm: async () => {
      await api("PATCH", `/keys/${keyId}`, {
        expiresAt: endOfDayIso($("#mKeyExpires").value),
        spendLimitUsd: spendInputValue($("#mKeySpend").value),
      });
      closeModal();
      toast("Key limits updated.");
      renderView("keys");
    },
  });
};

/**
 * A key's own usage report — its lifetime totals and recent requests — opened
 * from the Usage button on a key card.
 */
window.openKeyDetail = async function (id) {
  let d;
  try { d = await api("GET", `/keys/${id}/usage`); }
  catch (err) { toast(err.message, true); return; }
  const t = d.totals;
  const rows = d.logs.length
    ? d.logs.map((l) => `
        <tr>
          <td class="muted">${relTime(l.ts)}</td>
          <td>${l.combo ? esc(catalogTitle(l.combo)) : `<span class="mono">${esc(l.model)}</span>`}</td>
          <td>${statusPill(l.status)}</td>
          <td class="num">${num(tokenTotal(l))}</td>
          <td class="num">${num(l.latencyMs)}ms</td>
        </tr>`).join("")
    : `<tr><td colspan="5" class="muted" style="text-align:center;padding:1.4rem">No requests through this key yet.</td></tr>`;

  modal({
    title: `Usage · ${d.key.label}`,
    sub: `Key ${d.key.keyPreview} — created ${relTime(d.key.createdAt)}`,
    fields: `
      <div class="stat-row">
        <div class="stat"><div class="stat-label">Requests</div><div class="stat-value">${num(t.requests)}</div></div>
        <div class="stat"><div class="stat-label">Failures</div><div class="stat-value">${num(t.failures)}</div></div>
        <div class="stat"><div class="stat-label">Tokens</div><div class="stat-value">${num(tokenTotal(t))}</div></div>
        <div class="stat"><div class="stat-label">Spend</div><div class="stat-value">${usd(t.spendUsd)}</div></div>
      </div>
      <div class="table-wrap" style="margin-top:1rem;max-height:22rem;overflow:auto">
        <table class="tbl"><thead><tr><th>When</th><th>Model</th><th>Status</th><th class="num">Tokens</th><th class="num">Latency</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`,
    confirmLabel: "Close",
    wide: true,
    info: true,
    onConfirm: async () => { closeModal(); },
  });
};

window.openCreateKey = async function () {
  const catalog = state.catalog.length ? state.catalog : await api("GET", "/catalog");
  state.catalog = catalog;

  modal({
    title: "Create an API key",
    sub: "Name the key and pick which models it may call. Leave everything unchecked to allow every public model.",
    fields: `
      <label class="field"><span>Label</span><input id="mKeyLabel" placeholder="Production app" autofocus></label>
      <div class="field-row">
        <label class="field"><span>Expires (optional)</span><input id="mKeyExpires" type="date"></label>
        <label class="field"><span>Spend limit USD (optional)</span><input id="mKeySpend" type="number" min="0" step="0.01" placeholder="No limit"></label>
      </div>
      <div class="field-note muted" style="margin:-.2rem 0 .9rem">Leave either blank for no expiry or no cap. The spend limit pauses this key at that total, independent of your balance.</div>
      <div class="field">
        <span>Models</span>
        ${comboChecklist(catalog, new Set())}
        <div class="field-note muted">Unchecked = all public models.</div>
      </div>`,
    confirmLabel: "Create key",
    onConfirm: async () => {
      const label = $("#mKeyLabel").value.trim() || "My key";
      const allowedCombos = [...document.querySelectorAll(".checklist input:checked")].map((i) => i.value);
      const data = await api("POST", "/keys", {
        label,
        allowedCombos,
        expiresAt: endOfDayIso($("#mKeyExpires").value),
        spendLimitUsd: spendInputValue($("#mKeySpend").value),
      });
      closeModal();
      revealKey(data.key);
      renderView("keys");
    },
  });
};

/** A date-input value (YYYY-MM-DD) → ISO at the end of that local day, or null. */
function endOfDayIso(dateStr) {
  if (!dateStr) return null;
  const d = new Date(`${dateStr}T23:59:59`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** A currency input value → a number for the API, or null when blank/zero. */
function spendInputValue(raw) {
  const n = Number(raw);
  return raw === "" || !Number.isFinite(n) || n <= 0 ? null : n;
}

/**
 * A checklist of catalog combos, showing display title + access, for both the
 * create-key and attach-models dialogs. `attached` pre-checks current members.
 */
function comboChecklist(catalog, attached) {
  if (!catalog.length) {
    return `<div class="muted" style="padding:.6rem 0">No models are published yet.</div>`;
  }
  return `<div class="checklist">${catalog
    .map((c) => `
      <label class="checkitem">
        <input type="checkbox" value="${esc(c.comboName)}" ${attached.has(c.comboName) ? "checked" : ""}>
        <div style="flex:1">
          <div>${esc(c.title || c.comboName)} <span class="pill ${c.access}">${c.access}</span></div>
          <div class="muted mono">${c.access === "paid" ? `${priceUsd(c.priceInputPerMTokensUsd)}/${priceUsd(c.priceOutputPerMTokensUsd)} per M in/out` : "Free"}</div>
        </div>
      </label>`)
    .join("")}</div>`;
}

function revealKey(key) {
  modal({
    title: "Key created",
    sub: "This is the only time the secret is shown. Store it in your secret manager before closing.",
    fields: `<div class="reveal" id="revealKey">${esc(key)}</div>`,
    confirmLabel: "Copy key",
    onConfirm: async () => {
      try { await navigator.clipboard.writeText(key); toast("Key copied to clipboard."); } catch { /* ignore */ }
      closeModal();
    },
  });
}

window.openAttach = async function (keyId) {
  const key = state.keys.find((k) => k.id === keyId);
  const catalog = state.catalog.length ? state.catalog : await api("GET", "/catalog");
  state.catalog = catalog;
  if (!catalog.length) {
    toast("No models are published yet. Ask the admin to publish a combo.", true);
    return;
  }
  const attached = new Set(key?.allowedCombos || []);

  modal({
    title: "Attach models",
    sub: "The key can call any model checked here. Leave all unchecked to allow every public model.",
    fields: `${comboChecklist(catalog, attached)}<div class="field-note muted">Unchecked = all public models.</div>`,
    confirmLabel: "Save",
    onConfirm: async () => {
      const chosen = [...document.querySelectorAll(".checklist input:checked")].map((i) => i.value);
      await api("PATCH", `/keys/${keyId}`, { allowedCombos: chosen });
      closeModal();
      toast("Model access updated.");
      renderView("keys");
    },
  });
};

window.rotateKey = function (keyId) {
  confirmModal("Rotate this key?", "The old secret stops working immediately. You'll get a new one to copy.", async () => {
    const data = await api("POST", `/keys/${keyId}/rotate`);
    closeModal();
    revealKey(data.key);
  });
};

window.deleteKey = function (keyId) {
  confirmModal("Delete this key?", "Any app using it will stop working. This can't be undone.", async () => {
    await api("DELETE", `/keys/${keyId}`);
    closeModal();
    toast("Key deleted. Requests using it will now fail.");
    renderView("keys");
  });
};

// ── Catalog ──────────────────────────────────────────────────────────────

const STATUS_META = {
  healthy: { label: "Healthy", cls: "ok" },
  degraded: { label: "Degraded", cls: "warn" },
  failing: { label: "Failing", cls: "err" },
  unused: { label: "Idle", cls: "idle" },
  missing: { label: "Unavailable", cls: "err" },
};

function statusPill(status) {
  const m = STATUS_META[status] || STATUS_META.unused;
  return `<span class="status status-${m.cls}"><span class="status-dot"></span>${m.label}</span>`;
}

/**
 * The token total with its breakdown for a summary figure.
 *
 * The headline stays a single number; the line under it names every kind that
 * was billed. Cache tokens are called out because they are the difference
 * between an expensive period and a cheap one, and a line reading only
 * "31 in · 105 out" leaves a user unable to account for what they were charged.
 */
function tokenSummary(u) {
  const read = u.cacheReadTokens || 0;
  const write = u.cacheWriteTokens || 0;
  const parts = [`${num(u.promptTokens)} in`, `${num(u.completionTokens)} out`];
  if (read) parts.push(`${num(read)} cache read`);
  if (write) parts.push(`${num(write)} cache write`);
  return parts.join(" · ");
}

/** Total tokens billed for a summary: fresh prompt, completion, and both cache sides. */
function tokenTotal(u) {
  return (u.promptTokens || 0) + (u.completionTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0);
}

/**
 * The line under the Spend card that says what the prompt cache saved.
 *
 * The saving is the difference between billing every prompt token fresh and
 * billing the cache halves at their own rates — the only figure that turns
 * "you had some cache reads" into money. It is shown as a proportion too: a
 * dollar amount means little without the bill it came off, and "12% of your
 * bill" is the sentence that justifies leaving caching on.
 *
 * Nothing to say while there is no saving (no paid usage, or nothing cached),
 * so the card keeps its plain "Paid models only" note rather than a "$0 saved"
 * that reads like a failure.
 */
function cacheSavingSub(s) {
  const saved = s.cacheSavedMicros || 0;
  const uncached = s.uncachedCostMicros || 0;
  if (saved <= 0 || uncached <= 0) return "Paid models only";
  const pct = Math.round((saved / uncached) * 100);
  return `Cache saved ${usd(saved / 1e6)} · ${pct}% off`;
}

function tokenSplit(r) {
  const input = r.promptTokens || 0;
  const output = r.completionTokens || 0;
  const read = r.cacheReadTokens || 0;
  const write = r.cacheWriteTokens || 0;
  return { input, output, read, write, total: input + output + read + write };
}

/**
 * A request's tokens, split by the kind that was billed.
 *
 * A bare total says nothing about why one call cost more than another: a turn
 * whose prompt was served from cache is charged a fraction of a fresh one, and
 * folding the cache count into "tokens" hides exactly the number that explains
 * the bill. The total stays visible; the split sits under it.
 */
function tokenCell(r) {
  const t = tokenSplit(r);
  if (!t.total) return `<span class="muted">—</span>`;
  // Same grouping as the total above, so "2,400 cached" does not sit under a
  // "3,286" it visually disagrees with.
  const parts = [`${num(t.input)} in`, `${num(t.output)} out`];
  if (t.read) parts.push(`${num(t.read)} cached`);
  if (t.write) parts.push(`${num(t.write)} written`);
  return `
    <span class="tok-total">${num(t.total)}</span>
    <span class="tok-split">${parts.join(" · ")}</span>`;
}

/**
 * An HTTP status code as a short coloured label.
 *
 * `statusPill` above is for a combo's *health*; this is for a single request's
 * outcome, which is a code rather than a judgement — so it shows the code.
 */
function statusCell(status) {
  const ok = status >= 200 && status < 300;
  const label = !status ? "network" : String(status);
  return `<span class="${ok ? "pos" : "neg"}">${esc(label)}</span>`;
}

/**
 * The recent-activity strip, mirroring the admin Combos tab: a row of per-call
 * ticks (green ok / amber slow / red failed) under a success-rate, latency and
 * TPS summary. Returns "" when there is nothing to show yet.
 */
function activityStrip(activity) {
  if (!activity || !activity.ticks || activity.ticks.length === 0) return "";

  const ticks = activity.ticks
    .map((t) => {
      const cls = !t.ok ? "tick-err" : t.latencyMs > 20000 ? "tick-warn" : "tick-ok";
      return `<span class="tick ${cls}" title="${t.ok ? "ok" : "failed"} · ${t.latencyMs}ms"></span>`;
    })
    .join("");

  const rate = activity.successRate;
  const rateCls = rate === null ? "" : rate >= 90 ? "spark-ok" : rate >= 50 ? "spark-warn" : "spark-err";
  const lat =
    activity.avgLatencyMs >= 1000
      ? `${(activity.avgLatencyMs / 1000).toFixed(2)}s`
      : `${activity.avgLatencyMs}ms`;

  return `
    <div class="activity">
      <div class="activity-head">
        <span>Status <b class="${rateCls}">${rate === null ? "—" : `${rate}%`}</b></span>
        <span>Lat. <b>${lat}</b></span>
        <span>TPS <b>${activity.tps ? `${activity.tps}t/s` : "—"}</b></span>
      </div>
      <div class="spark">${ticks}</div>
    </div>`;
}

async function renderCatalog(target) {
  const catalog = await api("GET", "/catalog");
  state.catalog = catalog;
  const me = state.me || (await api("GET", "/me").catch(() => state.me));
  // The free-model card promises "no charge" — true, but only within the
  // account's shared free-token budget, so the banner and the per-card note say
  // so plainly rather than letting a user assume free models are unlimited.
  const ft = me?.freeTokens;
  const hasFreeCap = !!(ft && ft.limit > 0);
  const freeNote = hasFreeCap
    ? `<p class="free-note">Free within your free-token budget — shared across all free models.</p>`
    : "";

  const cards = catalog.length
    ? catalog.map((c) => `
      <div class="card">
        <div class="card-row">
          <h3>${esc(c.title || c.comboName)}</h3>
          ${c.bestValue ? `<span class="pill best-value">Best value</span>` : ""}
          <span class="pill ${c.access}">${c.access}</span>
        </div>
        ${c.description ? `<p class="muted" style="margin:.6rem 0 0">${esc(c.description)}</p>` : ""}

        <!--
          Price split by token kind, because they are billed at different rates:
          input, output, and the two cache rates. A single "per M" figure — or
          omitting the cache rates — leaves a buyer unable to work out what a
          cached turn costs, which is exactly the number that matters on a long
          conversation.
        -->
        <div class="price-row">
          ${
            c.access === "paid"
              ? `<span>Input <b>${priceUsd(c.priceInputPerMTokensUsd)}</b> / M</span>
                 <span>Output <b>${priceUsd(c.priceOutputPerMTokensUsd)}</b> / M</span>
                 ${cachePriceHtml(c)}`
              : `<span>No charge for this model</span>`
          }
        </div>
        ${c.access === "free" ? freeNote : ""}
        ${c.access === "paid" && (c.priceCacheReadPerMTokensUsd == null || c.priceCacheWritePerMTokensUsd == null)
          ? `<p class="price-footnote">* Billing default — the operator has not set this cache price.</p>`
          : ""}
        ${rateLimitsHtml(c)}

        <!--
          The id appears only when it differs from the title, and only as a
          labelled value in the block that tells you how to call the model —
          routing resolves against the id, not the title, so a user who copied
          the heading would get a 404. Shown on its own line it read as an
          internal field leaking into the UI.
        -->
        ${hasHiddenId(c.comboName) ? `
          <div class="model-call">
            <span class="model-call-label">Model id</span>
            <button class="model-call-id" onclick="copyModelId(this, '${esc(c.comboName)}')" title="Copy the id to use in a request">
              <code>${esc(c.comboName)}</code>
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5.5V3.6a1.6 1.6 0 0 0-1.6-1.6H3.6A1.6 1.6 0 0 0 2 3.6v5.3a1.6 1.6 0 0 0 1.6 1.6h1.9"/></svg>
            </button>
          </div>` : ""}

        <div class="catalog-foot">
          ${statusPill(c.status)}
          ${c.valueScore != null ? `<span class="value-score" title="Value for money">${c.valueScore}/100 value</span>` : ""}
          <button class="btn btn-sm" onclick="tryModel('${esc(c.comboName)}')">Try it</button>
        </div>
        ${activityStrip(c.activity)}
      </div>`).join("")
    : `<div class="empty-state">
         <h3>No models published</h3>
         <p>The operator has not shared any models yet. They will appear here as soon as they do.</p>
       </div>`;

  target.innerHTML = `
    <div class="view-head"><h2>Models</h2><p>Shared models you can attach to an API key, with their prices and live health.</p></div>
    ${hasFreeCap ? freeBudgetBanner(ft, me) : ""}
    <div class="cards grid grid-2">${cards}</div>
  `;
}

/**
 * A banner above the Models grid explaining the free-token budget.
 *
 * The two parts of the allowance are shown apart, because they behave
 * differently and a single merged number hides the difference:
 *
 *  - the operator's allowance, which resets on its own cadence;
 *  - tokens the user earned from tasks, which do not reset but lapse after the
 *    operator's configured number of days (never, when that is 0).
 *
 * A user reading "6M a day" cannot tell whether 1M of that is theirs to keep, so
 * the split is the point of the card, not a detail. The bar still measures the
 * total, since that is what actually gets spent against.
 */
function freeBudgetBanner(ft, me) {
  const per = ft.period === "daily" ? "a day" : ft.period === "monthly" ? "a month" : "in total";
  const used = ft.used || 0;
  const limit = ft.limit;
  const left = Math.max(0, limit - used);
  const spent = used >= limit;
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;

  const base = ft.baseLimit ?? Math.max(0, limit - (ft.earnedTokens || 0));
  const earned = ft.earnedTokens || 0;
  const expiryDays = ft.earnedExpiryDays || 0;
  // Split the spend the same way the server draws it: the operator's allowance
  // first, then earned tokens. Without this the two lines would not add up to
  // what the bar shows.
  const baseUsed = Math.min(used, base);
  const earnedUsed = Math.max(0, used - base);

  const earnedPart = earned > 0
    ? `<div class="free-part free-part-earned">
          <span class="free-part-name">Earned from tasks</span>
          <span class="free-part-value">${compactTokens(Math.max(0, earned - earnedUsed))} <em>left</em></span>
          <span class="free-part-note">${
            expiryDays > 0
              ? `Unused ones expire after ${expiryDays} day${expiryDays === 1 ? "" : "s"} — they do not reset.`
              : "Yours to keep — they do not expire."
          }</span>
        </div>`
    : "";

  const split = `
      <div class="free-allowance-parts">
        <div class="free-part">
          <span class="free-part-name">Daily allowance</span>
          <span class="free-part-value">${compactTokens(Math.max(0, base - baseUsed))} <em>of ${compactTokens(base)} left</em></span>
          <span class="free-part-note">Resets ${per}${ft.period === "lifetime" ? "" : " — unused part does not carry over"}.</span>
        </div>
        ${earnedPart}
      </div>`;

  return `
    <div class="free-budget ${spent ? "spent" : ""}">
      <div class="free-budget-head">
        <span class="free-budget-title">Free models share one budget: ${compactTokens(limit)} tokens ${per}</span>
        <span class="free-budget-count">${compactTokens(used)} used · ${spent ? "budget used up" : `${compactTokens(left)} left`}</span>
      </div>
      <div class="free-budget-bar"><i style="width:${pct}%"></i></div>
      ${split}
      <p class="free-budget-hint">${
        spent
          ? "You have used your free-token budget. Paid models still work if you have credit, or wait for it to reset."
          : "All free models draw from this same allowance. Paid models are billed to your credit instead."
      }</p>
    </div>`;
}

/**
 * Open the Playground with a model already selected.
 *
 * A model card is where someone decides a model is worth trying, so the action
 * belongs there rather than making them switch tabs and find it again in a
 * dropdown.
 */
/**
 * Copy a model id, since it is the string a client actually sends.
 *
 * The id is copied bare (no `@`): the router resolves a bare name to its combo
 * just as it does the `@name` form (see verify-gateway "a combo resolves without
 * the @ sigil"), so the user gets the cleaner string that also matches every
 * OpenAI-style client's model field without a leading sigil to trip over.
 */
window.copyModelId = async function (btn, comboName) {
  const id = comboName;
  try {
    await navigator.clipboard.writeText(id);
    toast(`Copied ${id}`);
  } catch {
    // Clipboard access is denied in some contexts; telling the user what to
    // copy is better than a silent failure.
    toast(`Copy this id: ${id}`);
  }
};

window.tryModel = function (comboName) {
  state.pendingModel = comboName;
  if (currentView === "playground") renderView("playground");
  else location.hash = "playground";
};

// ── Playground ────────────────────────────────────────────────────────────

/**
 * A try-it box: pick a shared model, type a prompt, get an answer — calling the
 * gateway's own /v1 surface, so it exercises the real path (routing, scope,
 * billing) rather than a mock.
 *
 * There is no key picker by design. The gateway settles which key the call runs
 * on server-side (see POST /playground), because the key is plumbing the user
 * has no reason to think about here: they asked for a model, not for a key.
 */
async function renderPlayground(target) {
  const catalog = await api("GET", "/catalog");
  state.catalog = catalog;

  if (!catalog.length) {
    target.innerHTML = `
      <div class="view-head"><h2>Playground</h2><p>Try a model without writing any code.</p></div>
      <div class="empty-state"><h3>No models published</h3><p>The operator hasn't shared any models yet.</p></div>`;
    return;
  }

  // A model chosen from the Models tab wins; otherwise open on a free one, so
  // typing a first message is never gated behind a balance.
  const pending = state.pendingModel ? catalog.find((c) => c.comboName === state.pendingModel) : null;
  const first = pending || catalog.find((c) => c.access !== "paid") || catalog[0];
  state.pendingModel = null;

  target.innerHTML = `
    <div class="view-head">
      <h2>Playground</h2>
      <p>Send a message through the gateway to any shared model — no code, no key to pick.</p>
    </div>

    <div class="panel pg-panel">
      <div class="pg-toolbar">
        <label class="pg-model">
          <span class="pg-model-label">Model</span>
          <select id="pgModel">${catalog.map((c) => `<option value="${esc(c.comboName)}"${c === first ? " selected" : ""}>${esc(c.title || c.comboName)}</option>`).join("")}</select>
        </label>
        <span class="pill ${first.access === "paid" ? "paid" : "free"}" id="pgAccess">${first.access === "paid" ? "paid" : "free"}</span>
      </div>
      <p class="pg-hint" id="pgNotice">Billed to your credit on a paid model · free models cost nothing.</p>

      <div class="pg-thread" id="pgThread">
        <div class="empty-state" style="padding:2rem"><p>Type a message below to try the model.</p></div>
      </div>

      <div class="pg-compose">
        <textarea id="pgInput" rows="2" placeholder="Say hello…"></textarea>
        <button class="btn btn-primary" id="pgSend" onclick="playgroundSend(this)">Send</button>
      </div>
    </div>
  `;

  // The access pill is the one thing that changes with the model, so keep it in
  // step with the select rather than re-rendering the panel.
  $("#pgModel").addEventListener("change", () => {
    const c = state.catalog.find((x) => x.comboName === $("#pgModel").value);
    const pill = $("#pgAccess");
    const paid = c?.access === "paid";
    pill.textContent = paid ? "paid" : "free";
    pill.className = `pill ${paid ? "paid" : "free"}`;
  });
  $("#pgInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      playgroundSend($("#pgSend"));
    }
  });
}

window.playgroundSend = async function (btn) {
  const input = $("#pgInput");
  const text = input.value.trim();
  if (!text) return;
  const model = $("#pgModel").value;
  const catalog = state.catalog.find((c) => c.comboName === model);
  const notice = $("#pgNotice");
  if (catalog?.access === "paid") {
    const bal = state.me?.wallet?.balanceUsd ?? 0;
    if (bal <= 0) {
      notice.textContent = "This model is paid and your balance is empty — switch to a free model, or top up on the Wallet tab.";
      return;
    }
  }
  notice.textContent = "";

  const thread = $("#pgThread");
  // Drop the placeholder once a real exchange starts.
  thread.querySelector(".empty-state")?.remove();
  const userBlock = document.createElement("div");
  userBlock.className = "pg-msg pg-user";
  userBlock.textContent = text;
  thread.appendChild(userBlock);
  const replyBlock = document.createElement("div");
  replyBlock.className = "pg-msg pg-bot";
  replyBlock.textContent = "…";
  thread.appendChild(replyBlock);
  thread.scrollTop = thread.scrollHeight;
  input.value = "";
  btn.disabled = true;

  try {
    // No key is named: the gateway picks one for this model from the user's own
    // keys (or mints one) and routes it server-side against the session.
    const data = await api("POST", "/playground", { model, prompt: text });
    // The endpoint answers 200 with `ok:false` on an upstream failure, so the
    // caller's session is not invalidated by the provider's own auth errors.
    if (data?.ok === false) {
      replyBlock.classList.add("pg-error");
      replyBlock.textContent = data.error || "Request failed.";
      return;
    }
    const answer = data?.choices?.[0]?.message?.content;
    replyBlock.textContent = answer || "(empty response)";
    const usage = data?.usage;
    if (usage) {
      const meta = document.createElement("div");
      meta.className = "pg-meta";
      meta.textContent = `${num((usage.prompt_tokens || 0) + (usage.completion_tokens || 0))} tokens`;
      thread.appendChild(meta);
    }
    // Refresh the balance shown elsewhere after a paid call.
    state.me = await api("GET", "/me").catch(() => state.me);
  } catch (err) {
    replyBlock.classList.add("pg-error");
    replyBlock.textContent = err.message;
  } finally {
    btn.disabled = false;
    thread.scrollTop = thread.scrollHeight;
  }
};

// ── Usage ────────────────────────────────────────────────────────────────

/**
 * The Usage tab's view state — range, filters, page.
 *
 * Held here rather than read from the DOM so a re-render (a filter change, a
 * page turn) keeps the rest of the selection, and kept in `location.hash` too so
 * a reload or a shared link restores the same view rather than resetting to a
 * default week.
 */
const usageState = {
  range: "7d",       // "24h" | "7d" | "30d" | "custom"
  from: "",
  to: "",
  combo: "",
  keyId: "",
  status: "",
  page: 0,
  limit: 50,
};

const RANGE_HOURS = { "24h": 24, "7d": 24 * 7, "30d": 24 * 30 };

/** Turn the Usage view state into the query string both the table and the CSV use. */
function usageQuery() {
  const p = new URLSearchParams();
  if (usageState.range === "custom") {
    if (usageState.from) p.set("from", new Date(usageState.from).toISOString());
    if (usageState.to) {
      // A date input gives a day; the user means *up to the end of* that day, so
      // the exclusive upper bound is the following midnight.
      const end = new Date(usageState.to);
      end.setDate(end.getDate() + 1);
      p.set("to", end.toISOString());
    }
  } else {
    p.set("hours", String(RANGE_HOURS[usageState.range]));
  }
  if (usageState.combo) p.set("combo", usageState.combo);
  if (usageState.keyId) p.set("keyId", usageState.keyId);
  if (usageState.status) p.set("status", usageState.status);
  return p;
}

/** Reflect the filter selection in the hash, so a reload keeps it. */
function syncUsageHash() {
  const p = usageQuery();
  p.delete("page");
  // The page is part of the view too, but it is dropped from the hash when it is
  // the first one so a plain `#usage` link does not carry a meaningless `page=0`.
  if (usageState.page > 0) p.set("page", String(usageState.page));
  history.replaceState(null, "", `#usage${p.toString() ? "?" + p.toString() : ""}`);
}

/** Read a filter selection back out of the hash on load. */
function loadUsageStateFromHash() {
  const q = location.hash.split("?")[1];
  if (!q) return;
  const p = new URLSearchParams(q);
  if (p.has("from") || p.has("to")) {
    usageState.range = "custom";
    usageState.from = (p.get("from") || "").slice(0, 10);
    usageState.to = (p.get("to") || "").slice(0, 10);
  } else if (p.get("hours")) {
    const h = Number(p.get("hours"));
    usageState.range = h === 24 ? "24h" : h === 24 * 30 ? "30d" : "7d";
  }
  usageState.combo = p.get("combo") || "";
  usageState.keyId = p.get("keyId") || "";
  usageState.status = p.get("status") || "";
  usageState.page = Math.max(0, Number(p.get("page")) || 0);
}

/**
 * Apply a filter change and repaint.
 *
 * Every change resets to the first page: staying on page 4 of a result set that
 * just shrank to one page shows an empty table, which reads as "no data" rather
 * than "you are past the end".
 */
window.usageFilter = function (patch, { resetPage = true } = {}) {
  Object.assign(usageState, patch);
  if (resetPage) usageState.page = 0;
  syncUsageHash();
  renderView("usage");
};

window.usagePage = function (delta) {
  usageState.page = Math.max(0, usageState.page + delta);
  syncUsageHash();
  renderView("usage");
};

/**
 * Download the current filter as a CSV.
 *
 * A navigation, not a fetch: the browser handles the save dialog and the
 * filename from `Content-Disposition` for free. Navigation cannot carry an
 * `Authorization` header, so the server hands out a two-minute token that opens
 * only this route — see `issueDownloadToken`.
 */
window.usageExport = async function (btn) {
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Preparing…";
  try {
    const { token } = await api("POST", "/usage/export-token");
    const q = usageQuery();
    q.set("t", token);
    // Signed, so `location.href` is a same-origin path: the token is not being
    // handed to a third party.
    location.href = `/api/portal/usage/export.csv?${q.toString()}`;
    toast("Preparing your download.");
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
};

async function renderUsage(target) {
  loadUsageStateFromHash();
  const q = usageQuery();
  const listQuery = new URLSearchParams(q);
  listQuery.set("limit", String(usageState.limit));
  listQuery.set("page", String(usageState.page));

  /**
   * The catalogue is fetched here as well as on the other tabs.
   *
   * `catalogTitle()` maps a stored combo name to its published title, and it
   * reads from `state.catalog`. On a page reached directly (a reload, a shared
   * link) nothing had populated it, so the log and the model filter fell back to
   * the internal name — the operator's shorthand leaked on exactly the tab a
   * user is most likely to bookmark.
   */
  const [data, groups, catalog] = await Promise.all([
    api("GET", `/usage?${listQuery.toString()}`),
    api("GET", `/usage/breakdown?${q.toString()}`),
    state.catalog.length ? Promise.resolve(state.catalog) : api("GET", "/catalog"),
  ]);
  state.catalog = catalog;

  const s = data.summary;
  const period = data.period;
  const hours = period.hours;
  const span = `${new Date(period.from).toLocaleDateString()} – ${new Date(period.to).toLocaleDateString()}`;

  const rows = data.logs.length
    ? data.logs.map((r) => `
      <tr>
        <td class="muted">${relTime(r.ts)}</td>
        <td>${r.combo ? esc(catalogTitle(r.combo)) : `<span class="mono">${esc(r.model)}</span>`}</td>
        <td class="muted">${esc(r.keyLabel || "—")}</td>
        <td>${statusCell(r.status)}</td>
        <td class="num">${tokenCell(r)}</td>
        <td class="num">${num(r.latencyMs)}ms</td>
      </tr>`).join("")
    : `<tr><td colspan="6" class="muted" style="text-align:center;padding:2rem">No activity in this period. Widen the date range or clear the filters.</td></tr>`;

  const first = data.total === 0 ? 0 : usageState.page * usageState.limit + 1;
  const last = Math.min(data.total, (usageState.page + 1) * usageState.limit);

  const comboOptions = [
    `<option value="">All models</option>`,
    ...data.facets.combos.map((c) => `<option value="${esc(c)}"${usageState.combo === c ? " selected" : ""}>${esc(catalogTitle(c))}</option>`),
  ].join("");
  const keyOptions = [
    `<option value="">All keys</option>`,
    ...data.facets.keys.map((k) => `<option value="${esc(k.id)}"${usageState.keyId === k.id ? " selected" : ""}>${esc(k.label)}</option>`),
  ].join("");

  target.innerHTML = `
    <div class="view-head">
      <h2>Usage</h2>
      <p>Requests, tokens and spend · ${esc(span)}</p>
    </div>

    <div class="grid grid-3">
      ${metric({
        label: "Requests", value: num(s.requests), period: metricPeriod(hours),
        sub: `${num(s.failures)} failed`,
      })}
      ${metric({
        label: "Tokens", value: num(tokenTotal(s)), period: metricPeriod(hours),
        sub: tokenSummary(s),
      })}
      ${metric({
        label: "Spend", value: spendUsd(s.spendMicros / 1e6), period: metricPeriod(hours),
        sub: cacheSavingSub(s),
      })}
    </div>

    <div class="panel">
      <div class="panel-title">Filters</div>
      <div class="usage-filters">
        <div class="seg" role="group" aria-label="Date range">
          ${["24h", "7d", "30d"].map((r) => `<button class="${usageState.range === r ? "active" : ""}" onclick="usageFilter({range:'${r}'})">${r === "24h" ? "24 hours" : r === "7d" ? "7 days" : "30 days"}</button>`).join("")}
          <button class="${usageState.range === "custom" ? "active" : ""}" onclick="usageFilter({range:'custom'})">Custom</button>
        </div>

        ${usageState.range === "custom" ? `
          <label class="control">From <input type="date" value="${esc(usageState.from)}" onchange="usageFilter({from:this.value})"></label>
          <label class="control">To <input type="date" value="${esc(usageState.to)}" onchange="usageFilter({to:this.value})"></label>
        ` : ""}

        <label class="control">Model <select onchange="usageFilter({combo:this.value})">${comboOptions}</select></label>
        <label class="control">Key <select onchange="usageFilter({keyId:this.value})">${keyOptions}</select></label>
        <label class="control">Status
          <select onchange="usageFilter({status:this.value})">
            <option value="">All</option>
            <option value="ok"${usageState.status === "ok" ? " selected" : ""}>Successful</option>
            <option value="error"${usageState.status === "error" ? " selected" : ""}>Failed</option>
          </select>
        </label>

        <span class="usage-filters-spacer"></span>
        <button class="btn btn-sm" onclick="usageExport(this)">Download CSV</button>
      </div>
    </div>

    <div class="grid grid-3" style="margin-top:1.4rem">
      ${breakdown("Spend by model", groups.byModel, {
        // The server groups on the combo name; show its published title. A
        // direct call comes back as the model id, which `catalogTitle` passes
        // through unchanged because no combo matches it.
        labelOf: (r) => (state.catalog.some((c) => c.comboName === r.name) ? catalogTitle(r.name) : r.name),
        format: (v) => usd(v / 1e6),
        amountOf: (r) => r.spendMicros,
      })}
      ${breakdown("Spend by key", groups.byKey, { format: (v) => usd(v / 1e6), amountOf: (r) => r.spendMicros })}
      ${breakdown("Per day", groups.daily, { labelOf: (r) => r.day, format: (v) => num(v) })}
    </div>

    <div class="panel">
      <div class="panel-title">Request log</div>
      <table class="tbl">
        <thead><tr><th>When</th><th>Model</th><th>Key</th><th>Status</th><th class="num">Tokens</th><th class="num">Latency</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="pager">
        <span class="pager-info">${data.total ? `Showing ${num(first)}–${num(last)} of ${num(data.total)} requests` : "No requests match these filters"}</span>
        <div class="pager-btns">
          <button class="btn btn-sm" ${usageState.page === 0 ? "disabled" : ""} onclick="usagePage(-1)">Previous</button>
          <button class="btn btn-sm" ${last >= data.total ? "disabled" : ""} onclick="usagePage(1)">Next</button>
        </div>
      </div>
    </div>
  `;
}

// ── Wallet ───────────────────────────────────────────────────────────────

async function renderWallet(target) {
  const [w] = await Promise.all([api("GET", "/wallet"), loadPaymentOptions()]);
  state.wallet = w;

  const rows = w.transactions.length
    ? w.transactions.map((t) => `
      <tr>
        <td class="muted">${relTime(t.createdAt)}</td>
        <td>${esc(txLabel(t.type))}</td>
        <td class="muted">${esc(t.ref || "")}</td>
        <td class="num ${t.amountUsd >= 0 ? "pos" : "neg"}">${t.amountUsd >= 0 ? "+" : "−"}${usd(Math.abs(t.amountUsd))}</td>
        <td class="num">${usd(t.balanceAfterUsd)}</td>
        <td class="num"><button class="btn btn-sm btn-ghost" onclick="openReceipt('${esc(t.id)}')">Receipt</button></td>
      </tr>`).join("")
    : `<tr><td colspan="6" class="muted" style="text-align:center;padding:2rem">No transactions yet. Credit added to your account will appear here.</td></tr>`;

  // The runway is the number that turns a balance into a decision, so it is
  // stated in days and dated — "~28 days" is only useful with "until roughly".
  const runwayLine = w.runwayDays === null
    ? `<span>Runway · <b>no billable activity</b></span>`
    : `<span>Runway · <b>~${w.runwayDays} days</b> (to ${new Date(Date.now() + w.runwayDays * 86400000).toLocaleDateString()})</span>`;

  const lowNote = w.lowBalanceAlertUsd != null && w.balanceUsd <= w.lowBalanceAlertUsd
    ? `<div class="notice">Your balance is at or below the ${usd(w.lowBalanceAlertUsd)} alert you set. Paid models will pause if it reaches zero; free models keep working.</div>`
    : "";

  target.innerHTML = `
    <div class="view-head"><h2>Wallet</h2><p>Balance, burn rate, and every credit movement.</p></div>

    ${bonusBanner()}

    <div class="hero">
      <p class="hero-label">Credit balance</p>
      <div class="hero-amount">${usd(w.balanceUsd)}</div>
      <div class="hero-meta">
        <span>Burn rate · <b>${w.dailyBurnUsd > 0 ? `${usd(w.dailyBurnUsd)}/day` : "—"}</b></span>
        ${runwayLine}
        <span class="hero-actions"><button class="btn btn-primary btn-sm" onclick="openTopupRequest()">Add funds</button></span>
      </div>
    </div>
    ${lowNote}

    <div class="grid grid-3">
      ${metric({ label: "Spend", value: spendUsd(w.spend7Usd), period: "7d", sub: `${spendUsd(w.spend30Usd)} over 30 days` })}
      ${metric({ label: "Added", value: usd(w.toppedUpUsd), period: "all-time", sub: `${usd(w.grantUsd)} in grants and welcome credit` })}
      ${metric({
        label: "Billed", value: usd(w.debitedUsd), period: "all-time",
        // Read from the ledger, so it is what was actually charged rather than
        // a figure derived from the balance — which would disagree with the
        // usage-derived spend shown above it.
        sub: w.refundedUsd > 0 ? `Paid models · ${usd(w.refundedUsd)} credited back` : "Paid models only",
      })}
    </div>

    <div class="panel" id="paymentsPanel"></div>
    <div class="panel" id="topupPanel"></div>

    <div class="panel">
      <div class="panel-title">Transactions</div>
      <table class="tbl">
        <thead><tr><th>When</th><th>Type</th><th>Note</th><th class="num">Amount</th><th class="num">Balance</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
  renderPaymentOrders();
  renderTopupRequests();
}

/**
 * A receipt for one ledger entry.
 *
 * Every movement of money should be explainable on its own, which is why this
 * exists even though the row already shows the same numbers: a receipt is what
 * someone forwards to whoever reconciles the bill.
 */
window.openReceipt = function (id) {
  const t = (state.wallet?.transactions || []).find((x) => x.id === id);
  if (!t) return;
  const when = new Date(t.createdAt);
  modal({
    title: "Receipt",
    sub: `${txLabel(t.type)} · ${esc(t.ref || "no reference")}`,
    fields: `
      <dl class="defs">
        <dt>Date</dt><dd>${when.toLocaleString()}</dd>
        <dt>Type</dt><dd>${esc(txLabel(t.type))}</dd>
        <dt>Reference</dt><dd class="mono">${esc(t.ref || "—")}</dd>
        <dt>Amount</dt><dd class="${t.amountUsd >= 0 ? "pos" : "neg"}">${t.amountUsd >= 0 ? "+" : "−"}${usd(Math.abs(t.amountUsd))}</dd>
        <dt>Balance after</dt><dd>${usd(t.balanceAfterUsd)}</dd>
        <dt>Transaction ID</dt><dd class="mono">${esc(t.id)}</dd>
      </dl>`,
    confirmLabel: "Close",
    info: true,
    onConfirm: async () => { closeModal(); },
  });
};

/** The user's own top-up requests, shown above the ledger on the Wallet tab. */
async function renderTopupRequests() {
  const panel = $("#topupPanel");
  if (!panel) return;
  let requests = [];
  try {
    requests = await api("GET", "/topup-requests");
  } catch {
    panel.remove();
    return;
  }
  if (!requests.length) { panel.remove(); return; }

  const rows = requests.map((r) => `
    <tr>
      <td>${relTime(r.createdAt)}</td>
      <td class="num">${usd(r.amountUsd)}</td>
      <td>${statusPill(r.status === "approved" ? "healthy" : r.status === "rejected" ? "failing" : "unused")} ${
        r.status === "pending" ? "Pending" : r.status === "approved" ? "Approved" : "Declined"
      }</td>
      <td class="muted">${esc(r.adminNote || r.message || "")}</td>
    </tr>`).join("");
  panel.innerHTML = `
    <div class="panel-title">Top-up requests</div>
    <table class="tbl"><thead><tr><th>When</th><th class="num">Amount</th><th>Status</th><th>Note</th></tr></thead><tbody>${rows}</tbody></table>`;
}

window.openTopupRequest = function () {
  // Online payment is the primary path when this install can take one; the
  // "ask the operator" form stays one click away inside it (and is the only
  // path otherwise), because some buyers have no card and some operators run
  // on bank transfer. When the operator has turned manual requests off, it is
  // never offered — online only, or a message if there is no online path either.
  const manual = state.meta?.topupRequestsEnabled !== false;
  if (state.payments?.enabled) openCheckoutDialog();
  else if (manual) openOperatorRequest();
  else toast("Top-ups are handled online. Please check back when a payment method is available.");
};

/** Ask the operator for credit: a request they approve or decline by hand. */
function openOperatorRequest() {
  const bonus = state.payments?.depositBonus;
  const bonusLine = bonus
    ? `<div class="field-note" style="color:var(--ok,#0a0)">Deposit bonus: pay ${usd(bonus.payUsd)}, get +${usd(bonus.bonusUsd)} free credit.</div>`
    : "";
  // Amounts offered relative to what this account actually spends, so the
  // default is a sensible number of days rather than a round figure that may be
  // a week or a year of usage.
  const burn = state.wallet?.dailyBurnUsd || 0;
  const presets = burn > 0
    ? [Math.ceil(burn * 30), Math.ceil(burn * 90), Math.ceil(burn * 180)].map((n) => Math.max(5, Math.ceil(n / 5) * 5))
    : [10, 25, 100];

  modal({
    title: "Add funds",
    sub: "Send the operator a top-up request. Your balance is credited when they approve it, and you are emailed either way.",
    fields: `
      <div class="field">
        <span>Quick amounts</span>
        <div class="topup-presets">
          ${presets.map((p) => `<button type="button" class="btn btn-sm" onclick="document.getElementById('mAmount').value=${p}">$${p}</button>`).join("")}
        </div>
        ${burn > 0 ? `<div class="field-note muted">Your recent burn is about ${usd(burn)}/day.</div>` : ""}
        ${bonusLine}
      </div>
      <label class="field"><span>Amount (USD)</span><input type="number" id="mAmount" min="1" step="1" value="${presets[0]}" autofocus></label>
      <label class="field"><span>Message (optional)</span><textarea id="mMsg" rows="3" placeholder="Anything the operator should know"></textarea></label>`,
    confirmLabel: "Submit request",
    onConfirm: async () => {
      const amountUsd = Number($("#mAmount").value);
      if (!(amountUsd > 0)) throw new Error("Enter an amount greater than zero.");
      await api("POST", "/topup-requests", { amountUsd, message: $("#mMsg").value.trim() });
      closeModal();
      toast("Request submitted — you will be emailed once it is reviewed.");
      renderView("wallet");
    },
  });
}

// ── Online payment ───────────────────────────────────────────────────────

/**
 * A call to the payment routes, which live beside the portal API rather than
 * under it (`/api/payments`, not `/api/portal`). Resolves to `{ ok, data }`.
 */
async function paymentApi(method, path, body) {
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(`/api/payments${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => null) };
}

/**
 * A call to the rewards routes (`/api/rewards`, beside `/api/portal`). Same
 * shape as the portal `api()` — resolves to the parsed body or throws — but
 * against the rewards prefix, so the render code reads the same either way.
 */
async function rewardsApi(method, path, body) {
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(`/api/rewards${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status}).`);
  return data;
}

/**
 * What this install can take money with, loaded at boot. An install with no
 * provider configured answers `{ enabled: false }`, and the portal behaves
 * exactly as it did before online payments existed.
 */
async function loadPaymentOptions() {
  try {
    const { ok, data } = await paymentApi("GET", "/providers");
    state.payments = ok && data ? data : { enabled: false };
  } catch {
    state.payments = { enabled: false };
  }
}

/**
 * Choose an amount and a provider, then leave for the provider's checkout.
 *
 * Only `{ provider, packId }` is sent; the server prices the checkout from its
 * own pack list, so nothing in this form can change what is charged or what is
 * credited.
 */
function openCheckoutDialog() {
  // A pack no live provider can take (under every minimum) is not offered.
  const packs = (state.payments?.packs || []).filter((p) => p.providers.some((x) => !x.unavailableReason));
  const chosen = packs.find((p) => p.recommended) || packs[0];
  if (!chosen) {
    // No pack any live provider can take. Fall back to the operator form only if
    // manual requests are enabled; otherwise there is simply nothing on offer.
    if (state.meta?.topupRequestsEnabled !== false) openOperatorRequest();
    else toast("No payment method is available right now. Please check back later.");
    return;
  }

  const methodsFor = (packId) => {
    const pack = packs.find((p) => p.id === packId);
    const first = pack?.providers.find((p) => !p.unavailableReason);
    return (pack?.providers || []).map((p) => `
      <label class="pay-method${p.unavailableReason ? " disabled" : ""}">
        <input type="radio" name="mProvider" value="${esc(p.id)}" ${p.unavailableReason ? "disabled" : ""} ${p === first ? "checked" : ""}>
        <span>${esc(p.label)}</span>
        ${p.unavailableReason ? `<span class="muted">${esc(p.unavailableReason)}</span>` : ""}
      </label>`).join("");
  };

  const bonus = state.payments?.depositBonus;
  const bonusNote = (p) => (bonus && p?.bonusUsd > 0
    ? `<div class="field-note" style="color:var(--ok,#0a0)">Bonus: +${usd(p.bonusUsd)} free credit on top — you receive ${usd(p.creditUsd + p.bonusUsd)}.</div>`
    : "");

  modal({
    title: "Add funds",
    sub: "Pay online and the credit lands on your wallet as soon as the payment provider confirms it — usually within seconds.",
    fields: `
      <div class="field">
        <span>Credit to buy (USD)</span>
        <div class="topup-presets" id="mPacks">
          ${packs.map((p) => `<button type="button" class="btn btn-sm pack-btn${p === chosen ? " active" : ""}" data-pack="${esc(p.id)}">${esc(p.label)}</button>`).join("")}
        </div>
        <div id="mBonus">${bonusNote(chosen)}</div>
        <div class="field-note muted">Any tax the provider adds is shown on its page; your wallet receives the full amount chosen${bonus ? ", plus the bonus" : ""}.</div>
      </div>
      <div class="field"><span>Pay with</span><div id="mMethods">${methodsFor(chosen.id)}</div></div>
      ${state.meta?.topupRequestsEnabled !== false ? `<p class="pay-alt">Can't pay online? <button type="button" class="pay-alt-link" id="mAskOperator">Ask the operator for credit</button></p>` : ""}`,
    confirmLabel: "Continue to payment",
    onConfirm: async () => {
      const provider = document.querySelector('input[name="mProvider"]:checked')?.value;
      const packId = document.querySelector("#mPacks .pack-btn.active")?.dataset.pack;
      if (!provider || !packId) throw new Error("Choose an amount and a payment method.");
      const { ok, data } = await paymentApi("POST", "/checkout", { provider, packId });
      if (!ok || !data?.checkoutUrl) throw new Error(data?.error || "Could not start the payment.");
      closeModal();
      location.href = data.checkoutUrl;
    },
  });

  for (const button of document.querySelectorAll("#mPacks .pack-btn")) {
    button.addEventListener("click", () => {
      document.querySelectorAll("#mPacks .pack-btn").forEach((b) => b.classList.remove("active"));
      button.classList.add("active");
      $("#mMethods").innerHTML = methodsFor(button.dataset.pack);
      const b = $("#mBonus");
      if (b) b.innerHTML = bonusNote(packs.find((p) => p.id === button.dataset.pack));
    });
  }

  // Asking the operator stays one click away for buyers who cannot pay online —
  // when the operator offers it (the link is absent when they do not).
  $("#mAskOperator")?.addEventListener("click", () => {
    closeModal();
    openOperatorRequest();
  });
}

/**
 * Read — and remove — the `?payment=` a provider sent the buyer back with,
 * pointing the portal at the wallet tab before it paints.
 */
function takePaymentReturn() {
  const params = new URLSearchParams(location.search);
  const outcome = params.get("payment");
  if (!outcome) return null;
  history.replaceState(null, "", `${location.pathname}#wallet`);
  return { outcome, orderId: params.get("order") || "" };
}

/**
 * Report how a checkout ended.
 *
 * Coming back proves nothing, so nothing is concluded from it: the server is
 * asked what the order's state is, and asked again for a while, because the
 * provider's confirmation may still be on its way. A PayPal order has moved no
 * money until it is captured, so for one of those the server is asked to
 * capture first — which it does only with PayPal's confirmation.
 */
async function reportPaymentReturn({ outcome, orderId }) {
  if (outcome === "cancel") {
    toast("Payment cancelled — nothing was charged.");
    return;
  }
  if (!orderId) return;

  let { ok, data } = await paymentApi("GET", `/orders/${encodeURIComponent(orderId)}`);
  if (!ok || !data) return;
  if (data.provider === "paypal" && data.status === "pending") {
    toast("Confirming your PayPal payment…");
    const captured = await paymentApi("POST", `/paypal/${encodeURIComponent(orderId)}/capture`);
    if (!captured.ok && captured.data?.error) toast(captured.data.error, true);
    if (captured.data?.status) data = captured.data;
  } else if (data.status === "pending" || data.status === "created") {
    toast("Waiting for the payment provider to confirm…");
  }

  // About forty seconds: a card confirms almost at once, and a slow webhook
  // gets the benefit of the doubt.
  for (let attempt = 0; attempt < 20; attempt++) {
    if (data.status === "paid" || data.status === "refunded") {
      toast(`${usd(data.creditedUsd)} added to your balance.`);
      refreshRailSummary();
      if (currentView === "wallet") renderView("wallet");
      return;
    }
    if (data.status === "failed" || data.status === "canceled") {
      toast("The payment did not go through — nothing was charged.", true);
      if (currentView === "wallet") renderView("wallet");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
    ({ ok, data } = await paymentApi("GET", `/orders/${encodeURIComponent(orderId)}`));
    if (!ok || !data) return;
  }
  toast("Still waiting on the payment provider — the credit will appear here as soon as they confirm it.", true);
}

/** The buyer's own checkouts, above the top-up requests on the Wallet tab. */
async function renderPaymentOrders() {
  const panel = $("#paymentsPanel");
  if (!panel) return;
  const { ok, data: orders } = await paymentApi("GET", "/orders").catch(() => ({ ok: false }));
  if (!ok || !Array.isArray(orders) || !orders.length) {
    panel.remove();
    return;
  }

  const DAY = 86_400_000;
  // The health pill's look with the payment's own words; `statusPill` would
  // label a paid order "Healthy".
  const pill = (cls, label) => `<span class="status status-${cls}"><span class="status-dot"></span>${esc(label)}</span>`;
  const describe = (o) => {
    if (o.status === "paid") return pill("ok", "Paid");
    if (o.status === "refunded") {
      return pill("idle", o.refundedUsd < o.creditedUsd ? `Partly refunded (${usd(o.refundedUsd)})` : "Refunded");
    }
    if (o.status === "failed") return pill("err", "Failed");
    if (o.status === "canceled") return pill("idle", "Cancelled");
    // A checkout left open past a day was abandoned, whatever the provider's
    // own expiry says; calling it "awaiting payment" forever would be wrong.
    if (Date.now() - new Date(o.createdAt).getTime() > DAY) return pill("idle", "Not completed");
    return pill("warn", "Awaiting payment");
  };
  const providerLabel = (id) => ({ waffo: "Card (Waffo)", paypal: "PayPal", stripe: "Card (Stripe)" }[id] || id);

  panel.innerHTML = `
    <div class="panel-title">Online payments</div>
    <table class="tbl"><thead><tr><th>When</th><th>Method</th><th class="num">Credit</th><th>Status</th></tr></thead><tbody>
      ${orders.map((o) => `
        <tr>
          <td>${relTime(o.createdAt)}</td>
          <td>${esc(providerLabel(o.provider))}</td>
          <td class="num">${usd(o.amountUsd)}</td>
          <td>${describe(o)}</td>
        </tr>`).join("")}
    </tbody></table>`;
}

// ── Settings (account) ─────────────────────────────────────────────────────

async function renderSettings(target) {
  const m = state.me || (await api("GET", "/me"));
  const burn = m.usage?.dailyBurnUsd || 0;
  // A suggested threshold that means something for this account: roughly a
  // week of its own burn, rather than a round number that is a day for one
  // customer and a year for another.
  const suggested = burn > 0 ? Math.max(1, Math.round(burn * 7)) : 5;

  const joined = m.createdAt ? new Date(m.createdAt).toLocaleDateString() : "—";

  target.innerHTML = `
    <div class="view-head"><h2>Settings</h2><p>Account details, billing alerts, and sign-in security.</p></div>

    <div class="panel">
      <div class="panel-title">Profile</div>
      <form id="profileForm" class="stack">
        <label class="field"><span>Display name</span><input type="text" id="pName" value="${esc(m.displayName || "")}" placeholder="Your name"></label>
        <label class="field"><span>Email</span><input type="text" value="${esc(m.email || "—")}" disabled><span class="field-note muted">Contact the operator to change the address on this account.</span></label>
        <dl class="defs">
          <dt>Account ID</dt><dd class="mono">${esc(m.id)}</dd>
          <dt>Member since</dt><dd>${esc(joined)}</dd>
        </dl>
        <div><button class="btn btn-primary btn-sm" type="submit">Save profile</button></div>
      </form>
    </div>

    <div class="panel">
      <div class="panel-title">Low-balance alert</div>
      <form id="alertForm" class="stack">
        <p class="muted" style="margin:0">
          We email you when your balance falls below this amount, once per dip.
          ${burn > 0 ? `At your current burn of ${usd(burn)}/day, ${usd(suggested)} is about a week.` : ""}
          Leave blank to turn the alert off.
        </p>
        <label class="field"><span>Threshold (USD)</span><input type="number" id="alertUsd" min="0" step="0.5" value="${m.lowBalanceAlertUsd != null ? m.lowBalanceAlertUsd : ""}" placeholder="e.g. ${suggested}"></label>
        <div><button class="btn btn-primary btn-sm" type="submit">Save alert</button></div>
      </form>
    </div>

    <div class="panel">
      <div class="panel-title">Sign-in</div>
      <form id="pwForm" class="stack">
        <p class="muted" style="margin:0">
          ${m.hasPassword
            ? "Your password is used to sign in to this portal. Rotating your API keys is separate, under API keys."
            : "You signed in with a social account. Setting a password also lets you sign in with your email address."}
        </p>
        ${m.hasPassword ? `<label class="field"><span>Current password</span><input type="password" id="pwCurrent" autocomplete="current-password"></label>` : ""}
        <label class="field"><span>New password</span><input type="password" id="pwNew" autocomplete="new-password" placeholder="At least 8 characters"></label>
        <label class="field"><span>Confirm new password</span><input type="password" id="pwConfirm" autocomplete="new-password"></label>
        <div class="auth-error" id="pwError"></div>
        <div><button class="btn btn-primary btn-sm" type="submit">${m.hasPassword ? "Change password" : "Set password"}</button></div>
      </form>
    </div>
  `;

  $("#profileForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("PATCH", "/me", { displayName: $("#pName").value.trim() });
      state.me = await api("GET", "/me");
      renderRailUser();
      toast("Profile saved.");
    } catch (err) { toast(err.message, true); }
  });

  $("#alertForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const raw = $("#alertUsd").value.trim();
    // Empty turns the alert off; the server treats 0/null the same way.
    const lowBalanceAlertUsd = raw === "" ? null : Number(raw);
    try {
      await api("PATCH", "/me", { lowBalanceAlertUsd });
      state.me = await api("GET", "/me");
      toast(lowBalanceAlertUsd ? "Alert saved." : "Alert turned off.");
    } catch (err) { toast(err.message, true); }
  });

  $("#pwForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#pwError").textContent = "";
    const next = $("#pwNew").value;
    if (next.length < 8) { $("#pwError").textContent = "Password must be at least 8 characters."; return; }
    if (next !== $("#pwConfirm").value) { $("#pwError").textContent = "The passwords don't match."; return; }
    try {
      await api("POST", "/change-password", {
        currentPassword: m.hasPassword ? $("#pwCurrent").value : "",
        newPassword: next,
      });
      toast("Password updated.");
      state.me = await api("GET", "/me");
      renderView("settings");
    } catch (err) { $("#pwError").textContent = err.message; }
  });
}

function txLabel(type) {
  return { topup: "Top-up", bonus: "Deposit bonus", debit: "Usage", adjustment: "Adjustment", signup_grant: "Welcome credit" }[type] || type;
}

// ── Gift codes ──────────────────────────────────────────────────────────────

/**
 * The gift-code tab: a box to redeem a code, and the history of what this
 * account has redeemed. A gift code grants either wallet credit or extra
 * free-model tokens; the copy stays neutral about which until one is entered.
 */
async function renderGift(target) {
  let history = [];
  try {
    history = await api("GET", "/gift-codes");
  } catch { /* leave empty; the redeem box still works */ }

  const rows = history.length
    ? history.map((r) => `
        <tr>
          <td>${relTime(r.redeemedAt)}</td>
          <td class="mono">${esc(r.code)}</td>
          <td>${r.kind === "credit"
            ? `<span class="pill paid">Credit</span>`
            : `<span class="pill free">Free tokens</span>`}</td>
          <td class="num">${r.kind === "credit" ? "+" + usd(r.creditUsd) : `${num(r.tokens)} tokens`}</td>
        </tr>`).join("")
    : `<tr><td colspan="4" class="muted" style="text-align:center;padding:2rem">Nothing redeemed yet. Enter a code above to claim it.</td></tr>`;

  target.innerHTML = `
    <div class="view-head"><h2>Gift codes</h2><p>Redeem a code to add credit or free-model tokens to this account.</p></div>

    <div class="panel">
      <div class="panel-title">Redeem a code</div>
      <div class="ref-share">
        <input type="text" id="giftCode" placeholder="XXXX-XXXX-XXXX" autocomplete="off" spellcheck="false"
               style="text-transform:uppercase;letter-spacing:.06em">
        <button class="btn btn-primary" onclick="redeemGift()">Redeem</button>
      </div>
      <p class="muted" style="margin:.7rem 0 0;font-size:12px">Each code can be redeemed once per account. A code may grant wallet credit, extra free-model tokens, or both.</p>
    </div>

    <div class="panel">
      <div class="panel-title">Redeemed</div>
      <table class="tbl"><thead><tr><th>When</th><th>Code</th><th>Type</th><th class="num">Value</th></tr></thead><tbody>${rows}</tbody></table>
    </div>
  `;
  const input = $("#giftCode");
  if (input) input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); redeemGift(); }
  });
}

window.redeemGift = async function () {
  const input = $("#giftCode");
  const code = (input?.value || "").trim();
  if (!code) { toast("Enter a gift code.", true); return; }
  try {
    const res = await api("POST", "/gift-codes/redeem", { code });
    const msg = res.kind === "credit"
      ? `Added ${usd(res.creditUsd)} credit to your wallet.`
      : `Added ${num(res.tokens)} free-model tokens to your allowance.`;
    toast(msg);
    renderView("gift");
    // The rail balance and the free-token banner both change — refresh chrome.
    refreshRailSummary();
  } catch (err) {
    toast(err.message, true);
  }
};

// ── Referral ───────────────────────────────────────────────────────────────

async function renderReferral(target) {
  const r = await api("GET", "/referral");
  state.referral = r;
  if (!r.enabled) {
    target.innerHTML = `<div class="view-head"><h2>Referral</h2></div><div class="empty-state"><h3>Not available</h3><p>The referral programme is not enabled on this gateway.</p></div>`;
    return;
  }

  const rewardLine =
    r.refereeRewardUsd > 0 && r.referrerRewardUsd > 0
      ? `Your friend gets <b>${usd(r.refereeRewardUsd)}</b> and you get <b>${usd(r.referrerRewardUsd)}</b> when they sign up.`
      : r.referrerRewardUsd > 0
        ? `You get <b>${usd(r.referrerRewardUsd)}</b> in credit for each friend who signs up.`
        : `Your friend gets <b>${usd(r.refereeRewardUsd)}</b> in credit when they sign up with your link.`;

  const invitees = r.invitees.length
    ? r.invitees.map((i) => `
        <tr>
          <td>${esc(i.displayName)}</td>
          <td class="muted">${esc(i.email || "—")}</td>
          <td>${relTime(i.createdAt)}</td>
          <td class="num ${i.rewarded ? "pos" : ""}">${
            i.rewarded
              ? (i.rewardUsd > 0 ? "+" + usd(i.rewardUsd) : "—")
              : '<span class="muted" title="A signup from an IP address you had already referred from earns no reward.">not counted</span>'
          }</td>
        </tr>`).join("")
    : `<tr><td colspan="4" class="muted" style="text-align:center;padding:2rem">No referrals yet. Share your link to get started.</td></tr>`;

  target.innerHTML = `
    <div class="view-head"><h2>Referral</h2><p>Share your link. When someone signs up with it, both accounts are credited.</p></div>

    <div class="hero">
      <p class="hero-label">You've earned</p>
      <div class="hero-amount">${usd(r.earnedUsd)}</div>
      <div class="hero-meta"><span>${r.count} friend${r.count === 1 ? "" : "s"} joined</span></div>
    </div>

    <div class="panel">
      <div class="panel-title">Your invite link</div>
      <p class="muted" style="margin:0 0 .8rem">${rewardLine}</p>
      <div class="ref-share">
        <input type="text" id="refLink" readonly value="${esc(r.link)}">
        <button class="btn btn-primary" onclick="copyReferral()">Copy link</button>
      </div>
      <p class="muted" style="margin:.7rem 0 0;font-size:12.5px">Or share your code: <span class="mono" style="color:var(--signal)">${esc(r.code)}</span></p>
      <p class="muted" style="margin:.6rem 0 0;font-size:12px">Only genuine sign-ups count: a new account from an IP address you have already referred from is recorded but earns no credit.</p>
    </div>

    <div class="panel">
      <div class="panel-title">Accounts you have referred</div>
      <table class="tbl"><thead><tr><th>Name</th><th>Email</th><th>Joined</th><th class="num">Reward</th></tr></thead><tbody>${invitees}</tbody></table>
    </div>
  `;
}

// ── Earn free tokens (survey / offer wall) ─────────────────────────────────

/**
 * The "Earn tokens" tab: a button that opens the survey wall, and the history
 * of tasks and what each paid. The wall lives on the network's site; this page
 * only opens a signed session and reports the outcome the callback recorded.
 *
 * Nothing here credits anyone — the reward arrives by the network's
 * server-to-server callback, which is why the history can lag a moment behind
 * "task complete" in the wall.
 */
async function renderRewards(target) {
  const [cfg, history] = await Promise.all([
    rewardsApi("GET", "/config").catch(() => ({ enabled: false })),
    rewardsApi("GET", "/history").catch(() => ({ events: [], kind: "tokens" })),
  ]);
  if (!cfg?.enabled) {
    target.innerHTML = `<div class="view-head"><h2>Earn free tokens</h2></div>
      <div class="empty-state"><h3>Not available</h3><p>Earning tokens by completing tasks is not enabled on this gateway.</p></div>`;
    return;
  }

  const unit = cfg.currencyName || "token";
  const isCredit = cfg.kind === "credit";
  const fmt = (units) => isCredit ? usd(units / 1e6) : `${num(units)} ${unit}${units === 1 ? "" : "s"}`;

  const statusLabel = {
    pending: '<span class="pill muted">In progress</span>',
    expired: '<span class="pill muted">Not completed</span>',
    credited: '<span class="pill paid">Paid</span>',
    screened: '<span class="pill free">Screened</span>',
    reversed: '<span class="pill muted">Reversed</span>',
  };
  // A row that never got a callback is "not completed", not "in progress"
  // forever — the server marks old ones expired at read time.
  const events = history.events || [];
  const rows = events.length
    ? events.map((e) => `
        <tr>
          <td>${relTime(e.rewardedAt || e.createdAt)}</td>
          <td>${providerLabel(e.provider)}</td>
          <td>${statusLabel[e.status] || esc(e.status)}</td>
          <td class="num">${e.status === "credited" || e.status === "reversed" ? (e.status === "reversed" ? "−" : "+") + fmt(e.rewardUnits) : "—"}</td>
          <td class="muted">${esc(e.detail || "")}</td>
        </tr>`).join("")
    : `<tr><td colspan="5" class="muted" style="text-align:center;padding:2rem">No tasks yet. Open a provider below to start earning.</td></tr>`;

  const capLine = cfg.dailyCap > 0
    ? `<span>Daily limit · ${fmt(cfg.dailyCap)}${cfg.earnedToday != null ? ` · ${fmt(Math.max(0, cfg.dailyCap - cfg.earnedToday))} left today` : ""}</span>`
    : "";

  // One card per live network: a user with several providers gets several places
  // to find a task, which is the whole point of running more than one. Each opens
  // its own wall; the button carries the network id so /start knows which.
  const networks = cfg.networks || [];
  const cards = networks.map((n) => `
    <div class="task-provider">
      <div class="task-provider-body">
        <div class="task-provider-name">${esc(n.label)}</div>
        <div class="task-provider-blurb">${esc(n.blurb || "")}</div>
      </div>
      <button class="btn btn-primary btn-sm" onclick="openRewardWall('${esc(n.id)}')">Open</button>
    </div>`).join("");

  target.innerHTML = `
    <div class="view-head"><h2>Earn free tokens</h2><p>Complete surveys and offers to earn ${isCredit ? "wallet credit" : `free-model ${unit}s`} — no payment needed.</p></div>

    <div class="hero">
      <p class="hero-label">Complete tasks, earn ${unit}s</p>
      <div class="hero-meta" style="margin-top:.4rem">
        <span>Each completed survey or offer pays into your ${isCredit ? "wallet" : "free-model allowance"}.</span>
        ${capLine}
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">Available providers</div>
      <div class="task-providers">${cards || `<p class="muted">No providers are available right now.</p>`}</div>
    </div>

    <div class="panel">
      <div class="panel-title">Your task history</div>
      <table class="tbl"><thead><tr><th>When</th><th>Provider</th><th>Status</th><th class="num">Earned</th><th>Note</th></tr></thead><tbody>${rows}</tbody></table>
    </div>
  `;
}

/** The human name for a reward network id, for the history table. */
function providerLabel(id) {
  const n = (state.rewards?.networks || []).find((x) => x.id === id);
  if (n) return esc(n.label);
  return esc(id);
}

/**
 * Open a wall session on one network and send the user to its survey wall.
 *
 * The tab is opened synchronously (inside the click) so a popup blocker lets it
 * through, then pointed at the signed link once the session comes back. If the
 * tab was blocked, the same tab navigates instead. `network` picks which
 * provider to open; the server refuses one that is not live.
 */
window.openRewardWall = async function (network) {
  const tab = window.open("", "_blank");
  try {
    const res = await rewardsApi("POST", "/start", network ? { network } : {});
    if (!res?.url) throw new Error("Could not open the tasks page.");
    if (tab) {
      try { tab.opener = null; } catch { /* some browsers refuse; harmless */ }
      tab.location.href = res.url;
      toast("Tasks opened in a new tab. Rewards arrive automatically when you finish one.");
    } else {
      location.href = res.url;
    }
  } catch (err) {
    if (tab) tab.close();
    toast(err.message, true);
  }
};

window.copyReferral = async function () {
  const link = document.getElementById("refLink")?.value;
  if (!link) return;
  try { await navigator.clipboard.writeText(link); toast("Invite link copied"); }
  catch {
    const el = document.getElementById("refLink");
    el.select(); document.execCommand("copy"); toast("Invite link copied");
  }
};

/**
 * The display name for a combo, from the loaded catalog.
 *
 * Every user-facing surface uses this rather than the stored name: the title is
 * the published, human label ("Deepseek-v4.1-flash"), and the combo name is an
 * internal id ("trolygv_deepseek") that happens to leak operator shorthand. A
 * dashboard that shows the internal id next to every model looks unfinished
 * even where the id is accurate.
 *
 * The id is *not* useless, though — routing resolves a request against the combo
 * name, not the title, so it is the string a client must send. It is therefore
 * surfaced as a labelled "model id" where the user is being told how to call the
 * model, and nowhere else.
 */
function catalogTitle(comboName) {
  const entry = state.catalog.find((c) => c.comboName === comboName);
  // A combo in a log row may have since been unpublished; fall back to the id
  // rather than showing nothing, since that is still what the request used.
  return entry ? entry.title || entry.comboName : comboName;
}

/** True when a combo's stored name differs from its published title. */
function hasHiddenId(comboName) {
  const entry = state.catalog.find((c) => c.comboName === comboName);
  return Boolean(entry && entry.title && entry.title !== entry.comboName);
}

/**
 * The cache prices for a model, as the catalog shows them.
 *
 * A cache read is billed per million cached input tokens, and a cache write on
 * top of the input rate, so neither can be inferred from the headline input
 * price by the reader.
 *
 * When the operator has not set a cache price, billing does *not* charge zero:
 * `costMicros` falls back to a tenth of input for a read and input × 1.25 for a
 * write. Showing "—" in that case would understate what a cached turn actually
 * costs, so the effective figure is shown and marked as the default. The
 * arithmetic mirrors `costMicros` in src/store/userRepos.ts — if that ratio ever
 * changes, this must change with it.
 */
/**
 * The combo's rate ceilings, when the operator set any.
 *
 * Both are null when unset (the gateway then applies the platform default, or
 * no token cap at all), so a model with no limits draws nothing — an empty
 * "Unlimited / Unlimited" line on every card would just be noise. When a cap is
 * set it is worth saying plainly: a user who hits a 429 mid-session can see the
 * number they crossed instead of guessing.
 */
function rateLimitsHtml(model) {
  const rpm = Number(model.rpmLimit) || 0;
  const tpm = Number(model.tpmLimit) || 0;
  if (!rpm && !tpm) return "";
  const parts = [];
  if (rpm) parts.push(`<span title="Per API key">Requests <b>${num(rpm)}</b> / min</span>`);
  if (tpm) parts.push(`<span title="Across all callers of this model">Tokens <b>${num(tpm)}</b> / min</span>`);
  return `<div class="rate-limits">${parts.join("")}</div>`;
}

function cachePriceHtml(model) {
  const input = Number(model.priceInputPerMTokensUsd) || 0;
  const readSet = model.priceCacheReadPerMTokensUsd != null;
  const writeSet = model.priceCacheWritePerMTokensUsd != null;
  const read = readSet ? Number(model.priceCacheReadPerMTokensUsd) : input / 10;
  const write = writeSet ? Number(model.priceCacheWritePerMTokensUsd) : input * 1.25;

  // A free-write upstream (OpenAI-shaped logs carry no write count) charges
  // nothing for the write side, so say that rather than "$0.00 / M".
  const writeLabel = write > 0
    ? `<span${writeSet ? "" : ' class="price-default" title="Operator has not set a cache-write price; this is the billing default (input × 1.25)."'}>Cache write <b>${priceUsd(write)}</b> / M${writeSet ? "" : " *"}</span>`
    : "";

  return `
    <span${readSet ? "" : ' class="price-default" title="Operator has not set a cache-read price; this is the billing default (input ÷ 10)."'}>Cache read <b>${priceUsd(read)}</b> / M${readSet ? "" : " *"}</span>
    ${writeLabel}`;
}

// ── Modal helpers ──────────────────────────────────────────────────────────

function modal({ title, sub, fields, confirmLabel, onConfirm, wide, info, icon, tone }) {
  const root = $("#modalRoot");
  // An "info" modal has nothing to cancel — it shows one dismissing button.
  const actions = info
    ? `<button type="submit" class="btn btn-primary">${esc(confirmLabel || "Close")}</button>`
    : `<button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
       <button type="submit" class="btn btn-primary">${esc(confirmLabel)}</button>`;
  // An optional leading badge gives a status modal (error/notice) a focal point
  // instead of a bare heading; `tone` colours the badge ring and glyph.
  const badge = icon
    ? `<div class="modal-badge modal-badge-${tone || "accent"}" aria-hidden="true">${icon}</div>`
    : "";
  /**
   * A dialog closes only through an explicit control — its × or one of its
   * buttons. A stray click on the backdrop used to dismiss it, which threw away
   * a half-filled form (a key being created, a password being changed) with no
   * way to get it back. There is deliberately no backdrop or Escape handler.
   */
  root.innerHTML = `
    <div class="modal-backdrop" id="modalBackdrop">
      <div class="modal${wide ? " modal-wide" : ""}${icon ? " modal-status" : ""}" role="dialog" aria-modal="true">
        <button type="button" class="modal-close" aria-label="Close dialog" title="Close" onclick="closeModal()">&times;</button>
        ${badge}
        <h3>${esc(title)}</h3>
        ${sub ? `<p class="modal-sub">${esc(sub)}</p>` : ""}
        <form id="modalForm">${fields}<div class="modal-error" id="modalError"></div>
          <div class="modal-actions">${actions}</div>
        </form>
      </div>
    </div>`;
  $("#modalForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#modalError").textContent = "";
    try { await onConfirm(); } catch (err) { $("#modalError").textContent = err.message; }
  });
}

const ICON_ALERT = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="13"/><line x1="12" y1="16.5" x2="12" y2="16.6"/></svg>';

/**
 * A sign-in failure, shown as a proper modal rather than a bare server page.
 *
 * Reached from the OAuth callback's `#error=` fragment: the raw HTML page it used
 * to render was a dead end, so the message now comes back to the SPA and is
 * dressed like every other notice here.
 */
function showErrorModal(message) {
  modal({
    title: "Sign-in failed",
    sub: message || "Something went wrong signing you in. Please try again.",
    fields: "",
    confirmLabel: "Try again",
    info: true,
    icon: ICON_ALERT,
    tone: "danger",
    onConfirm: async () => {
      closeModal();
      showAuth("login");
    },
  });
}

function confirmModal(title, sub, onConfirm) {
  modal({ title, sub, fields: "", confirmLabel: "Confirm", onConfirm });
}

function closeModal() { $("#modalRoot").innerHTML = ""; }
window.closeModal = closeModal;

// ── Boot ─────────────────────────────────────────────────────────────────

(async function init() {
  // A social login redirect delivers the token in the URL fragment.
  if (location.hash.startsWith("#token=")) {
    const token = decodeURIComponent(location.hash.slice("#token=".length));
    history.replaceState(null, "", location.pathname);
    onAuthenticated(token);
    return;
  }

  // A social login the server could not complete comes back as #error=<message>.
  // Capture it now; it is shown in a modal further down, once the login screen is
  // populated with social buttons and branding, rather than the raw page the
  // callback used to render.
  let oauthErrorMsg = "";
  if (location.hash.startsWith("#error=")) {
    oauthErrorMsg = decodeURIComponent(location.hash.slice("#error=".length));
    history.replaceState(null, "", location.pathname);
  }

  // A payment provider sending the buyer back lands on /?payment=…; take that
  // off the URL now, so a reload cannot report the same checkout twice.
  const paymentReturn = takePaymentReturn();

  // A referral link is /#ref=<code>: capture it, switch to the register view,
  // and replay it when the account is created. Stored before auth so it survives
  // even if the visitor already has a session (they may register a second time).
  if (location.hash.startsWith("#ref=")) {
    state.pendingReferral = decodeURIComponent(location.hash.slice("#ref=".length));
    history.replaceState(null, "", location.pathname);
  }

  try {
    state.providers = await api("GET", "/providers", null, false);
  } catch {
    state.providers = { social: [] };
  }
  renderSocial();
  // Fill the sign-in aside's sample curl with the real domain even before login,
  // and learn whether referral is on (for the register-view note).
  await loadMeta();
  // A captured referral code opens the register view straight away — unless the
  // admin has closed sign-ups, in which case there is nothing to open.
  setAuthMode(
    state.pendingReferral && state.meta?.referralEnabled && registrationEnabled() ? "register" : "login"
  );

  // A failed social login: now that the login screen is fully built (social
  // buttons, branding), open the notice modal over it.
  if (oauthErrorMsg) {
    state.authMode = "login";
    setAuthMode("login");
    showAuth("login");
    showErrorModal(oauthErrorMsg);
    return;
  }

  // A password-reset email links to /#reset=<code> — open the reset screen with
  // the code prefilled rather than treating it as a login.
  if (location.hash.startsWith("#reset=")) {
    const code = decodeURIComponent(location.hash.slice("#reset=".length));
    history.replaceState(null, "", location.pathname);
    showAuth();
    openResetPassword(code);
    return;
  }

  if (state.token) {
    $("#landing").classList.add("hidden");
    $("#auth").classList.add("hidden");
    $("#app").classList.remove("hidden");
    await bootApp();
    if (paymentReturn) await reportPaymentReturn(paymentReturn);
  } else if (paymentReturn) {
    // Signed out while at the provider (or returned in another browser): the
    // order is waiting on the Wallet tab after sign-in.
    showAuth("login");
    toast("Sign in to see whether your payment went through.");
  } else if (state.pendingReferral && state.meta?.referralEnabled && registrationEnabled()) {
    // An invite link jumps straight to sign-up rather than the landing.
    showAuth("register");
  } else {
    // A logged-out visitor sees the marketing landing first.
    showLanding();
  }
})();
