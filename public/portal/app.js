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
}

/**
 * Fill the sign-in aside's sample curl with the real base URL, so a signed-out
 * visitor sees the actual domain rather than the "https://…" placeholder. Uses
 * the same @deepseek-v4.1-flash example model as the placeholder.
 */
function updateAsideCode() {
  const base = state.meta?.baseUrl || `${location.origin}/v1`;
  const aside = document.getElementById("asideCode");
  if (aside) {
    aside.textContent =
      `curl ${base}/chat/completions \\\n` +
      `  -H "Authorization: Bearer br_…" \\\n` +
      `  -d '{"model":"@deepseek-v4.1-flash","messages":[…]}'`;
  }
  const landing = document.getElementById("landingCode");
  if (landing) {
    landing.textContent =
      `curl ${base}/chat/completions \\\n` +
      `  -H "Authorization: Bearer br_…" \\\n` +
      `  -d '{"model":"@deepseek-v4.1-flash",\n` +
      `       "messages":[{"role":"user",\n` +
      `                    "content":"Hello"}]}'`;
  }
}

/** Put the operator's brand name into the landing chrome and page title. */
function applyBrand() {
  const brand = state.meta?.brandName;
  if (!brand) return;
  document.title = `${brand} — developer portal`;
  const set = (id) => { const el = document.getElementById(id); if (el) el.textContent = brand; };
  set("landingBrand");
  set("landingFootBrand");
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
    b.onclick = () => { location.href = `/api/portal/oauth/${p}/start`; };
    wrap.appendChild(b);
  }
}

function showAuth(mode) {
  $("#landing")?.classList.add("hidden");
  $("#auth").classList.remove("hidden");
  $("#app").classList.add("hidden");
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
}
window.showLanding = showLanding;

window.scrollToPricing = function (e) {
  e?.preventDefault?.();
  document.getElementById("pricing")?.scrollIntoView({ behavior: "smooth", block: "start" });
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
          ? `${usd(c.priceInputPerMTokensUsd)} <span class="muted" style="font-size:12px">/ M in</span> · ${usd(c.priceOutputPerMTokensUsd)} <span class="muted" style="font-size:12px">/ M out</span>`
          : "Free"
      }</div>
    </div>`).join("");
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
  $("#switchPrompt").textContent = register ? "Already have an account?" : "New here?";
  $("#authToggle").textContent = register ? "Sign in" : "Create an account";
  $("#authPassword").autocomplete = register ? "new-password" : "current-password";
  // Forgot-password and remember-me only make sense on the sign-in view.
  const authRow = document.querySelector(".auth-row");
  if (authRow) authRow.style.display = register ? "none" : "";
  // A referral note appears on the register view when a code is in hand.
  const refNote = document.getElementById("authReferral");
  if (refNote) refNote.hidden = !(register && state.pendingReferral && state.meta?.referralEnabled);
  $("#authError").textContent = "";
}

$("#authToggle").addEventListener("click", () => setAuthMode(state.authMode === "login" ? "register" : "login"));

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
    const path = state.authMode === "register" ? "/register" : "/login";
    const body = state.authMode === "register"
      ? { email, password, displayName, referralCode: state.pendingReferral || undefined }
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
const VIEWS = ["overview", "keys", "catalog", "playground", "usage", "wallet", "referral", "settings"];

/** The view a hash names, or "overview" when it names nothing usable. */
function viewFromHash() {
  const name = location.hash.replace(/^#/, "");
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
  try {
    state.me = await api("GET", "/me");
  } catch (err) {
    toast(err.message, true);
    return;
  }
  renderRailUser();
  // Show the Referral tab only when the program is on for this user.
  await refreshReferralNav();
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

function renderRailUser() {
  $("#railUser").textContent = state.me?.email || state.me?.displayName || "Signed in";
}

async function renderView(view) {
  const target = $(`#view-${view}`);
  target.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    if (view === "overview") await renderOverview(target);
    else if (view === "keys") await renderKeys(target);
    else if (view === "catalog") await renderCatalog(target);
    else if (view === "playground") await renderPlayground(target);
    else if (view === "usage") await renderUsage(target);
    else if (view === "wallet") await renderWallet(target);
    else if (view === "referral") await renderReferral(target);
    else if (view === "settings") await renderSettings(target);
  } catch (err) {
    target.innerHTML = `<div class="empty-state"><h3>Could not load</h3><p>${esc(err.message)}</p></div>`;
  }
}

// ── Overview ─────────────────────────────────────────────────────────────

async function renderOverview(target) {
  state.me = await api("GET", "/me");
  const m = state.me;
  const bal = m.wallet.balanceUsd;
  const [dollars, cents] = usd(bal).replace("$", "").split(".");
  const spend24 = m.usage.last24.spendUsd;
  const runway = m.usage.runwayDays;
  let dotClass = "";
  let statusText = "Healthy";
  if (bal <= 0) { dotClass = "empty"; statusText = "Empty"; }
  else if (runway !== null && runway < 7) { dotClass = "low"; statusText = "Low"; }

  const keys = await api("GET", "/keys");
  const firstKey = keys[0];
  const catalog = await api("GET", "/catalog");
  state.catalog = catalog;
  const base = state.meta?.baseUrl || `${location.origin}/v1`;
  const model = catalog[0]?.comboName ? `@${catalog[0].comboName}` : "@deepseek-v4.1-flash";
  const keyToken = firstKey ? firstKey.keyPreview : "br_…";

  target.innerHTML = `
    <div class="view-head">
      <h2>Hello${m.displayName ? `, ${esc(m.displayName.split(" ")[0])}` : ""}</h2>
      <p>Your gateway at a glance.</p>
    </div>

    <div class="hero">
      <p class="hero-label">Credit remaining</p>
      <div class="hero-amount">$${esc(dollars)}<span class="cents">.${esc(cents)}</span></div>
      <div class="hero-meta">
        <span class="hero-status"><span class="dot ${dotClass}"></span>${statusText}</span>
        <span>Last 24h · <b>${usd(spend24)}</b></span>
        <span>Runway · <b>${runway === null ? "—" : `~${runway}d`}</b></span>
      </div>
    </div>

    <div class="grid grid-3">
      <div class="stat"><p class="stat-label">Requests (24h)</p><div class="stat-value">${num(m.usage.last24.requests)}</div><p class="stat-sub">${num(m.usage.last24.failures)} failed</p></div>
      <div class="stat"><p class="stat-label">Tokens (24h)</p><div class="stat-value">${num(m.usage.last24.promptTokens + m.usage.last24.completionTokens)}</div><p class="stat-sub">in + out</p></div>
      <div class="stat"><p class="stat-label">Total spend</p><div class="stat-value">${usd(m.usage.total.spendUsd)}</div><p class="stat-sub">${num(m.usage.total.requests)} requests all-time</p></div>
    </div>

    <div class="panel quickstart">
      <div class="panel-title">First request${firstKey ? "" : " — create a key to begin"}</div>
      <pre>curl <span class="tok">${esc(base)}</span>/chat/completions \\
  -H "Authorization: Bearer <span class="tok">${esc(keyToken)}</span>" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"<span class="tok">${esc(model)}</span>","messages":[{"role":"user","content":"Hello"}]}'</pre>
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
    <div class="view-head"><h2>API keys</h2><p>Each key carries the models you attach to it. A key is shown once — copy it then.</p></div>
    <div class="toolbar"><span></span><button class="btn btn-primary" onclick="openCreateKey()">Create key</button></div>
    <div class="cards">${list}</div>
  `;
}

function keyCard(k, usage) {
  const combos = (k.allowedCombos || []).length
    ? k.allowedCombos.map((c) => `<span class="chip">${esc(catalogTitle(c))}</span>`).join("")
    : `<span class="chip chip-all">All public models</span>`;
  // A compact usage line from the per-key rollup (last 30 days).
  const used = usage
    ? `${num(usage.requests)} requests · ${num(usage.tokens)} tokens · ${usd(usage.spendUsd)} · last used ${relTime(k.lastUsedAt)}`
    : `${num(k.requestCount)} requests · last used ${relTime(k.lastUsedAt)}`;
  return `
    <div class="card">
      <div class="card-row">
        <div>
          <h3>${esc(k.label)} ${k.enabled ? "" : '<span class="pill off">disabled</span>'}</h3>
          <div class="mono muted">${esc(k.keyPreview)}</div>
        </div>
        <div style="display:flex;gap:.4rem;flex-wrap:wrap">
          <button class="btn btn-sm" onclick="openKeyDetail('${esc(k.id)}')">Usage</button>
          <button class="btn btn-sm btn-ghost" onclick="openAttach('${esc(k.id)}')">Models</button>
          <button class="btn btn-sm btn-ghost" onclick="rotateKey('${esc(k.id)}')">Rotate</button>
          <button class="btn btn-sm btn-danger" onclick="deleteKey('${esc(k.id)}')">Delete</button>
        </div>
      </div>
      <div style="margin-top:.7rem">${combos}</div>
      <div class="muted" style="margin-top:.7rem;font-size:12.5px">${used}</div>
    </div>
  `;
}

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
          <td>${l.combo ? `<span class="mono">@${esc(l.combo)}</span>` : esc(l.model)}</td>
          <td>${statusPill(l.status)}</td>
          <td class="num">${num(l.promptTokens + l.completionTokens)}</td>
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
        <div class="stat"><div class="stat-label">Tokens</div><div class="stat-value">${num(t.promptTokens + t.completionTokens)}</div></div>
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
      <div class="field">
        <span>Models</span>
        ${comboChecklist(catalog, new Set())}
        <div class="field-note muted">Unchecked = all public models.</div>
      </div>`,
    confirmLabel: "Create key",
    onConfirm: async () => {
      const label = $("#mKeyLabel").value.trim() || "My key";
      const allowedCombos = [...document.querySelectorAll(".checklist input:checked")].map((i) => i.value);
      const data = await api("POST", "/keys", { label, allowedCombos });
      closeModal();
      revealKey(data.key);
      renderView("keys");
    },
  });
};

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
          <div class="muted mono">${c.access === "paid" ? `${usd(c.priceInputPerMTokensUsd)}/${usd(c.priceOutputPerMTokensUsd)} per M in/out` : "Free"}</div>
        </div>
      </label>`)
    .join("")}</div>`;
}

function revealKey(key) {
  modal({
    title: "Key created",
    sub: "Copy it now — it will not be shown again.",
    fields: `<div class="reveal" id="revealKey">${esc(key)}</div>`,
    confirmLabel: "Copy & close",
    onConfirm: async () => {
      try { await navigator.clipboard.writeText(key); toast("Key copied to clipboard"); } catch { /* ignore */ }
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
      toast("Models updated");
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
    toast("Key deleted");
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
  const cards = catalog.length
    ? catalog.map((c) => `
      <div class="card">
        <div class="card-row">
          <h3>${esc(c.title || c.comboName)}</h3>
          <span class="pill ${c.access}">${c.access}</span>
        </div>
        ${c.description ? `<p class="muted" style="margin:.6rem 0 0">${esc(c.description)}</p>` : ""}
        <div class="catalog-foot">
          ${statusPill(c.status)}
          <span class="muted" style="font-size:12.5px">${
            c.access === "paid"
              ? `${usd(c.priceInputPerMTokensUsd)} / ${usd(c.priceOutputPerMTokensUsd)} per M`
              : "Free to use"
          }</span>
        </div>
        ${activityStrip(c.activity)}
      </div>`).join("")
    : `<div class="empty-state"><h3>No models published</h3><p>The operator hasn't shared any models yet. Check back soon.</p></div>`;

  target.innerHTML = `
    <div class="view-head"><h2>Models</h2><p>Shared models you can attach to a key.</p></div>
    <div class="cards grid grid-2">${cards}</div>
  `;
}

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

  // Open on a free model when there is one: typing a first message should never
  // be gated behind a balance.
  const first = catalog.find((c) => c.access !== "paid") || catalog[0];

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

async function renderUsage(target) {
  const data = await api("GET", "/usage?hours=168");
  const s = data.summary;
  const rows = data.logs.length
    ? data.logs.map((r) => `
      <tr>
        <td>${relTime(r.ts)}</td>
        <td class="mono">${esc(r.combo ? "@" + r.combo : r.model)}</td>
        <td class="${r.status >= 200 && r.status < 300 ? "pos" : "neg"}">${r.status}</td>
        <td class="num">${num(r.promptTokens + r.completionTokens)}</td>
        <td class="num">${num(r.latencyMs)}ms</td>
      </tr>`).join("")
    : `<tr><td colspan="5" class="muted" style="text-align:center;padding:2rem">No requests in the last 7 days.</td></tr>`;

  target.innerHTML = `
    <div class="view-head"><h2>Usage</h2><p>Your requests over the last 7 days.</p></div>
    <div class="grid grid-3">
      <div class="stat"><p class="stat-label">Requests</p><div class="stat-value">${num(s.requests)}</div><p class="stat-sub">${num(s.failures)} failed</p></div>
      <div class="stat"><p class="stat-label">Tokens</p><div class="stat-value">${num(s.promptTokens + s.completionTokens)}</div><p class="stat-sub">${num(s.promptTokens)} in · ${num(s.completionTokens)} out</p></div>
      <div class="stat"><p class="stat-label">Spend</p><div class="stat-value">${usd(s.spendMicros / 1e6)}</div><p class="stat-sub">on paid models</p></div>
    </div>
    <div class="panel">
      <div class="panel-title">Recent requests</div>
      <table class="tbl"><thead><tr><th>When</th><th>Model</th><th>Status</th><th class="num">Tokens</th><th class="num">Latency</th></tr></thead><tbody>${rows}</tbody></table>
    </div>
  `;
}

// ── Wallet ───────────────────────────────────────────────────────────────

async function renderWallet(target) {
  const w = await api("GET", "/wallet");
  state.wallet = w;
  const rows = w.transactions.length
    ? w.transactions.map((t) => `
      <tr>
        <td>${relTime(t.createdAt)}</td>
        <td>${esc(txLabel(t.type))}</td>
        <td class="mono muted">${esc(t.ref || "")}</td>
        <td class="num ${t.amountUsd >= 0 ? "pos" : "neg"}">${t.amountUsd >= 0 ? "+" : ""}${usd(t.amountUsd)}</td>
        <td class="num">${usd(t.balanceAfterUsd)}</td>
      </tr>`).join("")
    : `<tr><td colspan="5" class="muted" style="text-align:center;padding:2rem">No transactions yet.</td></tr>`;

  target.innerHTML = `
    <div class="view-head"><h2>Wallet</h2><p>Your credit balance and its history.</p></div>
    <div class="hero">
      <p class="hero-label">Balance</p>
      <div class="hero-amount">${usd(w.balanceUsd)}</div>
      <div class="hero-meta"><button class="btn btn-primary btn-sm" onclick="openTopupRequest()">Request more credit</button></div>
    </div>
    <div class="panel" id="topupPanel"></div>
    <div class="panel">
      <div class="panel-title">Transactions</div>
      <table class="tbl"><thead><tr><th>When</th><th>Type</th><th>Note</th><th class="num">Amount</th><th class="num">Balance</th></tr></thead><tbody>${rows}</tbody></table>
    </div>
  `;
  renderTopupRequests();
}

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
  modal({
    title: "Request more credit",
    sub: "Send the operator a request. They'll top up your account and you'll get an email.",
    fields: `
      <label class="field"><span>Amount (USD)</span><input type="number" id="mAmount" min="1" step="1" value="10" autofocus></label>
      <label class="field"><span>Message (optional)</span><textarea id="mMsg" rows="3" placeholder="Anything the operator should know"></textarea></label>`,
    confirmLabel: "Send request",
    onConfirm: async () => {
      const amountUsd = Number($("#mAmount").value);
      if (!(amountUsd > 0)) throw new Error("Enter an amount greater than zero.");
      await api("POST", "/topup-requests", { amountUsd, message: $("#mMsg").value.trim() });
      closeModal();
      toast("Request sent — the operator will be in touch.");
      renderView("wallet");
    },
  });
};

// ── Settings (account) ─────────────────────────────────────────────────────

async function renderSettings(target) {
  const m = state.me || (await api("GET", "/me"));
  target.innerHTML = `
    <div class="view-head"><h2>Settings</h2><p>Your account.</p></div>

    <div class="panel">
      <div class="panel-title">Profile</div>
      <form id="profileForm" class="stack">
        <label class="field"><span>Display name</span><input type="text" id="pName" value="${esc(m.displayName || "")}" placeholder="Your name"></label>
        <label class="field"><span>Email</span><input type="text" value="${esc(m.email || "—")}" disabled></label>
        <div><button class="btn btn-primary btn-sm" type="submit">Save profile</button></div>
      </form>
    </div>

    <div class="panel">
      <div class="panel-title">Low-balance alert</div>
      <form id="alertForm" class="stack">
        <p class="muted" style="margin:0">Email me when my credit falls below this amount. Leave blank to turn off. Needs email set up by the operator.</p>
        <label class="field"><span>Threshold (USD)</span><input type="number" id="alertUsd" min="0" step="0.5" value="${m.lowBalanceAlertUsd != null ? m.lowBalanceAlertUsd : ""}" placeholder="e.g. 5"></label>
        <div><button class="btn btn-primary btn-sm" type="submit">Save alert</button></div>
      </form>
    </div>

    <div class="panel">
      <div class="panel-title">${m.hasPassword ? "Change password" : "Set a password"}</div>
      <form id="pwForm" class="stack">
        ${m.hasPassword ? `<label class="field"><span>Current password</span><input type="password" id="pwCurrent" autocomplete="current-password"></label>` : `<p class="muted" style="margin:0 0 .4rem">You signed in with a social account. Set a password to also sign in with email.</p>`}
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
  return { topup: "Top-up", debit: "Usage", adjustment: "Adjustment", signup_grant: "Welcome credit" }[type] || type;
}

// ── Referral ───────────────────────────────────────────────────────────────

async function renderReferral(target) {
  const r = await api("GET", "/referral");
  state.referral = r;
  if (!r.enabled) {
    target.innerHTML = `<div class="view-head"><h2>Referral</h2></div><div class="empty-state"><h3>Not available</h3><p>The referral program is currently turned off.</p></div>`;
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
    : `<tr><td colspan="4" class="muted" style="text-align:center;padding:2rem">No referrals yet — share your link to get started.</td></tr>`;

  target.innerHTML = `
    <div class="view-head"><h2>Referral</h2><p>Invite friends, earn credit.</p></div>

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
      <div class="panel-title">People you've referred</div>
      <table class="tbl"><thead><tr><th>Name</th><th>Email</th><th>Joined</th><th class="num">Reward</th></tr></thead><tbody>${invitees}</tbody></table>
    </div>
  `;
}

window.copyReferral = async function () {
  const link = document.getElementById("refLink")?.value;
  if (!link) return;
  try { await navigator.clipboard.writeText(link); toast("Invite link copied"); }
  catch {
    const el = document.getElementById("refLink");
    el.select(); document.execCommand("copy"); toast("Invite link copied");
  }
};

/** The display title for a combo name, from the loaded catalog; falls back to @name. */
function catalogTitle(comboName) {
  const entry = state.catalog.find((c) => c.comboName === comboName);
  return entry ? entry.title || entry.comboName : `@${comboName}`;
}

// ── Modal helpers ──────────────────────────────────────────────────────────

function modal({ title, sub, fields, confirmLabel, onConfirm, wide, info }) {
  const root = $("#modalRoot");
  // An "info" modal has nothing to cancel — it shows one dismissing button.
  const actions = info
    ? `<button type="submit" class="btn btn-primary">${esc(confirmLabel || "Close")}</button>`
    : `<button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
       <button type="submit" class="btn btn-primary">${esc(confirmLabel)}</button>`;
  root.innerHTML = `
    <div class="modal-backdrop" id="modalBackdrop">
      <div class="modal${wide ? " modal-wide" : ""}" role="dialog" aria-modal="true">
        <h3>${esc(title)}</h3>
        ${sub ? `<p class="modal-sub">${esc(sub)}</p>` : ""}
        <form id="modalForm">${fields}<div class="modal-error" id="modalError"></div>
          <div class="modal-actions">${actions}</div>
        </form>
      </div>
    </div>`;
  $("#modalBackdrop").addEventListener("click", (e) => { if (e.target.id === "modalBackdrop") closeModal(); });
  $("#modalForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#modalError").textContent = "";
    try { await onConfirm(); } catch (err) { $("#modalError").textContent = err.message; }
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
  // A captured referral code opens the register view straight away.
  setAuthMode(state.pendingReferral && state.meta?.referralEnabled ? "register" : "login");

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
    bootApp();
  } else if (state.pendingReferral && state.meta?.referralEnabled) {
    // An invite link jumps straight to sign-up rather than the landing.
    showAuth("register");
  } else {
    // A logged-out visitor sees the marketing landing first.
    showLanding();
  }
})();
