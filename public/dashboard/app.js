/* brouter dashboard */

const state = {
  password: sessionStorage.getItem("brouter_pw") || "",
  registry: [],
  connections: [],
  // Which provider tile is open in the Connections tab (null = the grid).
  selectedProvider: null,
  // Sort order for the provider grid: "name" | "recent" | "oldest".
  connectionsSortOrder: (() => { try { const s = localStorage.getItem("brouter_conn_sort"); return ["name","recent","oldest"].includes(s) ? s : "name"; } catch { return "name"; } })(),
  // Free-text filter for the provider grid. In-memory only: it is a view of the
  // list already fetched, so it needs no persistence and resets on reload.
  connectionsSearch: "",
  // Users tab: free-text search + a status filter and sort order, all applied in
  // memory to the list already fetched. In-memory only, like the provider grid.
  usersSearch: "",
  usersFilter: "all", // all | active | disabled | admin | balance | noemail | disposable
  usersSort: "newest", // newest | oldest | balance | name
  // Ids ticked in the Users tab, so several accounts can be disabled or deleted
  // in one action instead of one at a time.
  usersSelected: new Set(),
  // When set, disabled accounts are dropped from the table and the "All users"
  // count, so a large suspended set (a spam wave) stops crowding the list.
  // On by default: a spam wave leaves hundreds of suspended rows that would
  // otherwise bury the active accounts; "Disabled" still lists them on demand.
  usersHideDisabled: true,
  combos: [],
  // Recent per-combo activity (sparkline + TPS), keyed by combo name. Fetched
  // alongside the combo list; empty until the first refresh returns.
  comboActivity: {},
  proxies: [],
  keys: [],
  meta: null,
};

// ── API ────────────────────────────────────────────────────────────────────

async function api(method, path, body) {
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${state.password}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  if (response.status === 401) {
    sessionStorage.removeItem("brouter_pw");
    showLogin("Session expired — sign in again.");
    throw new Error("Unauthorized");
  }

  const text = await response.text();

  /**
   * A proxy that times out an upstream answers with its own HTML page, not our
   * JSON. Parsing that threw the bare engine error ("Unexpected token '<',
   * \"<html>…\" is not valid JSON"), which told the admin nothing about what
   * actually happened. Detect a non-JSON body and say so in terms of the request
   * — the common cause is a long-running call the proxy gave up on.
   */
  let data = null;
  let parseError = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      parseError = text;
    }
  }

  if (parseError !== null) {
    if (!response.ok || /^\s*</.test(parseError)) {
      const status = response.status;
      throw new Error(
        status >= 500 || /^\s*</.test(parseError)
          ? `The server or its proxy did not answer in time (HTTP ${status}). ` +
            `The action may still have completed — reload before retrying.`
          : `The server sent an unreadable reply (HTTP ${status}).`
      );
    }
    throw new Error("The server sent a reply the dashboard could not read.");
  }

  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

const apiGet = (path) => api("GET", path);
const apiPost = (path, body) => api("POST", path, body);
const apiPatch = (path, body) => api("PATCH", path, body);
const apiPut = (path, body) => api("PUT", path, body);
const apiDelete = (path) => api("DELETE", path);

// ── Auth ───────────────────────────────────────────────────────────────────

function showLogin(error) {
  document.getElementById("app").classList.add("hidden");
  document.getElementById("login").classList.remove("hidden");
  document.getElementById("loginError").textContent = error || "";
  document.getElementById("loginPassword").focus();
}

function logout() {
  sessionStorage.removeItem("brouter_pw");
  state.password = "";
  showLogin();
}

document.getElementById("loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = document.getElementById("loginPassword");
  state.password = input.value;

  try {
    await apiGet("/stats");
    sessionStorage.setItem("brouter_pw", state.password);
    input.value = "";
    document.getElementById("login").classList.add("hidden");
    document.getElementById("app").classList.remove("hidden");
    await refreshAll();
    // Same restore as boot: signing in where a hash was already present (a
    // bookmarked tab, or a reload that landed on the login screen) keeps it.
    activateTab(tabFromHash());
  } catch (error) {
    if (error.message !== "Unauthorized") {
      document.getElementById("loginError").textContent = error.message;
    } else {
      document.getElementById("loginError").textContent = "Wrong password.";
    }
  }
});

// ── Tabs ───────────────────────────────────────────────────────────────────

// ── Theme ─────────────────────────────────────────────────────────────────

/**
 * Light, dark, or whatever the machine asks for.
 *
 * Stored as a *preference* rather than a resolved colour, because "system" has
 * to keep following the desktop: a laptop that goes light at sunrise should take
 * the dashboard with it, which cannot happen once only "light" is on disk.
 *
 * The stored value is validated on read, so a hand-edited or stale entry falls
 * back to `system` instead of leaving the page with no theme applied at all.
 * Storage itself is wrapped because a browser in private mode may refuse it, and
 * refusing to remember the choice is not a reason to refuse to apply it.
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

  const button = document.getElementById("themeToggle");
  if (!button) return;
  button.textContent = THEME_ICON[preference];
  button.title = `Theme: ${preference} — click for the next one`;
  button.setAttribute("aria-label", button.title);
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

// Follow the desktop for as long as the preference is `system`.
matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
  if (themePreference() === "system") applyTheme("system");
});

applyTheme(themePreference());

// Localisation: translate the DOM in place. The admin has no account record to
// carry a language, so it follows this browser's choice (localStorage).
if (window.I18N) I18N.init();

// ── Tabs ──────────────────────────────────────────────────────────────────

/**
 * Every panel the tab bar offers, so a stale or hand-typed hash cannot reach one
 * that is not there.
 */
const TAB_NAMES = [...document.querySelectorAll(".tab")].map((t) => t.dataset.tab);

/** The tab a hash names, or "connections" when it names nothing usable. */
function tabFromHash() {
  const name = location.hash.replace(/^#/, "");
  return TAB_NAMES.includes(name) ? name : "connections";
}

/**
 * Show a tab, loading whatever that tab needs.
 *
 * Called on every navigation — a click, Back/Forward, and the first render after
 * a reload — so all three land on the same panel and trigger the same loads. The
 * per-tab loaders used to hang off the click handler alone, which is why a tab
 * other than Connections could not simply be *shown* on boot.
 */
function activateTab(name) {
  const tab = document.querySelector(`.tab[data-tab="${name}"]`);
  if (!tab) return;
  document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
  document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
  tab.classList.add("active");
  document.getElementById(`tab-${name}`).classList.add("active");

  if (name === "usage") loadUsage();
  if (name === "catalog") loadCatalog();
  if (name === "users") loadUsers();
  if (name === "requests") loadTopupRequests();
  if (name === "giftcodes") loadGiftCodes();
  if (name === "rewards") loadRewardEarners();
  if (name === "payments") loadPayments();

  // The usage poll runs only while its tab is on screen, so every tab change
  // re-checks it — including the one that left Usage behind; see the function.
  syncUsageTicker();
  syncLiveTrafficTicker();
}

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    if (tab.dataset.tab === tabFromHash()) return;
    // The hash is the record of where the operator is; the hashchange listener
    // below does the switch, so a click and a Back button take the same path.
    location.hash = tab.dataset.tab;
  });
});

window.addEventListener("hashchange", () => activateTab(tabFromHash()));

// ── Load ───────────────────────────────────────────────────────────────────

async function refreshAll() {
  try {
    const [registry, meta, connections, combos, comboActivity, proxies, keys, stats] = await Promise.all([
      apiGet("/registry"),
      apiGet("/meta"),
      apiGet("/connections"),
      apiGet("/combos"),
      apiGet("/combos/activity"),
      apiGet("/proxies"),
      apiGet("/keys"),
      apiGet("/stats"),
    ]);

    state.registry = registry;
    state.meta = meta;
    state.connections = connections;
    state.combos = combos;
    state.comboActivity = comboActivity || {};
    state.proxies = proxies;
    state.keys = keys;

    renderStats(stats);
    renderConnections();
    renderCombos();
    renderProxies();
    renderKeys();
  } catch (error) {
    if (error.message !== "Unauthorized") Toast.err(error.message);
  }
}

function providerOf(id) {
  return state.registry.find((p) => p.id === id || p.alias === id);
}

function renderStats(stats) {
  const c = stats.connections;
  const rate = stats.usage.requests
    ? Math.round((stats.usage.successes / stats.usage.requests) * 100)
    : null;

  document.getElementById("topbarStats").innerHTML = `
    <div class="topbar-stat"><b>${c.live}/${c.total}</b>connections live</div>
    ${c.cooling ? `<div class="topbar-stat warn"><b>${c.cooling}</b>cooling down</div>` : ""}
    ${c.unusable ? `<div class="topbar-stat warn"><b>${c.unusable}</b>need a key</div>` : ""}
    <div class="topbar-stat"><b>${stats.combos}</b>combos</div>
    <div class="topbar-stat"><b>${stats.usage.requests}</b>requests (24h)</div>
    <div class="topbar-stat"><b>${rate === null ? "—" : `${rate}%`}</b>success rate</div>
  `;
}

// ── Connections ────────────────────────────────────────────────────────────

/**
 * The Connections tab opens on a grid of providers, one tile each; a tile opens
 * into that provider's keys and accounts.
 *
 * A provider holding a dozen keys used to bury every other provider under a
 * stack of near-identical cards, and the question an operator asks first --
 * which provider is unhealthy right now -- took scrolling to answer.
 *
 * The open tile lives in `state.selectedProvider`, so a refresh after testing
 * a key keeps the operator where they were.
 */
function renderConnections() {
  const host = document.getElementById("connectionsList");

  // Keep the sort dropdown and search box in sync with state (covers a page
  // reload with a remembered sort as well as programmatic changes).
  const sortSelect = document.getElementById("connectionsSort");
  if (sortSelect && sortSelect.value !== state.connectionsSortOrder) {
    sortSelect.value = state.connectionsSortOrder;
  }
  const searchInput = document.getElementById("connectionsSearch");
  if (searchInput && searchInput.value !== state.connectionsSearch) {
    searchInput.value = state.connectionsSearch;
  }

  if (state.connections.length === 0) {
    state.selectedProvider = null;
    host.innerHTML = `
      <div class="empty">
        <h3>No connections yet</h3>
        <p>Add an API key, or sign in to an account that includes model access.</p>
        <button class="btn btn-primary" onclick="showAddApiKeyConnection()">Add your first API key</button>
      </div>`;
    return;
  }

  renderedGroups = connectionGroups();

  /**
   * While a search is active the grid is the only sensible view — the operator is
   * looking for a provider, not editing one — so a term collapses any open
   * detail back to the filtered grid rather than hiding the results behind it.
   */
  const term = state.connectionsSearch;
  if (term) state.selectedProvider = null;

  const visible = term ? renderedGroups.filter((g) => groupMatchesSearch(g, term)) : renderedGroups;

  const open = visible.find((group) => group.key === state.selectedProvider);
  if (!open) {
    // Also the path taken when the last key of the open provider is deleted.
    state.selectedProvider = null;
    host.innerHTML = visible.length
      ? `<div class="provider-grid">${visible.map(providerTile).join("")}</div>`
      : `<div class="empty">
           <h3>No providers match "${Modal.escape(term)}"</h3>
           <p>Try another name, or clear the search to see everything.</p>
         </div>`;
    return;
  }

  host.innerHTML = providerDetail(open);
}

/** The provider groups behind the tiles currently on screen, addressed by index. */
let renderedGroups = [];

/**
 * Group connections the way routing sees them: the compatible providers (any
 * OpenAI- or Anthropic-compatible gateway) are split by endpoint, so a pool of
 * keys for one gateway stays distinct from another gateway on the same protocol.
 */
/**
 * What a group of connections is called.
 *
 * A compatible endpoint carries its own name, given when it was added, because
 * the registry entry it belongs to is generic — without it every gateway and
 * local server in the list is titled "OpenAI-compatible" and the only way to
 * tell MiniMax from NVIDIA is to read the URL.
 */
function groupTitle(head) {
  return head.endpointName || head.providerName || head.provider;
}

function connectionGroups() {
  const groups = new Map();
  for (const conn of state.connections) {
    const key = isCompatibleProvider(conn.provider)
      ? `${conn.provider}\u0000${conn.baseUrl || ""}`
      : conn.provider;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(conn);
  }

  return [...groups.entries()]
    .map(([key, conns]) => {
      // Account logins first — those are the ones the account line distinguishes.
      conns.sort((a, b) => (a.authType === b.authType ? 0 : a.authType === "oauth" ? -1 : 1));
      return { key, conns, head: conns[0] };
    })
    .sort(compareGroups);
}

/**
 * Whether a provider group matches the search term.
 *
 * Matched against everything a person might type to find it: the group's title
 * (an endpoint's own name when it has one), the registry name and alias, the
 * provider id, the endpoint URL, and each connection's label — so "groq",
 * "minimax", "minimax.ai" or a key's label all find the right tile. Case- and
 * whitespace-insensitive; an empty term matches everything.
 */
function groupMatchesSearch(group, term) {
  if (!term) return true;
  const head = group.head;
  const haystack = [
    groupTitle(head),
    head.providerName,
    head.providerAlias,
    head.provider,
    head.baseUrl,
    head.endpointName,
    ...group.conns.map((c) => c.label),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(term);
}

/** Set the provider-grid search term and repaint the grid. */
function setConnectionsSearch(value) {
  state.connectionsSearch = String(value || "").trim().toLowerCase();
  renderConnections();
}

/** Compare two provider groups using the active sort order. */
function compareGroups(a, b) {
  switch (state.connectionsSortOrder) {
    case "recent":
      return groupEarliestCreatedAt(b) - groupEarliestCreatedAt(a);
    case "oldest":
      return groupEarliestCreatedAt(a) - groupEarliestCreatedAt(b);
    default: // "name"
      return groupTitle(a.head).localeCompare(groupTitle(b.head));
  }
}

/**
 * Earliest createdAt among a group's connections — used as the "added" time
 * for sorting by date.
 */
function groupEarliestCreatedAt(group) {
  let earliest = Infinity;
  for (const conn of group.conns) {
    const t = new Date(conn.createdAt).getTime();
    if (t < earliest) earliest = t;
  }
  return earliest;
}
function isCooling(conn) {
  return Boolean(conn.cooldownUntil && new Date(conn.cooldownUntil) > new Date());
}

/**
 * Counts behind a provider tile, in the same order as the badge on a card:
 * disabled first, then no credential, cooling, failing, ready. A tile that
 * counted a key with no credential as ready would contradict its own card.
 */
function groupHealth(conns) {
  const health = { ready: 0, noCredential: 0, cooling: 0, failing: 0, disabled: 0 };
  for (const conn of conns) {
    if (!conn.enabled) health.disabled++;
    else if (!conn.hasCredentials) health.noCredential++;
    else if (isCooling(conn)) health.cooling++;
    else if (conn.stats.consecutiveFailures > 0) health.failing++;
    else health.ready++;
  }
  return health;
}

/** Distinct models a provider would really serve, models switched off excluded. */
function liveModelCount(conns) {
  const ids = new Set();
  for (const conn of conns) {
    for (const model of conn.models) if (model.enabled !== false) ids.add(model.id);
  }
  return ids.size;
}

function authSummary(conns) {
  const accounts = conns.filter((conn) => conn.authType === "oauth").length;
  const keys = conns.length - accounts;
  return [
    accounts ? `${accounts} account${accounts === 1 ? "" : "s"}` : "",
    keys ? `${keys} API key${keys === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(", ");
}

/**
 * One provider tile. Inline handlers carry an index into `renderedGroups`, never
 * the group key: for a compatible provider that key ends in its endpoint, and an
 * arbitrary URL inside an onclick attribute is a quoting accident waiting to
 * happen.
 */
function providerTile(group) {
  const head = group.head;
  const health = groupHealth(group.conns);
  const models = liveModelCount(group.conns);
  // The index into renderedGroups (the full list), not this tile's position in a
  // possibly-filtered array — openProviderGroup reads renderedGroups[index], so a
  // filtered-array index would open the wrong provider (or none).
  const index = renderedGroups.indexOf(group);

  const badges = [
    health.ready ? `<span class="badge badge-ok">${health.ready} ready</span>` : "",
    health.cooling ? `<span class="badge badge-warn">${health.cooling} cooling</span>` : "",
    health.failing ? `<span class="badge badge-err">${health.failing} failing</span>` : "",
    health.noCredential ? `<span class="badge badge-err">${health.noCredential} no key</span>` : "",
    health.disabled ? `<span class="badge badge-off">${health.disabled} disabled</span>` : "",
  ].join("");

  return `
    <button type="button" class="provider-tile" onclick="openProviderGroup(${index})">
      <span class="provider-tile-head">
        <span class="provider-dot" style="background:${Modal.escape(head.providerColor || "#6b7280")}"></span>
        <span class="provider-tile-name">${Modal.escape(groupTitle(head))}</span>
        <span class="provider-tile-arrow" aria-hidden="true">&rsaquo;</span>
      </span>
      ${isCompatibleProvider(head.provider) && head.baseUrl
        ? `<span class="provider-tile-endpoint mono">${Modal.escape(head.baseUrl)}</span>`
        : `<span class="provider-tile-sub">${Modal.escape(authSummary(group.conns))}</span>`}
      ${head.note ? `<span class="provider-tile-note">${Modal.escape(head.note)}</span>` : ""}
      <span class="provider-tile-meta">
        <span><b>${group.conns.length}</b> connection${group.conns.length === 1 ? "" : "s"}</span>
        <span><b>${models}</b> model${models === 1 ? "" : "s"}</span>
      </span>
      <span class="provider-tile-badges">${badges}</span>
    </button>`;
}

/** The keys and accounts of one provider, with the grid one click behind it. */
function providerDetail(group) {
  const index = renderedGroups.indexOf(group);
  const head = group.head;
  const provider = providerOf(head.provider);

  return `
    <div class="conn-group-head provider-detail-head">
      <button type="button" class="btn btn-ghost btn-sm" onclick="closeProviderGroup()">&lsaquo; All providers</button>
      <span class="provider-dot" style="background:${Modal.escape(head.providerColor || "#6b7280")}"></span>
      <span class="conn-group-name">${Modal.escape(groupTitle(head))}</span>
      ${isCompatibleProvider(head.provider) && head.baseUrl ? `<span class="conn-group-endpoint mono">${Modal.escape(head.baseUrl)}</span>` : ""}
      <span class="conn-group-count">${group.conns.length} connection${group.conns.length === 1 ? "" : "s"} &middot; ${Modal.escape(authSummary(group.conns))}</span>
      <span class="provider-detail-actions">
        <button type="button" class="btn btn-ghost btn-sm" onclick="editProviderNote(${index})">${head.note ? "Edit note" : "Add note"}</button>
        ${isCompatibleProvider(head.provider) ? `<button type="button" class="btn btn-ghost btn-sm" onclick="editEndpointForGroup(${index})">Edit endpoint</button>` : ""}
        ${provider?.authTypes?.includes("apikey") ? `<button type="button" class="btn btn-secondary btn-sm" onclick="addKeyForGroup(${index})">Add API key</button>` : ""}
        ${provider?.oauth || provider?.accountLogin ? `<button type="button" class="btn btn-ghost btn-sm" onclick="addAccountForGroup(${index})">Add account</button>` : ""}
      </span>
    </div>
    ${head.note ? `<div class="conn-group-note">${Modal.escape(head.note)}</div>` : ""}
    ${providerNotices(provider)}
    <div class="cards">${group.conns.map(connectionCard).join("")}</div>`;
}

/**
 * The caveats that belong to a provider rather than to one of its accounts.
 *
 * Rendered once, above the list, because that is what they describe: the note
 * is advice about connecting this provider at all, and the terms warning is
 * about what every one of its accounts is doing. Printed per card they were the
 * same sentence repeated for each key, which buries the card's own state — its
 * cooldown, its last error — under text that never varies.
 */
function providerNotices(provider) {
  const note = provider?.note ? `<div class="card-note">${Modal.escape(provider.note)}</div>` : "";
  const tos = tosBlock(provider);
  if (!note && !tos) return "";
  return `<div class="provider-notices">${note}${tos}</div>`;
}

function openProviderGroup(index) {
  const group = renderedGroups[index];
  if (!group) return;
  state.selectedProvider = group.key;
  /*
   * Clear the search when a provider is opened. renderConnections forces the
   * grid view while a term is active, so leaving the term set would immediately
   * discard the selection and the click would appear to do nothing. The operator
   * has found their provider — drop the filter and show it.
   */
  state.connectionsSearch = "";
  renderConnections();
  // The grid and a key list are different heights, so keeping the old scroll
  // offset would land the operator somewhere in the middle of the new list.
  document.getElementById("connectionsList").scrollIntoView({ block: "start", behavior: "smooth" });
}

function closeProviderGroup() {
  state.selectedProvider = null;
  renderConnections();
}

/** Change the sort order for the provider grid and re-render. */
function setConnectionsSort(order) {
  state.connectionsSortOrder = order;
  try { localStorage.setItem("brouter_conn_sort", order); } catch {}
  renderConnections();
}

/** Open the key form with this provider -- and its endpoint -- already chosen. */
function addKeyForGroup(index) {
  const group = renderedGroups[index];
  if (!group) return;
  showAddApiKeyConnection(
    group.head.provider,
    isCompatibleProvider(group.head.provider) ? group.head.baseUrl : undefined,
    group.head.endpointName
  );
}

/**
 * Rename an endpoint or re-point it, for every key that shares it.
 *
 * The endpoint is the URL plus the name attached to it, so this is deliberately
 * not one key's business: editing either field through a single connection's
 * card would leave its siblings on the old address or the old spelling, which
 * splits one endpoint into two groups in the list. The change is applied to the
 * whole group through the server, which owns that rule — see
 * `PATCH /api/connections/:id`.
 *
 * Opened from the group header rather than a card because the card is a key.
 */
/**
 * Edit the operator's free-text note on a provider.
 *
 * The note describes the whole provider (or endpoint), so it is written through
 * one connection — the group's head — and the server copies it to every sibling
 * in the group. Sending it to the head rather than each key keeps one request,
 * and matches how a rename or a re-point already works.
 */
async function editProviderNote(index) {
  const group = renderedGroups[index];
  if (!group) return;
  const head = group.head;

  const values = await Modal.form(
    head.note ? `Edit note — ${groupTitle(head)}` : `Add note — ${groupTitle(head)}`,
    [
      {
        name: "note",
        label: "Note",
        type: "textarea",
        rows: 3,
        value: head.note || "",
        placeholder: "e.g. Paid plan, primary — free tier resets monthly",
        hint: "Private to you: shown on this provider's card, never sent to users or clients.",
      },
    ],
    { submitLabel: "Save note" }
  );
  if (!values) return;

  try {
    await apiPatch(`/connections/${head.id}`, { note: values.note || "" });
    Toast.ok(values.note ? "Note saved." : "Note cleared.");
    await refreshAll();
  } catch (error) {
    Modal.alert("Could not save the note", error.message);
  }
}

async function editEndpointForGroup(index) {
  const group = renderedGroups[index];
  if (!group) return;
  const head = group.head;

  const values = await Modal.form(
    "Edit endpoint",
    [
      {
        name: "endpointName",
        label: "Endpoint name",
        value: head.endpointName || "",
        placeholder: "e.g. MiniMax, NVIDIA, Lab gateway",
        hint: "Shown as this endpoint's title in the list. Without one it reads &ldquo;OpenAI-compatible&rdquo;, and the only way to tell two gateways apart is the URL.",
      },
      {
        name: "format",
        label: "API format",
        type: "select",
        value: endpointFormatOf(head),
        options: ENDPOINT_FORMATS.map((f) => ({ value: f.value, label: f.label })),
        hint:
          "Which wire format this server speaks. Switching keeps the URL, name and model prefix; " +
          "lbrouter re-completes the path (<span class='mono'>/chat/completions</span>, " +
          "<span class='mono'>/messages</span> or <span class='mono'>/responses</span>) and every key on the endpoint follows.",
        onChange: (value) => {
          // Keep the URL hint in step with the format as it is changed, before
          // Save, so the user sees the path that will be written.
          const urlHint = document.querySelector('[data-field="baseUrl"] .field-hint');
          if (urlHint) urlHint.innerHTML = endpointUrlHintFor(value);
        },
      },
      {
        name: "baseUrl",
        label: "Endpoint URL",
        value: head.baseUrl,
        hint: endpointUrlHintFor(endpointFormatOf(head)),
      },
      /**
       * Shown, but not editable. A combo stores `prefix/model-id` and so does
       * every client config, so rewriting it would break all of them at once —
       * the server refuses the change. Displaying it answers the question the
       * user actually has ("what do I type in my client?"), while leaving it out
       * would look like a missing feature.
       */
      {
        type: "info",
        name: "prefixNote",
        html: `<p class="field-hint">Models from this endpoint are addressed
          <span class="mono">${Modal.escape(head.modelPrefixInUse || "")}/&lt;model-id&gt;</span>.
          The prefix belongs to the endpoint and is shared by every API key on it; it is set
          when the endpoint is created and fixed from then on — combos and client configs store
          it — so changing it means adding this endpoint again under the prefix you want.</p>`,
      },
      {
        /**
         * The headers this server wants on every call.
         *
         * Some relays admit only a caller they recognise as one of a fixed set of
         * coding agents, and answer anything else — including an anonymous HTTP
         * client — with a refusal that names neither the header nor the reason.
         * There is no protocol to translate there; the operator states the
         * identity the server asks for. Applied to every request on this
         * endpoint, including Test and model scans, so the verdict those report
         * is about the server rather than about a header lbrouter left off.
         */
        name: "headers",
        label: "Request headers (optional)",
        type: "textarea",
        rows: 4,
        value: headersToText(head.headers),
        placeholder:
          "User-Agent: codex_cli_rs/0.200.0\nx-codex-window-id: 3f1a9c62-7d5e-4b8a-9c1d-2e4f6a8b0c1d",
        hint:
          "Sent on every request to this endpoint. One <span class='mono'>Name: value</span> per line. " +
          "Names lbrouter sets itself (Authorization, Content-Type) cannot be overridden. " +
          "For a server that only answers a particular client, give both the identity " +
          "(<span class='mono'>User-Agent</span> or <span class='mono'>originator</span>) and an " +
          "<span class='mono'>x-codex-*</span> header — those relays check for both.",
      },
    ],
    {
      submitLabel: "Save endpoint",
      validate: (v) => {
        if (!v.baseUrl) return "Enter the endpoint URL.";
        if (!/^https?:\/\//i.test(v.baseUrl)) return "The endpoint must start with http:// or https://";
        const parsed = parseHeaderText(v.headers);
        if (parsed.error) return parsed.error;
        return null;
      },
    }
  );

  if (!values) return;

  try {
    /**
     * Saved through the endpoint route, not the connection's.
     *
     * The name and URL describe the whole endpoint, so addressing the change at
     * the endpoint says what it is — and it cannot depend on the one key the
     * group happened to head with, which is an accident of sort order.
     */
    await apiPatch("/endpoints", {
      baseUrl: head.baseUrl,
      endpointName: values.endpointName || "",
      newBaseUrl: values.baseUrl,
      // The server switches the whole endpoint to this format: provider, path
      // completion and every key on it. Sent even when unchanged so the route
      // always knows which format the URL it was given belongs to.
      format: values.format,
      // An empty object is a real answer: it clears any override this endpoint
      // used to need, rather than leaving a stale client identity going out.
      headers: parseHeaderText(values.headers).headers ?? {},
    });
    const keys = group.conns.length;
    const formatChanged = values.format !== endpointFormatOf(head);
    Toast.ok(
      formatChanged
        ? `Endpoint switched to ${ENDPOINT_FORMATS.find((f) => f.value === values.format)?.label || values.format}${keys > 1 ? ` — all ${keys} keys follow` : ""}.`
        : keys > 1
          ? `Endpoint saved — moved all ${keys} keys on it.`
          : "Endpoint saved."
    );
    await refreshAll();
  } catch (error) {
    Modal.alert("Could not save the endpoint", error.message);
  }
}

function addAccountForGroup(index) {
  const group = renderedGroups[index];
  if (group) showOAuthLogin(group.head.provider);
}

function isCompatibleProvider(id) {
  return providerOf(id)?.compatibleEndpoint === true;
}

/**
 * Whether this provider's endpoint has to be typed in.
 *
 * The compatible entries always did. A provider whose address carries account
 * data — Sim's workspace id rides the Base URL — says so on its registry entry,
 * and the server projects that as `needsBaseUrl`, so the form asks without the
 * dashboard naming the provider.
 *
 * Kept apart from `isCompatibleProvider` on purpose: that one also decides the
 * endpoint name, the model prefix and the "Edit endpoint" button, none of which
 * a fixed provider like Sim should grow.
 */
function providerNeedsBaseUrl(provider) {
  return provider?.needsBaseUrl === true || isCompatibleProvider(provider?.id);
}

/**
 * What to show in an empty Endpoint URL box, per endpoint type.
 *
 * Shared by the first paint and the provider-change handler: opening the form
 * directly on an Anthropic- or Responses-compatible entry must not show the
 * chat-completions example for one frame, and the two paths must agree.
 */
function endpointPlaceholderFor(providerId) {
  if (providerId === "custom-anthropic" || providerId === "custom-responses") {
    return "https://gateway.example.com/v1";
  }
  return isCompatibleProvider(providerId) ? "http://localhost:11434/v1" : "https://www.sim.ai/w/<workspaceId>";
}

/**
 * The wire formats a compatible endpoint can be switched between.
 *
 * Kept in step with `FORMAT_PATHS` on the server: the value is the registry
 * entry's `format`, which is what the PATCH /endpoints route matches on.
 */
const ENDPOINT_FORMATS = [
  { value: "openai", label: "OpenAI Chat Completions", path: "/chat/completions" },
  { value: "openai-responses", label: "OpenAI Responses", path: "/responses" },
  { value: "claude", label: "Anthropic Messages", path: "/messages" },
];

/** The format a connection's provider speaks, from the registry projection. */
function endpointFormatOf(connOrProviderId) {
  const providerId = typeof connOrProviderId === "string" ? connOrProviderId : connOrProviderId?.provider;
  return providerOf(providerId)?.format || "openai";
}

/** The line under Endpoint URL on the Edit-endpoint dialog, per format. */
function endpointUrlHintFor(format) {
  const path = ENDPOINT_FORMATS.find((f) => f.value === format)?.path || "/chat/completions";
  return `Where this server lives. lbrouter appends <span class='mono'>${path}</span> for you.`;
}

/** The line under Endpoint URL, matching the path lbrouter appends. */
function endpointHintFor(providerId) {
  if (providerId === "custom-anthropic") {
    return "Your server's Anthropic-compatible base URL. lbrouter appends <span class='mono'>/messages</span> for you.";
  }
  if (providerId === "custom-responses") {
    return "Your server's OpenAI Responses base URL. lbrouter appends <span class='mono'>/responses</span> for you — use this only for servers that implement <span class='mono'>POST /v1/responses</span>.";
  }
  if (isCompatibleProvider(providerId)) {
    return "Your server's OpenAI-compatible base URL. Ollama uses <span class='mono'>http://localhost:11434/v1</span>, LM Studio <span class='mono'>http://localhost:1234/v1</span>. lbrouter appends <span class='mono'>/chat/completions</span> for you.";
  }
  return "This provider's endpoint carries your account's own address, so it has to be entered. Sim: <span class='mono'>https://www.sim.ai/w/&lt;workspaceId&gt;</span>, where the workspace id is in the URL when your workspace is open in Sim.";
}

/**
 * A model prefix derived from an endpoint's name, mirroring the server.
 *
 * Kept in step with `slugifyPrefix` so the value the form suggests is the value
 * the API would have produced — otherwise the field would show one thing and the
 * server store another. A name that reduces to nothing yields an empty string,
 * and the server then falls back to the provider's name.
 */
function prefixSlug(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 24);
}

/**
 * An endpoint's stored headers as the lines its form shows.
 *
 * One `Name: value` per line, the form a person writes and reads — the stored
 * shape is an object, but an object field cannot be edited as text and would
 * mean a bespoke widget for five lines of configuration.
 */
function headersToText(headers) {
  return Object.entries(headers || {})
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

/**
 * Read the header lines back into the map the server stores.
 *
 * Splits on the *first* colon only, so a value may legally contain one (a URL, a
 * timestamp). Blank lines and `#` comments are skipped, because a comment is the
 * one way to leave a note beside a value in a plain text box. A line with no
 * colon at all is an error rather than a skipped line: either the user meant a
 * header and mistyped it, or it will vanish silently — and on this field a
 * silently dropped entry is a request that keeps being refused for no visible
 * reason.
 */
function parseHeaderText(text) {
  const headers = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return { error: `“${line}” is not a header — write it as Name: value.` };
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!name) return { error: `“${line}” has no header name before the colon.` };
    headers[name] = value;
  }
  return { headers };
}

function connectionCard(conn) {
      const cooling = isCooling(conn);
      // Mirror what routing actually skips, so the badge cannot claim a
      // connection is usable when it has no credential to authenticate with.
      const badge = !conn.enabled
        ? '<span class="badge badge-off">Disabled</span>'
        : !conn.hasCredentials
        ? '<span class="badge badge-err">No credential</span>'
        : cooling
        ? `<span class="badge badge-warn">Cooling down</span>`
        : conn.stats.consecutiveFailures > 0
        ? '<span class="badge badge-err">Failing</span>'
        : '<span class="badge badge-ok">Ready</span>';

      const successRate = conn.stats.totalRequests
        ? Math.round(((conn.stats.totalRequests - conn.stats.totalFailures) / conn.stats.totalRequests) * 100)
        : null;

      const proxyNames = conn.proxyIds
        .map((id) => state.proxies.find((p) => p.id === id)?.name)
        .filter(Boolean);

      // The count that matters is what will be routed to, so a list with models
      // switched off says so rather than overstating what the connection serves.
      const live = conn.enabledModelCount ?? conn.models.length;
      const modelCount =
        live === conn.models.length
          ? `${live} model${live === 1 ? "" : "s"}`
          : `${live} of ${conn.models.length} models`;

      return `
      <div class="card">
        <div class="card-top">
          <div>
            <div class="card-title">
              ${Modal.escape(conn.label)}
              ${badge}
              <span class="badge badge-info">${conn.authType === "oauth" ? "Account" : "API key"}</span>
            </div>
            <div class="card-meta">
              ${conn.account ? `<span class="conn-account">${Modal.escape(conn.account)}</span>` : ""}
              <span>${modelCount}</span>
              <span>weight ${conn.weight} · priority ${conn.priority}</span>
              ${
                conn.authType === "oauth" && conn.pacingEffective
                  ? `<span>pacing ${conn.pacingEffective.maxConcurrent === 0 ? "off" : `${conn.pacingEffective.maxConcurrent}×`}${conn.pacing ? " (custom)" : ""}</span>`
                  : ""
              }
              ${successRate !== null ? `<span>${successRate}% ok over ${conn.stats.totalRequests} req</span>` : "<span>never used</span>"}
              ${conn.stats.avgLatencyMs ? `<span>~${conn.stats.avgLatencyMs}ms</span>` : ""}
              ${proxyNames.length ? `<span>via ${Modal.escape(proxyNames.join(", "))}${conn.proxyPinned ? " · pinned" : ""}</span>` : ""}
              ${conn.credentialPreview ? `<span>key ${Modal.escape(conn.credentialPreview)}</span>` : ""}
            </div>
          </div>
          <div class="card-actions">
            <button class="btn btn-secondary btn-sm" onclick="testConnection('${conn.id}', this)">Test</button>
            <button class="btn btn-ghost btn-sm" onclick="manageModels('${conn.id}')">Models</button>
            <button class="btn btn-ghost btn-sm" onclick="editConnection('${conn.id}')">Edit</button>
            ${conn.authType === "oauth" ? `<button class="btn btn-ghost btn-sm" onclick="reauthConnection('${conn.id}')">Re-sign in</button>` : ""}
            <button class="btn btn-ghost btn-sm" onclick="toggleConnection('${conn.id}', ${!conn.enabled})">${conn.enabled ? "Disable" : "Enable"}</button>
            <button class="btn btn-danger btn-sm" onclick="removeConnection('${conn.id}')">Delete</button>
          </div>
        </div>
        ${!conn.hasCredentials ? '<div class="card-note">No usable credential stored. Edit this connection and enter the key again.</div>' : ""}
        ${cooling ? `<div class="card-note">In cooldown until ${new Date(conn.cooldownUntil).toLocaleTimeString()} — it will be skipped until then. <a href="#" onclick="clearCooldown('${conn.id}');return false">Clear now</a></div>` : ""}
        ${conn.lastError ? `<div class="card-error">${Modal.escape(conn.lastError)}</div>` : ""}
        ${chipRow(conn)}
      </div>`;
}

/**
 * The models this connection will serve, as chips.
 *
 * Disabled ones are left out entirely: the card is a summary of what the router
 * will do, and listing a model it has been told to skip only misleads. The tick
 * marks the ones a per-model test has actually confirmed.
 */
function chipRow(conn) {
  const live = conn.models.filter((m) => m.enabled !== false);
  if (live.length === 0) return "";

  const shown = live.slice(0, 8).map((m) => {
    const mark = m.lastTest ? (m.lastTest.ok ? " ✓" : " ✕") : "";
    const title = m.lastTest
      ? `${m.lastTest.ok ? "tested ok" : "test failed"} — ${new Date(m.lastTest.at).toLocaleString()}`
      : "not tested individually";
    // Prefixed the way a client must spell it, not with the bare id: the card is
    // what an operator copies from when wiring up an app.
    const prefix = conn.modelPrefixInUse || "";
    const shown = prefix ? `${prefix}/${m.id}` : m.id;
    return `<span class="chip" title="${Modal.escape(title)}">${Modal.escape(shown)}${mark}</span>`;
  });

  const rest = live.length - shown.length;
  return `<div class="chips">${shown.join("")}${rest > 0 ? `<span class="chip">+${rest} more</span>` : ""}</div>`;
}

async function showAddApiKeyConnection(presetProvider, presetEndpoint, presetEndpointName) {
  const apiKeyProviders = state.registry.filter((p) => p.authTypes.includes("apikey") && !p.hidden);
  let current = (presetProvider && providerOf(presetProvider)) || apiKeyProviders[0];

  /**
   * Opened from a provider tile, the endpoint is already known: adding a second
   * key to a gateway must not mean retyping its URL. The pre-filled URL joins
   * the saved list too, so the field reads the same whether the endpoint is
   * brand new or has carried keys for months.
   */
  const endpointOptions = savedEndpointOptions(current?.id);
  if (presetEndpoint && !endpointOptions.some((option) => option.value === presetEndpoint)) {
    endpointOptions.push({ value: presetEndpoint, label: presetEndpoint });
  }
  const presetSavedEndpoint = isCompatibleProvider(current?.id) && Boolean(presetEndpoint);

  /**
   * This modal does two jobs, and the endpoint-related fields differ by which
   * one it is doing.
   *
   *   - A **new** endpoint is created here: its name and its model prefix are
   *     asked for, because there is nothing to inherit yet.
   *   - A key added to an **existing** endpoint inherits both. The prefix in
   *     particular must not be offered: it is the address this server's models
   *     answer to, shared by every key on it, so a second value would give one
   *     server two addresses — exactly the collision the prefix exists to fix.
   *     The field is replaced by a line stating what the address is, which is
   *     the question the user actually has when wiring up a client.
   */
  const endpointFor = (url) =>
    url ? state.connections.find((c) => c.baseUrl === url) : undefined;

  /** Set once the user edits the prefix, so the derived suggestion stops. */
  let prefixTouched = false;
  /**
   * Adding a key to an endpoint that already has a name reuses it, and one the
   * user types here is inherited by later keys on the same URL — see
   * `existingEndpointName` on the server, which resolves the same value when the
   * field is left blank.
   */
  const knownEndpointName =
    presetEndpointName ||
    (presetEndpoint ? endpointFor(presetEndpoint)?.endpointName : null) ||
    "";

  /**
   * Whether the endpoint the form is currently pointed at already exists.
   *
   * Read live rather than once, because the user can switch between "a saved
   * endpoint" and "a new one" (the URL select) without the modal closing.
   */
  function hasKnownEndpoint() {
    const body = document.querySelector(".modal-body");
    const select = body?.querySelector('[data-field="savedEndpoint"] select');
    return Boolean(select?.value);
  }

  /** The prefix an inherited endpoint's models are addressed under. */
  function inheritedPrefix() {
    const body = document.querySelector(".modal-body");
    const select = body?.querySelector('[data-field="savedEndpoint"] select');
    const field = body?.querySelector('[data-field="baseUrl"] input');
    const url = select?.value || field?.value || "";
    return prefixSlug(endpointFor(url)?.modelPrefixInUse || "");
  }

  const values = await Modal.form(
    "Add an API key",
    [
      {
        name: "provider",
        label: "Provider",
        type: "select",
        value: current?.id,
        options: apiKeyProviders.map((p) => ({ value: p.id, label: p.name })),
        onChange: (value, select) => {
          current = providerOf(value);
          const hint = select.closest(".field").querySelector(".field-hint");
          if (hint) hint.innerHTML = keyHint(current);

          const root = select.closest(".modal-body") || document;
          syncCompatibleEndpointFields(root, value, true);
        },
        hint: keyHint(current),
      },
      {
        name: "endpointName",
        label: "Endpoint name (optional)",
        value: knownEndpointName,
        hidden: !isCompatibleProvider(current?.id),
        placeholder: "e.g. MiniMax, NVIDIA, Lab gateway",
        hint: "Names this endpoint in the list, so several compatible servers are not all called \"OpenAI-compatible\". It belongs to the endpoint: every key on this URL shares it, and later keys inherit it automatically.",
        /**
         * The prefix follows the name until the user edits the prefix itself,
         * so typing "MiniMax" is enough to get `minimax/...` without visiting
         * the second field. Once touched, the prefix is theirs and this stops.
         */
        onMount: (input) => {
          input.addEventListener("input", () => {
            if (prefixTouched) return;
            if (hasKnownEndpoint()) return;
            const root = input.closest(".modal-body") || document;
            const field = root.querySelector('[data-field="modelPrefix"] input');
            if (field) field.value = prefixSlug(input.value);
          });
        },
      },
      {
        name: "modelPrefix",
        label: "Model prefix",
        hidden: !isCompatibleProvider(current?.id),
        onMount: (input) => {
          // A keypress here means the suggested value is no longer wanted.
          input.addEventListener("input", () => (prefixTouched = true));
        },
        hint: "How models from this endpoint are addressed, as in <span class='mono'>minimax/deepseek-v4.1-flash</span>. Lowercase letters, numbers and dashes. Shared by every API key on the endpoint, and <strong>fixed once saved</strong> — combos and client configs store it.",
      },
      {
        name: "prefixInherited",
        type: "info",
        hidden: true,
        html: '<p class="field-hint" data-prefix-note></p>',
      },
      {
        name: "savedEndpoint",
        label: "Endpoint",
        type: "select",
        value: presetEndpoint || "",
        options: endpointOptions,
        hidden: !presetSavedEndpoint,
        onChange: (_value, select) => {
          syncCompatibleEndpointFields(select.closest(".modal-body") || document, current?.id, false);
        },
        hint: "Choose a saved endpoint to add another key without entering its URL again.",
      },
      {
        name: "baseUrl",
        label: "Endpoint URL",
        /**
         * A provider that names its own endpoint gets the generic compatible
         * hint; one that needs an address for its own reasons (Sim's workspace)
         * says what it wants, since a localhost example would be misleading.
         */
        placeholder: endpointPlaceholderFor(current?.id),
        value: presetEndpoint || "",
        hidden: !providerNeedsBaseUrl(current) || presetSavedEndpoint,
        onMount: (input) => {
          input.addEventListener("input", () => syncPrefixField());
        },
        hint: endpointHintFor(current?.id),
      },
      {
        name: "apiKey",
        label: "API key",
        type: "password",
        placeholder: "sk-…",
      },
      {
        name: "label",
        label: "Label (optional)",
        placeholder: "e.g. Work account, Personal key",
        hint: "Helps you tell several keys of the same provider apart.",
      },
      {
        name: "weight",
        label: "Weight",
        type: "number",
        value: 1,
        min: 0.1,
        step: 0.1,
        hint: "Relative share of traffic when several connections serve the same provider. A key with weight 3 takes ~3× the load of a weight 1 key.",
      },
    ],
    {
      submitLabel: "Add connection",
      /**
       * Opened on an existing endpoint — by far the common case, since that is
       * how a second key gets added — the prefix field must be hidden from the
       * first paint, not only after the user touches a control.
       */
      onMount: (body) => syncPrefixField(body),
      validate: (v) => {
        if (!v.provider) return "Pick a provider.";
        if (isCompatibleProvider(v.provider)) {
          const endpointUrl = v.savedEndpoint || v.baseUrl;
          if (!endpointUrl) return "Choose a saved endpoint or enter a new endpoint URL.";
          if (!/^https?:\/\//i.test(endpointUrl)) return "The endpoint must start with http:// or https://";
          return null;
        }
        // A provider that asked for an address needs it before the key can be
        // tried; without it the connection is created and then fails every
        // request, which reads as a bad key.
        if (providerNeedsBaseUrl(providerOf(v.provider)) && !v.baseUrl?.trim()) {
          return "Enter this provider's endpoint URL.";
        }
        if (!v.apiKey) return "Enter the API key.";
        return null;
      },
    }
  );

  if (!values) return;

  try {
    const endpointUrl = values.savedEndpoint || values.baseUrl;
    /**
     * A prefix is sent only for an endpoint being created.
     *
     * One that already exists has its prefix, shared by all its keys, and the
     * server refuses a conflicting value rather than quietly ignoring it — so
     * sending the field anyway would turn a hidden, disabled input into a
     * failed submit. The inherited address is not a choice being made here.
     */
    const creatingEndpoint = !state.connections.some((c) => c.baseUrl === endpointUrl);
    const conn = await apiPost("/connections", {
      provider: values.provider,
      label: values.label || undefined,
      authType: "apikey",
      credentials: { apiKey: values.apiKey },
      ...(isCompatibleProvider(values.provider)
        ? {
            baseUrl: endpointUrl,
            endpointName: values.endpointName || undefined,
            ...(creatingEndpoint ? { modelPrefix: values.modelPrefix || undefined } : {}),
          }
        : // A provider that asked for an address gets the URL alone: the endpoint
          // name and model prefix are the compatible entries' way of telling
          // several of the same shape apart, and a fixed provider has one.
          providerNeedsBaseUrl(providerOf(values.provider))
          ? { baseUrl: endpointUrl }
          : {}),
      weight: values.weight,
    });

    Toast.ok("Connection added.");
    await refreshAll();

    // Verifying immediately is the fastest way to catch a typo'd key.
    const scan = await Modal.confirm(
      "Test it now?",
      "lbrouter can send one tiny request to confirm the key works, then pull the list of models this account can use.",
      { confirmLabel: "Test and scan models", cancelLabel: "Later" }
    );
    if (scan) {
      await testConnection(conn.id);
      await refreshModels(conn.id, true);
    }
  } catch (error) {
    Modal.alert("Could not add connection", error.message);
  }
}

/** Saved endpoint URLs for a compatible protocol, with a count of its keys. */
function savedEndpointOptions(providerId) {
  const counts = new Map();
  for (const conn of state.connections) {
    if (conn.provider !== providerId || !conn.baseUrl) continue;
    counts.set(conn.baseUrl, (counts.get(conn.baseUrl) || 0) + 1);
  }
  return [
    { value: "", label: "Enter a new endpoint" },
    ...[...counts.entries()].map(([url, count]) => ({
      value: url,
      label: `${url} (${count} API key${count === 1 ? "" : "s"})`,
    })),
  ];
}

/** Keep endpoint fields in sync when the provider or saved endpoint changes. */
function syncCompatibleEndpointFields(root, providerId, refreshSavedOptions) {
  const compatible = isCompatibleProvider(providerId);
  /**
   * The URL box is not only for the compatible entries: a provider whose address
   * carries account data (Sim's workspace) declares `needsBaseUrl` and has to be
   * offered it too. The *other* endpoint fields — the saved-endpoint picker, the
   * endpoint name, the model prefix — stay the compatible entries' own, since a
   * fixed provider has one endpoint and one address.
   */
  const needsBaseUrl = providerNeedsBaseUrl(providerOf(providerId));
  const savedField = root.querySelector('[data-field="savedEndpoint"]');
  const savedSelect = savedField?.querySelector("select");
  const endpoint = root.querySelector('[data-field="baseUrl"]');

  if (refreshSavedOptions && savedSelect) {
    const previous = savedSelect.value;
    savedSelect.replaceChildren();
    for (const option of savedEndpointOptions(providerId)) {
      savedSelect.add(new Option(option.label, option.value));
    }
    savedSelect.value = [...savedSelect.options].some((option) => option.value === previous) ? previous : "";
  }

  if (savedField) savedField.style.display = compatible ? "" : "none";
  const nameField = root.querySelector('[data-field="endpointName"]');
  if (nameField) nameField.style.display = compatible ? "" : "none";
  const useSavedEndpoint = compatible && Boolean(savedSelect?.value);
  if (endpoint) {
    endpoint.style.display = needsBaseUrl && !useSavedEndpoint ? "" : "none";
    const input = endpoint.querySelector("input");
    if (input) {
      input.placeholder = endpointPlaceholderFor(providerId);
    }
    /**
     * Choosing "Enter a new endpoint" empties the URL box.
     *
     * Otherwise it keeps showing the endpoint that was selected a moment ago,
     * and because a typed URL is what decides whether the endpoint already
     * exists, that stale value made the form keep behaving as if a saved
     * endpoint were still chosen — the prefix field stayed hidden for the new
     * endpoint the user was in the middle of creating.
     */
    if (input && savedSelect && !useSavedEndpoint) input.value = "";
    const endpointHint = endpoint.querySelector(".field-hint");
    if (endpointHint) endpointHint.innerHTML = endpointHintFor(providerId);
  }

  const keyLabel = root.querySelector('[data-field="apiKey"] label');
  if (keyLabel) keyLabel.textContent = compatible ? "API key (optional)" : "API key";

  syncPrefixField(root);
}

/**
 * Show the prefix field only when the endpoint is new, and state the address
 * when it is not.
 *
 * The prefix belongs to the endpoint, so a key added to one that exists has
 * nothing to choose: its models already answer at a known address, and offering
 * a second value would produce the very collision prefixes were introduced to
 * fix. What the user needs instead is the address itself — it is what goes into
 * a client config — so the editable field is swapped for a line naming it.
 *
 * Driven by the URL rather than by which control supplied it: the user can reach
 * an existing endpoint either by picking one from the saved list or by typing its
 * URL, and both must land in the same state.
 */
function syncPrefixField(root = document.querySelector(".modal-body") || document) {
  const savedSelect = root.querySelector('[data-field="savedEndpoint"] select');
  const urlInput = root.querySelector('[data-field="baseUrl"] input');
  const url = (savedSelect?.value || urlInput?.value || "").trim();
  const existing = url ? state.connections.find((c) => c.baseUrl === url) : undefined;

  const prefixField = root.querySelector('[data-field="modelPrefix"]');
  const noteField = root.querySelector('[data-field="prefixInherited"]');

  if (prefixField) prefixField.style.display = existing ? "none" : "";
  if (noteField) {
    noteField.style.display = existing ? "" : "none";
    const note = noteField.querySelector("[data-prefix-note]");
    if (note) {
      const prefix = existing?.modelPrefixInUse || "";
      note.innerHTML = `This endpoint already exists. Its models are addressed <span class="mono">${Modal.escape(prefix)}/&lt;model-id&gt;</span>, and every API key on it shares that prefix — the name above is reused too.`;
    }
  }
}

function keyHint(provider) {
  if (!provider) return "";
  if (provider.id === "custom") {
    return "Point lbrouter at any OpenAI-compatible server: Ollama, vLLM, LM Studio, llama.cpp or a gateway. Leave the key blank if your server does not check one.";
  }
  if (provider.id === "custom-anthropic") {
    return "Point lbrouter at a gateway or server implementing Anthropic's Messages API. lbrouter appends <span class='mono'>/messages</span> and sends <span class='mono'>x-api-key</span> plus <span class='mono'>anthropic-version</span>.";
  }
  if (provider.id === "custom-responses") {
    return "Point lbrouter at a server that implements OpenAI's Responses API (<span class='mono'>POST /v1/responses</span>), not the older Chat Completions shape. lbrouter appends <span class='mono'>/responses</span> and translates other client formats into it. Leave the key blank if your server does not check one.";
  }
  const caveat = provider.note ? `<strong>Heads up:</strong> ${Modal.escape(provider.note)}<br>` : "";
  if (provider.apiKeyUrl) {
    return `${caveat}Get a key at <a href="${provider.apiKeyUrl}" target="_blank" rel="noopener">${new URL(provider.apiKeyUrl).host}</a>`;
  }
  return provider.website ? `${caveat}See <a href="${provider.website}" target="_blank" rel="noopener">${new URL(provider.website).host}</a>` : caveat;
}

/**
 * What to say under the provider picker before a sign-in starts. A provider that
 * carries a caveat leads with it: signing in and only then discovering the
 * tokens will not serve traffic is the worst way to learn it.
 */
function loginHint(provider) {
  if (!provider) return "";
  if (provider.note) return `<strong>Heads up:</strong> ${Modal.escape(provider.note)}`;
  return provider.oauth?.flow === "device"
    ? "You will get a short code to type into the provider's own site — no password passes through lbrouter."
    : "The provider's sign-in page opens in a new tab, and sends you back here when you approve.";
}

/**
 * The terms warning, rendered as a block rather than a hint.
 *
 * It is deliberately not folded into `loginHint`: that is a line of small grey
 * text above a button, which is where operational advice belongs. This is a
 * statement about the user's account and what they stand to lose, and it is
 * only useful if it is actually read — so it gets its own bordered block, and a
 * provider carrying one is flagged in the picker itself, before the choice is
 * made rather than after.
 *
 * Only the providers that present another app's identity have one. A provider
 * that takes a plain API key carries none, and shows nothing extra.
 */
function tosBlock(provider) {
  if (!provider?.tosWarning) return "";
  return `<div class="tos-warning">
    <strong>Terms of service</strong>
    <p>${Modal.escape(provider.tosWarning)}</p>
  </div>`;
}

async function editConnection(id) {
  const conn = state.connections.find((c) => c.id === id);
  if (!conn) return;

  const proxyOptions = state.proxies.map((p) => ({
    value: p.id,
    label: `${p.name} (${p.type})`,
  }));

  const values = await Modal.form(
    "Edit connection",
    [
      { name: "label", label: "Label", value: conn.label },
      /**
       * The endpoint's name and URL are not offered here.
       *
       * Both describe the server rather than this key, and both are shared with
       * every other key on it — editing them from one card would move or rename
       * that key alone and split the endpoint in two. They live on the group
       * header's "Edit endpoint" instead, where the change applies to all of
       * them at once. Pointed at rather than silently omitted, because a field
       * that is simply absent reads as a missing feature.
       */
      ...(isCompatibleProvider(conn.provider)
        ? [
            {
              type: "info",
              name: "endpointNote",
              html: `<p class="field-hint">This connection points at
                <span class="mono">${Modal.escape(conn.baseUrl || "—")}</span>${conn.endpointName ? ` (<span class="mono">${Modal.escape(conn.endpointName)}</span>)` : ""}.
                Its name and URL are shared with every key on this endpoint — edit them from
                <strong>Edit endpoint</strong> on the endpoint's header.</p>`,
            },
          ]
        : []),
      ...(conn.authType === "apikey"
        ? [
            {
              name: "apiKey",
              label: "Replace API key",
              type: "password",
              placeholder: "Leave blank to keep the current key",
              hint: conn.credentialPreview ? `Current key ends in ${conn.credentialPreview}` : "",
            },
          ]
        : []),
      {
        name: "weight",
        label: "Weight",
        type: "number",
        value: conn.weight,
        min: 0.1,
        step: 0.1,
        hint: "Higher weight = larger share of traffic among connections of the same provider.",
      },
      {
        name: "priority",
        label: "Priority",
        type: "number",
        value: conn.priority,
        min: 0,
        step: 1,
        hint: "0 is the highest. Connections with a larger number are only used when every lower-numbered one is unavailable.",
      },
      // Request pacing — only for account-login (oauth) connections, where making
      // traffic look like one real editor is what protects the account. API-key
      // connections have no such constraint, so the controls would only be noise.
      ...(conn.authType === "oauth"
        ? (() => {
            const eff = conn.pacingEffective || { maxConcurrent: 1, minGapMs: 400, jitterMs: 900 };
            const def = conn.pacingDefault || eff;
            const defLabel =
              def.maxConcurrent === 0 ? "no limit" : `${def.maxConcurrent} at a time`;
            return [
              {
                name: "pacingMode",
                label: "Request pacing",
                type: "select",
                value: conn.pacing ? "custom" : "default",
                options: [
                  { value: "default", label: `Recommended default — ${defLabel}` },
                  { value: "custom", label: "Custom — use the values below" },
                ],
                hint: "Account-login providers stay under the radar when their traffic looks like one editor: a few requests at a time, spaced out. Leave this on the default unless you knowingly need more throughput and accept the extra risk.",
              },
              {
                name: "pacingMaxConcurrent",
                label: "Max concurrent requests",
                type: "number",
                value: eff.maxConcurrent,
                min: 0,
                step: 1,
                hint: "How many requests may be in flight at once for this account. 0 = unlimited. 1 is safest — strictly one at a time. Only applies when pacing is set to Custom.",
              },
              {
                name: "pacingMinGapMs",
                label: "Minimum gap between requests (ms)",
                type: "number",
                value: eff.minGapMs,
                min: 0,
                step: 50,
                hint: "Floor delay between one request starting and the next. Only applies when pacing is Custom.",
              },
              {
                name: "pacingJitterMs",
                label: "Extra random gap (ms)",
                type: "number",
                value: eff.jitterMs,
                min: 0,
                step: 50,
                hint: "Added on top of the minimum gap so the cadence is not perfectly regular. Only applies when pacing is Custom.",
              },
            ];
          })()
        : []),
      ...(proxyOptions.length
        ? [
            {
              name: "proxyIds",
              label: "Route through proxies",
              type: "checklist",
              value: conn.proxyIds,
              options: proxyOptions,
              emptyText: "No proxies configured.",
            },
            {
              name: "proxyStrategy",
              label: "Proxy selection",
              type: "select",
              value: conn.proxyStrategy,
              // These values have to match the DB CHECK constraint exactly.
              // Note "none" still routes through the first active proxy — to go
              // direct, untick every proxy above instead.
              //
              // An account login may not rotate: one account appearing from a
              // new IP every request is exactly the fingerprint it is trying to
              // avoid. The router forces "none" for it, so the picker offers
              // only that rather than a choice that would be silently ignored.
              options:
                conn.authType === "oauth"
                  ? [
                      {
                        value: "none",
                        label: "Always the same proxy — one egress per account",
                      },
                    ]
                  : [
                      { value: "none", label: "First available — prefer the top proxy" },
                      { value: "round-robin", label: "Rotate — spread requests evenly" },
                      { value: "random", label: "Random — pick one per request" },
                    ],
              hint:
                conn.authType === "oauth"
                  ? "Account logins keep one IP: a rotating egress looks like an automated relay to the provider. Untick every proxy to send traffic direct."
                  : "Untick every proxy to send traffic direct.",
            },
            /**
             * The pin: a failed proxy must not quietly fall back to this host's
             * own address. For an account login that leaks the very IP the
             * assignment hides, so it is on by default and shown read-only; an
             * API-key key the operator owns has less at stake, so it stays a
             * switch.
             */
            ...(conn.authType === "oauth"
              ? [
                  {
                    type: "info",
                    name: "pinnedNote",
                    html: `<p class="field-hint">This account is <strong>pinned</strong> to its proxy: if the proxy is down, requests fail rather than fall back to this server's own IP.</p>`,
                  },
                ]
              : [
                  {
                    name: "proxyPinned",
                    label: "When a proxy is down",
                    type: "select",
                    value: conn.proxyPinned === true || conn.proxyPinned === undefined ? "yes" : "no",
                    options: [
                      { value: "yes", label: "Fail the request — never reveal this server's IP" },
                      { value: "no", label: "Fall back to a direct connection" },
                    ],
                    hint: "A pinned connection refuses rather than send traffic from this host's own address.",
                  },
                ]),
          ]
        : []),
    ],
    { submitLabel: "Save changes", wide: proxyOptions.length > 0 }
  );

  if (!values) return;

  try {
    await apiPatch(`/connections/${id}`, {
      label: values.label,
      weight: values.weight,
      priority: values.priority,
      ...(values.apiKey ? { credentials: { apiKey: values.apiKey } } : {}),
      // No baseUrl or endpointName here: both belong to the endpoint, which is
      // edited through the group header. See the note in the form above.
      ...(values.proxyIds ? { proxyIds: values.proxyIds, proxyStrategy: values.proxyStrategy } : {}),
      // Only an API-key connection exposes the pin as a choice; an OAuth one is
      // always pinned and has no field, so this stays out of its patch.
      ...(conn.authType !== "oauth" && values.proxyPinned
        ? { proxyPinned: values.proxyPinned === "yes" }
        : {}),
      // Pacing is only in the form for oauth connections. "default" clears the
      // override (null → category default); "custom" sends the explicit values.
      ...(conn.authType === "oauth"
        ? {
            pacing:
              values.pacingMode === "custom"
                ? {
                    maxConcurrent: values.pacingMaxConcurrent ?? 0,
                    minGapMs: values.pacingMinGapMs ?? 0,
                    jitterMs: values.pacingJitterMs ?? 0,
                  }
                : null,
          }
        : {}),
    });
    Toast.ok("Saved.");
    await refreshAll();
  } catch (error) {
    Modal.alert("Could not save", error.message);
  }
}

async function testConnection(id, button) {
  const original = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = "Testing…";
  }

  try {
    const result = await apiPost(`/connections/${id}/test`);

    if (result.success) {
      /**
       * Say when the model that answered is not the one the test started on: the
       * server refreshes a stale catalogue and retries once, so a pass can be on a
       * model the user never chose. Reporting only the latency would be true and
       * still leave them wondering why the list changed under them.
       */
      Toast.ok(
        result.rescanned
          ? `Works — the stored model list was out of date, so it was refreshed; ${result.model} replied in ${result.latencyMs}ms.`
          : `Works — ${result.model} replied in ${result.latencyMs}ms.`
      );
    } else {
      await Modal.info(
        "Test failed",
        `<p>${Modal.escape(result.error || "Unknown error")}</p>` +
          (result.status ? `<p class="field-hint">HTTP ${result.status} · model ${Modal.escape(result.model || "n/a")}</p>` : "") +
          (result.rescanned ? `<p class="field-hint">The model list was refreshed from the provider and a second model tried; both failed.</p>` : "") +
          (result.hint ? `<div class="card-note">${Modal.escape(result.hint)}</div>` : "")
      );
    }
    await refreshAll();
    return result.success;
  } catch (error) {
    Toast.err(error.message);
    return false;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = original;
    }
  }
}

/**
 * The model manager.
 *
 * A scan hands back the provider's whole catalogue — OpenRouter answers with
 * hundreds — and the old dialog could only show them as a wall of chips, then
 * replace the entire list through a textarea. So there was no way to ask "does
 * this one model actually work on my account", and no way to drop the ones that
 * do not without retyping the rest.
 *
 * Each row therefore acts on one model: test it, switch it off, or remove it.
 * Rows are re-rendered from a local copy of the list that every action updates,
 * so a 300-row dialog does not refetch the world on each click.
 */
async function manageModels(id) {
  const conn = state.connections.find((c) => c.id === id);
  if (!conn) return;
  const provider = providerOf(conn.provider);

  let models = conn.models.map((m) => ({ ...m }));
  let filter = "";
  let dirty = false;

  const enabledCount = () => models.filter((m) => m.enabled !== false).length;

  function testLabel(model) {
    if (!model.lastTest) return "";
    const when = new Date(model.lastTest.at).toLocaleString();
    return model.lastTest.ok
      ? `worked in ${model.lastTest.latencyMs}ms · ${when}`
      : `failed · ${when}`;
  }

  await Modal.custom({
    title: "Models",
    subtitle: `${conn.label} — ${provider?.name || conn.provider}`,
    wide: true,
    buttons: [
      { label: "Close", variant: "ghost", value: null },
      { label: "Add manually", variant: "secondary", value: "manual" },
      ...(provider?.canScanModels ? [{ label: "Scan from provider", variant: "primary", value: "scan" }] : []),
    ],
    onMount: (body, { close }) => {
      body.innerHTML = `
        <p>Only enabled models are routed to and offered when building a combo. Testing one sends it a real one-word request on this connection.</p>
        <div class="model-tools">
          <input type="text" placeholder="Filter by id…" data-role="filter">
          <span class="model-count" data-role="count"></span>
        </div>
        <div class="model-list" data-role="list"></div>`;

      const list = body.querySelector('[data-role="list"]');
      const count = body.querySelector('[data-role="count"]');
      const filterInput = body.querySelector('[data-role="filter"]');

      function render() {
        count.textContent = `${enabledCount()} of ${models.length} enabled`;

        const visible = models.filter((m) => m.id.toLowerCase().includes(filter));

        if (models.length === 0) {
          list.innerHTML = `<div class="model-empty">No models yet. ${
            provider?.canScanModels ? "Scan the provider" : "Add them manually"
          } to use this connection in a combo.</div>`;
          return;
        }
        if (visible.length === 0) {
          list.innerHTML = `<div class="model-empty">Nothing matches “${Modal.escape(filter)}”.</div>`;
          return;
        }

        list.innerHTML = visible
          .map((m) => {
            const off = m.enabled === false;
            const dot = m.lastTest ? (m.lastTest.ok ? "ok" : "bad") : "";
            return `
            <div class="model-row${off ? " is-off" : ""}" data-id="${Modal.escape(m.id)}">
              <span class="model-dot ${dot}" title="${Modal.escape(m.lastTest ? testLabel(m) : "never tested")}"></span>
              <span class="model-id" title="${Modal.escape(m.id)}">${Modal.escape(m.id)}</span>
              <span class="model-note">${Modal.escape(off ? "disabled" : testLabel(m))}</span>
              <button class="btn btn-secondary btn-sm" data-act="test">Test</button>
              <button class="btn btn-ghost btn-sm" data-act="toggle">${off ? "Enable" : "Disable"}</button>
              <button class="btn btn-ghost btn-sm" data-act="remove" title="Remove from this list">✕</button>
            </div>`;
          })
          .join("");
      }

      filterInput.addEventListener("input", () => {
        filter = filterInput.value.trim().toLowerCase();
        render();
      });

      list.addEventListener("click", async (event) => {
        const button = event.target.closest("button[data-act]");
        if (!button) return;
        const modelId = button.closest(".model-row").dataset.id;
        const model = models.find((m) => m.id === modelId);
        if (!model) return;

        const act = button.dataset.act;

        if (act === "test") {
          const original = button.textContent;
          button.disabled = true;
          button.textContent = "…";
          try {
            const result = await apiPost(`/connections/${id}/models/test`, { model: modelId });
            model.lastTest = result.lastTest;
            dirty = true;
            render();
            if (result.success) {
              Toast.ok(`${modelId} replied in ${result.latencyMs}ms.`);
            } else {
              await Modal.info(
                `${modelId} failed`,
                `<p>${Modal.escape(result.error || "Unknown error")}</p>` +
                  (result.status ? `<p class="field-hint">HTTP ${result.status}</p>` : "") +
                  (result.hint ? `<div class="card-note">${Modal.escape(result.hint)}</div>` : "")
              );
            }
          } catch (error) {
            Toast.err(error.message);
            button.disabled = false;
            button.textContent = original;
          }
          return;
        }

        if (act === "toggle") {
          const enabled = model.enabled === false;
          try {
            await apiPatch(`/connections/${id}/models`, { model: modelId, enabled });
            model.enabled = enabled;
            dirty = true;
            render();
          } catch (error) {
            Toast.err(error.message);
          }
          return;
        }

        if (act === "remove") {
          // Removing is the destructive one — a scan brings a disabled model
          // back with its state, but a removed one loses its test history.
          const ok = await Modal.confirm(
            "Remove this model?",
            `${modelId} will be dropped from ${conn.label}. Scanning the provider again will bring it back, without its test result. Use Disable to keep it in the list.`
          );
          if (!ok) return;
          const next = models.filter((m) => m.id !== modelId);
          try {
            const saved = await apiPut(`/connections/${id}/models`, { models: next });
            models = saved.models.map((m) => ({ ...m }));
            dirty = true;
            render();
          } catch (error) {
            Toast.err(error.message);
          }
        }
      });

      render();
    },
  }).then(async (action) => {
    // The card behind the dialog counts models and the combo picker reads them,
    // so both are stale the moment anything in here changed.
    if (dirty) await refreshAll();
    if (action === "scan") await refreshModels(id);
    if (action === "manual") await editModelsManually(id);
  });
}

async function refreshModels(id, quiet) {
  try {
    const result = await apiPost(`/connections/${id}/models/refresh`);
    await refreshAll();

    if (result.source === "provider") {
      Toast.ok(`Found ${result.models.length} models.`);
    } else if (!quiet) {
      // Nothing was read, so nothing was written: the list below is the one the
      // connection already had, which is why the wording no longer claims a
      // "built-in list" replaced it.
      await Modal.info(
        "Scan failed — your models were kept",
        `<p>This provider did not return a usable model list, so the ${result.models.length} model${result.models.length === 1 ? "" : "s"} already on this connection ${result.models.length === 1 ? "was" : "were"} left unchanged.</p>` +
          (result.error ? `<div class="card-error">${Modal.escape(result.error)}</div>` : "")
      );
    }
    // Straight back to the manager: a scan is almost always the first half of
    // "now let me turn off the ones I do not want".
    if (!quiet) await manageModels(id);
  } catch (error) {
    Toast.err(error.message);
  }
}

async function editModelsManually(id) {
  const conn = state.connections.find((c) => c.id === id);
  if (!conn) return;

  const values = await Modal.form(
    "Enter models",
    [
      {
        name: "models",
        label: "One model id per line",
        type: "textarea",
        rows: 8,
        value: conn.models.map((m) => m.id).join("\n"),
        hint: "Use the exact id the provider expects, e.g. <code>gpt-4o-mini</code> or <code>claude-sonnet-4-20250514</code>. Removing a line drops that model; the ones you keep hold on to their on/off state and test result.",
      },
    ],
    { submitLabel: "Save models" }
  );

  if (!values) return;

  const models = values.models.split("\n").map((line) => line.trim()).filter(Boolean);

  try {
    await apiPut(`/connections/${id}/models`, { models });
    Toast.ok(`Saved ${models.length} models.`);
    await refreshAll();
    await manageModels(id);
  } catch (error) {
    Modal.alert("Could not save models", error.message);
  }
}

async function toggleConnection(id, enabled) {
  try {
    await apiPatch(`/connections/${id}`, { enabled });
    await refreshAll();
  } catch (error) {
    Toast.err(error.message);
  }
}

async function clearCooldown(id) {
  try {
    await apiPatch(`/connections/${id}`, { clearCooldown: true });
    Toast.ok("Cooldown cleared.");
    await refreshAll();
  } catch (error) {
    Toast.err(error.message);
  }
}

async function removeConnection(id) {
  const conn = state.connections.find((c) => c.id === id);
  const usedBy = state.combos.filter((combo) =>
    combo.models.some((m) => m.startsWith(`${conn?.providerAlias}/`))
  );

  const ok = await Modal.confirm(
    "Delete connection?",
    `${conn?.label} and its stored credential will be removed.` +
      (usedBy.length
        ? ` ${usedBy.length} combo(s) reference this provider and may stop working: ${usedBy.map((c) => c.name).join(", ")}.`
        : ""),
    { confirmLabel: "Delete", danger: true }
  );
  if (!ok) return;

  try {
    await apiDelete(`/connections/${id}`);
    Toast.ok("Deleted.");
    await refreshAll();
  } catch (error) {
    Toast.err(error.message);
  }
}

// ── OAuth login ────────────────────────────────────────────────────────────

async function showOAuthLogin(presetProvider) {
  if (presetProvider === "activepieces") return showActivepiecesLogin();
  const oauthProviders = state.registry.filter((p) => (p.oauth || p.accountLogin) && !p.hidden);

  if (oauthProviders.length === 0) {
    return Modal.alert("No account logins available", "None of the configured providers support OAuth sign-in.");
  }

  const current = (presetProvider && providerOf(presetProvider)) || oauthProviders[0];

  const values = await Modal.form(
    "Sign in with an account",
    [
      {
        type: "info",
        html: "<p>Sign in to an existing account. brouter stores encrypted tokens. Providers without token refresh require you to sign in again when the session expires.</p>",
      },
      {
        name: "provider",
        label: "Provider",
        type: "select",
        value: current.id,
        options: oauthProviders.map((p) => ({
          value: p.id,
          // A provider that signs in as another application is marked here, so
          // the choice is informed before it is made rather than after.
          label: `${p.name} (${p.accountLogin ? "email/password" : p.oauth.flow === "device" ? "device code" : "browser"})${p.tosWarning ? " — impersonates its client" : ""}`,
        })),
        // A provider whose tokens will not actually serve traffic has to say so
        // here, not after the user has signed in and hit a 401.
        onChange: (value, select) => {
          const field = select.closest(".field");
          const hint = field.querySelector(".field-hint");
          if (hint) hint.innerHTML = loginHint(providerOf(value));

          // The warning belongs to the selected provider, so the block is
          // replaced rather than appended — otherwise switching between two
          // providers that both carry one stacks them.
          const host = select.closest(".modal-body")?.querySelector('[data-field="tosNote"]');
          if (host) host.innerHTML = tosBlock(providerOf(value));
        },
        hint: loginHint(current),
      },
      { name: "label", label: "Label (optional)", placeholder: "e.g. Personal ChatGPT" },
      /**
       * Route the sign-in through a proxy, so the account is never seen signing
       * in from this host's own address. The connection it becomes is pinned to
       * the same egress, so the tokens are spent from the IP they were issued to.
       * Offered only when a proxy exists — an install with none should not be
       * told about a feature it cannot use.
       */
      ...(state.proxies.length
        ? [
            {
              name: "proxyIds",
              label: "Sign in through proxies (optional)",
              type: "checklist",
              value: [],
              options: state.proxies.map((p) => ({
                value: p.id,
                label: `${p.name} (${p.type})`,
              })),
              hint: "The account is pinned to this egress for its traffic too. Leave empty to sign in from this server's own address.",
            },
          ]
        : []),
      /**
       * The terms warning, under the picker and above the button.
       *
       * A field of its own so `onChange` has a stable element to refill, and so
       * it reads as a block rather than as another line of hint text. Empty for
       * a provider that takes a plain API key.
       */
      { type: "info", name: "tosNote", html: tosBlock(current) },
    ],
    { submitLabel: "Start sign-in" }
  );

  if (!values) return;

  if (values.provider === "activepieces") return showActivepiecesLogin(undefined, values);

  try {
    const session = await apiPost("/oauth/start", {
      provider: values.provider,
      label: values.label || undefined,
      ...(values.proxyIds && values.proxyIds.length ? { proxyIds: values.proxyIds } : {}),
    });
    await runOAuthSession(session);
  } catch (error) {
    Modal.alert("Could not start sign-in", error.message);
  }
}

async function reauthConnection(id) {
  if (state.connections.find(c => c.id === id)?.provider === "activepieces") return showActivepiecesLogin(id);
  try {
    const session = await apiPost("/oauth/start", { connectionId: id });
    await runOAuthSession(session);
  } catch (error) {
    Modal.alert("Could not start sign-in", error.message);
  }
}

async function showActivepiecesLogin(connectionId, preset = {}) {
  const conn = state.connections.find(c => c.id === connectionId);
  const values = await Modal.form("Sign in to Activepieces", [
    { type: "info", html: "<p>Uses your Activepieces chat credits. Only the session token is stored, encrypted; your password is not saved. Re-sign in when the session expires. Chat requests leave conversations in your Activepieces account.</p>" },
    { name: "email", label: "Email", type: "email", value: conn?.account || "", required: true },
    { name: "password", label: "Password", type: "password", required: true },
    { name: "label", label: "Label (optional)", value: conn?.label || preset.label || "" },
    ...(!connectionId && state.proxies.length ? [{ name: "proxyIds", label: "Sign in through proxies (optional)", type: "checklist", value: preset.proxyIds || [], options: state.proxies.map(p => ({ value: p.id, label: p.name })) }] : []),
  ], { submitLabel: "Sign in", validate: v => !v.email || !v.password ? "Enter your email and password." : null });
  if (!values) return;
  try {
    await apiPost("/activepieces/login", { ...values, ...(connectionId ? { connectionId } : {}) });
    Toast.ok("Activepieces connected.");
    await refreshAll();
  } catch (error) { Modal.alert("Could not sign in", error.message); }
}

/**
 * Show the waiting UI and poll until the login finishes. Device flow shows a
 * code to type; PKCE opens the provider's page and waits for the callback.
 */
async function runOAuthSession(session) {
  const provider = providerOf(session.provider);
  let stopped = false;

  /**
   * The server may have started a different grant than the provider's usual one —
   * a device code because the port its browser login demands was taken. A user who
   * clicked "sign in" and got a code to type is owed the reason.
   */
  const notice = session.notice
    ? `<p class="notice">${Modal.escape(session.notice)}</p>`
    : "";

  /**
   * Three ways a login can finish, and the body has to match the one running.
   *
   * `manualCompletion` is the server saying it will never receive the redirect:
   * the provider's client only accepts a loopback address, which resolves on the
   * *user's* machine, so they approve there and paste the URL back. Polling would
   * wait forever, so this branch swaps the spinner for an input.
   */
  const body = session.manualCompletion
    ? `${notice}
       <p>${article(provider?.name || "provider")} ${Modal.escape(provider?.name || "provider")} sign-in has opened in a new tab. Approve access there.</p>
       <p>Your browser will then try to open a <span class="mono">localhost</span> address and show an error or a refused-connection page — <strong>that is expected</strong>, because nothing is listening on your machine. Copy the full URL from the address bar and paste it here.</p>
       <p class="field-hint">If nothing opened, <a href="${session.authUrl}" target="_blank" rel="noopener">open the sign-in page</a>.</p>
       <div class="field">
         <label for="oauthPasted">Redirected URL</label>
         <input type="text" id="oauthPasted" placeholder="http://127.0.0.1/callback?code=…" autocomplete="off" spellcheck="false">
       </div>
       <p class="field-hint" id="oauthStatus"></p>`
    : session.flow === "device"
      ? `${notice}
         <p>Open <a href="${session.verificationUri}" target="_blank" rel="noopener">${new URL(session.verificationUri).host}</a> and enter this code:</p>
         <div class="big-code">${Modal.escape(session.userCode)}</div>
         <p class="field-hint" id="oauthStatus"><span class="spinner"></span> Waiting for you to approve…</p>`
      : `${notice}
         <p>${article(provider?.name || "provider")} ${Modal.escape(provider?.name || "provider")} sign-in page has opened in a new tab. Approve access there and come back.</p>
         <p class="field-hint">If nothing opened, <a href="${session.authUrl}" target="_blank" rel="noopener">open it manually</a>.</p>
         <p class="field-hint" id="oauthStatus"><span class="spinner"></span> Waiting for approval…</p>`;

  /**
   * Both browser-based grants open the consent page for the user. They differ
   * only in how the login finishes — PKCE waits for a redirect back to brouter,
   * external-link has the server poll the provider — and neither difference
   * changes what the user does here, which is approve in the new tab.
   */
  /**
   * Every browser-based grant opens its consent page for the user. They differ
   * only in how the login finishes — PKCE waits for a redirect back to brouter,
   * external-link and zcode have the server poll the provider, commandcode waits
   * for the provider to post a key to the router's own listener — and none of
   * that changes what the user does here, which is approve in the new tab.
   */
  const OPENS_IN_BROWSER = ["pkce", "external-link", "zcode", "commandcode", "perch"];
  if (OPENS_IN_BROWSER.includes(session.flow)) {
    window.open(session.authUrl, "_blank", "noopener");
  }

  const dialog = Modal.custom({
    title: `Sign in to ${provider?.name || session.provider}`,
    body,
    dismissable: false,
    buttons: session.manualCompletion
      ? [
          { label: "Cancel", variant: "ghost", value: null },
          {
            label: "Finish sign-in",
            variant: "primary",
            async onClick(bodyEl) {
              const input = bodyEl.querySelector("#oauthPasted");
              const status = bodyEl.querySelector("#oauthStatus");
              const pasted = input?.value.trim();
              if (!pasted) {
                Toast.show("Paste the URL you were redirected to.", "err");
                return Modal.KEEP_OPEN;
              }
              status.innerHTML = '<span class="spinner"></span> Completing sign-in…';
              try {
                await apiPost(`/oauth/session/${session.id}/complete`, { url: pasted });
              } catch (error) {
                // Left open on purpose: the code may be a partial paste, and
                // retyping it is the whole fix.
                status.textContent = "";
                Toast.err(error.message);
                return Modal.KEEP_OPEN;
              }
              stopped = true;
              Toast.ok("Signed in — connection created.");
              await refreshAll();
              return true;
            },
          },
        ]
      : [{ label: "Cancel", variant: "ghost", value: null }],
    onMount: (bodyEl, { close }) => {
      // Nothing will arrive on its own, so there is nothing to poll for.
      if (session.manualCompletion) {
        setTimeout(() => bodyEl.querySelector("#oauthPasted")?.focus(), 60);
        return;
      }

      const interval = Math.max(2, session.interval || 3) * 1000;

      const poll = async () => {
        if (stopped) return;
        try {
          const latest = await apiGet(`/oauth/session/${session.id}`);

          if (latest.status === "success") {
            stopped = true;
            close("success");
            Toast.ok("Signed in — connection created.");
            await refreshAll();
            return;
          }

          if (latest.status === "error") {
            stopped = true;
            close("error");
            Modal.alert("Sign-in failed", latest.error || "Unknown error");
            return;
          }
        } catch (error) {
          stopped = true;
          close("error");
          Toast.err(error.message);
          return;
        }
        setTimeout(poll, interval);
      };

      setTimeout(poll, interval);
    },
  });

  const result = await dialog;
  stopped = true;

  /**
   * Cancelling has to tell the server, not just close the dialog. A login that
   * borrows a fixed local port (Codex's 1455) keeps holding it until the session
   * expires minutes later, and the next attempt then fails on brouter's own
   * abandoned listener. Best effort: if the session is already gone, so is the port.
   */
  if (result === null) {
    try {
      await apiDelete(`/oauth/session/${session.id}`);
    } catch {}
    await refreshAll();
  }
}

// ── Combos ─────────────────────────────────────────────────────────────────

const STRATEGY_INFO = {
  fallback: "Try models in order. The next one is used only when the previous fails. Best for cost control: put the cheap model first.",
  "round-robin": "Rotate evenly through the models. Best for spreading quota across several accounts.",
  weighted: "Random pick biased by weight. Best when accounts have different capacity — a paid key can take 10× the traffic of a free one.",
  fusion: "Ask every model in parallel, then have a judge model pick the best answer. Highest quality, highest cost, no streaming.",
  cheapest: "Answer with the cheapest healthy model, and climb to the next-cheapest only when it fails. Set a relative cost per member — no need to keep them in order by hand.",
};

function renderCombos() {
  const host = document.getElementById("combosList");

  if (state.combos.length === 0) {
    host.innerHTML = `
      <div class="empty">
        <h3>No combos yet</h3>
        <p>A combo bundles several models behind one name, with a routing strategy of your choice.</p>
        <button class="btn btn-primary" onclick="showAddCombo()">Create a combo</button>
      </div>`;
    return;
  }

  host.innerHTML = state.combos
    .map((combo) => {
      const stats = combo.stats || {};
      const total = stats.totalRequests || 0;
      const failures = stats.totalFailures || 0;
      const successRate = total ? Math.round(((total - failures) / total) * 100) : null;

      // Health badge, mirroring the connection card: a combo with a live failure
      // streak is "failing", one that has served traffic without a current streak
      // is "healthy", and one never used says so rather than faking a rate.
      const badge =
        total === 0
          ? '<span class="badge badge-off">Unused</span>'
          : stats.consecutiveFailures > 0
          ? '<span class="badge badge-err">Failing</span>'
          : successRate !== null && successRate < 90
          ? '<span class="badge badge-warn">Degraded</span>'
          : '<span class="badge badge-ok">Healthy</span>';

      return `
    <div class="card">
      <div class="card-top">
        <div>
          <div class="card-title">
            @${Modal.escape(combo.name)}
            <span class="badge badge-info">${Modal.escape(combo.strategy)}</span>
            ${badge}
          </div>
          <div class="card-meta">
            <span>${combo.models.length} model${combo.models.length === 1 ? "" : "s"}</span>
            ${combo.judgeModel ? `<span>judge: ${Modal.escape(combo.judgeModel)}</span>` : ""}
            ${combo.strategy === "round-robin" ? `<span>sticky ${combo.stickyLimit || 1}</span>` : ""}
            ${
              total
                ? `<span>${successRate}% ok over ${total} req</span>${stats.avgLatencyMs ? `<span>~${stats.avgLatencyMs}ms</span>` : ""}`
                : "<span>never used</span>"
            }
          </div>
          ${combo.description ? `<div class="card-meta"><span>${Modal.escape(combo.description)}</span></div>` : ""}
        </div>
        <div class="card-actions">
          <button class="btn btn-secondary btn-sm" onclick="copyText('@${Modal.escape(combo.name)}')">Copy id</button>
          <button class="btn btn-ghost btn-sm" onclick="showEditCombo('${Modal.escape(combo.name)}')">Edit</button>
          <button class="btn btn-danger btn-sm" onclick="removeCombo('${Modal.escape(combo.name)}')">Delete</button>
        </div>
      </div>
      ${comboActivityStrip(state.comboActivity[combo.name])}
      <div class="chips">
        ${combo.models
          .map(
            (m, i) =>
              /*
               * Ranked, because a combo's list is a priority order and the chips
               * were otherwise indistinguishable from an unordered set — there
               * was no way to see which model runs first without opening the
               * edit dialog. Only numbered when there is more than one member;
               * a lone "1" on every single-model combo is noise.
               */
              `<span class="chip">${
                combo.models.length > 1 ? `<span class="chip-rank">${i + 1}</span>` : ""
              }${Modal.escape(m)}${
                combo.weights?.[i] ? ` ×${combo.weights[i]}` : ""
              }${
                typeof combo.costs?.[i] === "number" ? ` · $${combo.costs[i]}` : ""
              }</span>`
          )
          .join("")}
      </div>
    </div>`;
    })
    .join("");
}

/**
 * A recent-activity strip for a combo card: a "Status / Lat. / TPS" row over a
 * row of per-request ticks, coloured by outcome. Mirrors the connection view's
 * health strip. Renders nothing when the combo has no recent traffic, so an
 * unused combo stays clean rather than showing an empty bar.
 */
function comboActivityStrip(activity) {
  if (!activity || !activity.ticks || activity.ticks.length === 0) return "";

  const ticks = activity.ticks
    .map((t) => {
      // A slow-but-ok request is amber, so the strip shows degradation the
      // success rate alone hides — the same read the topbar sparkline gives.
      const cls = !t.ok ? "tick-err" : t.latencyMs > 20000 ? "tick-warn" : "tick-ok";
      const title = `${t.ok ? "ok" : "failed"} · ${t.latencyMs}ms`;
      return `<span class="tick ${cls}" title="${title}"></span>`;
    })
    .join("");

  const rate = activity.successRate;
  const rateCls = rate === null ? "" : rate >= 90 ? "spark-ok" : rate >= 50 ? "spark-warn" : "spark-err";
  const lat = activity.avgLatencyMs >= 1000
    ? `${(activity.avgLatencyMs / 1000).toFixed(2)}s`
    : `${activity.avgLatencyMs}ms`;

  return `
      <div class="combo-activity">
        <div class="combo-activity-head">
          <span class="combo-activity-label">Status <b class="${rateCls}">${rate === null ? "—" : `${rate}%`}</b></span>
          <span class="combo-activity-label">Lat. <b>${lat}</b></span>
          <span class="combo-activity-label">TPS <b>${activity.tps ? `${activity.tps}t/s` : "—"}</b></span>
        </div>
        <div class="spark">${ticks}</div>
      </div>`;
}

async function loadAvailableModels() {
  const groups = await apiGet("/combos/available-models");
  return groups.map((group) => ({
    label: `${group.connectionLabel} — ${group.providerName}`,
    items: group.models.map((m) => ({
      value: m.value,
      label: m.value,
      // The endpoint the model is reached through, so the row's test button
      // knows which connection to send the probe down.
      connectionId: group.connectionId,
      // The provider's own id, without the combo prefix the test endpoint wants.
      id: m.id,
      lastTest: m.lastTest,
    })),
  }));
}

/**
 * A small per-row "Test" button for the combo's model lists.
 *
 * A combo is only as good as its members, and a model that was working when it
 * was added can start answering 404 or 403 without the combo itself looking
 * broken — the failure only shows up on the requests that happen to reach it.
 * Probing from here answers "is this one still alive?" before it joins the
 * combo, or while deciding whether it should leave.
 *
 * The verdict is written back onto the `item` the lists were built from, so
 * both lists (and every later redraw) show the same state from one probe.
 */
function comboTestButton(item, states) {
  const btn = document.createElement("button");
  btn.type = "button";
  // A button inside the checklist's <label> must not also toggle the box.
  btn.addEventListener("click", (event) => event.preventDefault());

  const paint = () => {
    const test = item.lastTest;
    btn.textContent = states.has(item.value) ? "…" : test ? (test.ok ? "✓" : "✕") : "Test";
    btn.disabled = states.has(item.value) || !item.connectionId;
    btn.className =
      "row-test" +
      (test && !states.has(item.value) ? (test.ok ? " ok" : " bad") : "");
    btn.title = !item.connectionId
      ? "This model's connection is gone — test it from Connections."
      : states.has(item.value)
        ? "Testing…"
        : test
          ? `${test.ok ? "Worked" : "Failed"} in ${test.latencyMs ?? "?"}ms — ${new Date(test.at).toLocaleString()}. Click to test again.`
          : "Send a one-word request to check this model still answers.";
  };
  paint();

  btn.addEventListener("click", async () => {
    if (!item.connectionId || states.has(item.value)) return;
    states.add(item.value);
    paint();
    try {
      const result = await apiPost(
        `/connections/${encodeURIComponent(item.connectionId)}/models/test`,
        { model: item.id }
      );
      item.lastTest = result.lastTest;
      /**
       * Both outcomes are announced, not just thrown errors.
       *
       * The button already turns ✓ or ✕, but a verdict that only shows up as a
       * one-character change on a small button is easy to miss — and the two
       * failures are different things the admin needs told apart: a probe that
       * ran and found the model dead (a verdict, so a toast), versus a request
       * that never reached the server (an exception, handled below).
       */
      if (result.success) {
        Toast.ok(`${item.value} replied in ${result.latencyMs}ms.`);
      } else {
        const reason = result.error || (result.status ? `HTTP ${result.status}` : "No reply");
        Toast.err(`${item.value} failed — ${shortError(reason)}`);
      }
    } catch (error) {
      Toast.err(`${item.value}: ${error.message}`);
    } finally {
      states.delete(item.value);
      paint();
    }
  });

  // The order list rebuilds its rows on every reorder; re-apply what this
  // button last showed so a moved row does not lose its verdict.
  btn.refreshState = paint;
  return btn;
}

/**
 * A provider's error, cut down to the part a person can read.
 *
 * Several providers answer a failed call with their own JSON envelope rather
 * than a sentence, and pasting that into a toast put a wall of escaped quotes on
 * screen that said less than the one message inside it. Pull out the first
 * human-looking message and cap the rest, so the toast stays a toast.
 */
function shortError(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "No reply";
  if (text.startsWith("{") || text.startsWith("[") || text.startsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string" && parsed.trim()) return clampText(parsed.trim());
      const message =
        parsed?.error?.message ||
        parsed?.errors?.[0]?.message ||
        parsed?.error ||
        parsed?.message ||
        parsed?.detail;
      if (typeof message === "string" && message.trim()) return clampText(message.trim());
    } catch {
      // Not JSON after all — fall through and show the text itself.
    }
  }
  return clampText(text);
}

function clampText(text, max = 160) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function showAddCombo() {
  let groups;
  try {
    groups = await loadAvailableModels();
  } catch (error) {
    return Modal.alert("Could not load models", error.message);
  }

  const total = groups.reduce((sum, g) => sum + g.items.length, 0);
  if (total === 0) {
    return Modal.alert(
      "No models to combine",
      "Add a connection first, then scan or enter its models. Those models become the choices here."
    );
  }

  await comboForm({ mode: "create", groups });
}

async function showEditCombo(name) {
  const combo = state.combos.find((c) => c.name === name);
  if (!combo) return;

  let groups;
  try {
    groups = await loadAvailableModels();
  } catch (error) {
    return Modal.alert("Could not load models", error.message);
  }

  // Keep already-selected models selectable even if their connection changed.
  const known = new Set(groups.flatMap((g) => g.items.map((i) => i.value)));
  const missing = combo.models.filter((m) => !known.has(m));
  if (missing.length) {
    groups.push({ label: "Currently in this combo", items: missing.map((m) => ({ value: m, label: m })) });
  }

  await comboForm({ mode: "edit", groups, combo });
}

async function comboForm({ mode, groups, combo }) {
  const flat = groups.flatMap((g) => g.items);
  let strategy = combo?.strategy || "fallback";
  /**
   * The saved order, and the whole point of this form: a combo's model list is
   * its priority order — the first member is tried first. Kept as its own
   * variable because the checklist beside it cannot express an order, so the
   * two are synced by hand below.
   */
  let ordered = [...(combo?.models || [])];
  /** Display label per value, for the ordered list; falls back to the address. */
  const labels = new Map(flat.map((item) => [item.value, item.label || item.value]));
  /** Models with a probe in flight, shared by both lists' test buttons. */
  const testing = new Set();
  const itemsByValue = new Map(flat.map((item) => [item.value, item]));
  const testButton = (value) => {
    const item = itemsByValue.get(value);
    return item ? comboTestButton(item, testing) : null;
  };

  /**
   * The two controls are kept in step by hand, because neither can express what
   * the other does: the checklist picks models but has no order, the ordered
   * list has an order but cannot reach the catalogue's groups. Each writes to
   * `ordered`, then redraws the other.
   *
   * Bound in `onMount`, which is where the rendered fields first exist.
   */
  let checklistEl = null;
  let orderFieldEl = null;

  /** Redraw the ordered list from `ordered`, which this scope owns. */
  function refreshOrder() {
    orderFieldEl?.refresh?.(ordered);
  }

  /** Re-tick the checklist boxes to match `ordered`. */
  function syncCheckboxes() {
    checklistEl
      ?.querySelectorAll("input[type=checkbox]")
      .forEach((box) => (box.checked = ordered.includes(box.value)));
  }

  const values = await Modal.form(
    mode === "create" ? "New combo" : `Edit @${combo.name}`,
    [
      {
        name: "name",
        label: "Name",
        value: combo?.name || "",
        placeholder: "e.g. smart, cheap, daily-driver",
        hint:
          mode === "create"
            ? "Your apps will call this as <code>@name</code> in the model field."
            : "Renaming changes the model name your apps send — update them too.",
      },
      {
        name: "strategy",
        label: "Strategy",
        type: "select",
        value: strategy,
        options: Object.keys(STRATEGY_INFO).map((key) => ({ value: key, label: strategyLabel(key) })),
        onChange: (value, select) => {
          strategy = value;
          const hint = select.closest(".field").querySelector(".field-hint");
          if (hint) hint.textContent = STRATEGY_INFO[value];
        },
        hint: STRATEGY_INFO[strategy],
      },
      {
        name: "models",
        label: "Models in this combo",
        type: "checklist",
        searchable: true,
        value: ordered,
        groups,
        itemAction: testButton,
        /**
         * Ticking a box adds the model to the end of the priority order;
         * unticking one drops it. The ordered list below is redrawn either way,
         * so the two controls can never disagree about what is selected.
         */
        onChange: (list) => {
          ordered = [
            ...ordered.filter((value) => list.includes(value)),
            ...list.filter((value) => !ordered.includes(value)),
          ];
          refreshOrder();
        },
        hint:
          "Tick the models to include. The order they run in is set in the list below. " +
          "“Test” sends one tiny request to a model before you rely on it.",
      },
      {
        name: "modelsOrdered",
        label: "Priority order",
        type: "order",
        value: ordered,
        labels,
        itemAction: testButton,
        emptyText: "Tick a model above to add it.",
        /**
         * Reordering or removing here writes straight back to `ordered`, and a
         * removal has to un-tick the box above it — otherwise the checklist
         * would still claim the model is in the combo.
         */
        onChange: (list) => {
          ordered = list;
          // A removal here has to un-tick the box above it, or the checklist
          // would still claim the model is in the combo.
          syncCheckboxes();
        },
        hint:
          "Tried in this order. For <strong>fallback</strong>, the first model is used until it fails, " +
          "then the next one takes over — put the cheap or fast model first.",
      },
      {
        name: "judgeModel",
        label: "Judge model (fusion only)",
        type: "select",
        value: combo?.judgeModel || "",
        options: [
          { value: "", label: "— none —" },
          ...flat.map((item) => ({ value: item.value, label: item.value })),
        ],
        hint: "Fusion sends every answer to this model and asks it to pick the best one.",
      },
      {
        name: "stickyLimit",
        label: "Sticky requests (round-robin only)",
        type: "number",
        value: combo?.stickyLimit || 1,
        min: 1,
        hint: "How many consecutive requests stay on the same model before rotating.",
      },
      {
        name: "description",
        label: "Note (optional)",
        value: combo?.description || "",
        placeholder: "What is this combo for?",
      },
    ],
    {
      wide: true,
      submitLabel: mode === "create" ? "Create combo" : "Save changes",
      onMount: (_body, { fields }) => {
        checklistEl = fields.models;
        orderFieldEl = fields.modelsOrdered;
      },
      validate: (v) => {
        if (!v.name) return "Give the combo a name.";
        if (!/^[a-zA-Z0-9._:-]+$/.test(v.name)) {
          return "Name may only use letters, numbers, dot, dash, colon and underscore.";
        }
        if (!v.modelsOrdered || v.modelsOrdered.length === 0) return "Select at least one model.";
        if (v.strategy === "fusion" && v.modelsOrdered.length < 2) {
          return "Fusion needs at least two models to compare.";
        }
        if (v.strategy === "fusion" && !v.judgeModel) return "Fusion needs a judge model.";
        return null;
      },
    }
  );

  if (!values) return;

  const payload = {
    name: values.name,
    strategy: values.strategy,
    // The ordered list, not the checklist: same members, but in the priority
    // order the user set — which is the whole reason both controls exist.
    models: values.modelsOrdered,
    judgeModel: values.judgeModel || undefined,
    stickyLimit: values.stickyLimit || 1,
    description: values.description || undefined,
  };

  try {
    if (mode === "create") {
      await apiPost("/combos", payload);
      Toast.ok(`Created @${values.name}.`);
    } else {
      // The URL addresses the combo by its current name; the payload carries the
      // new one, so a rename is just another field on the same request.
      await apiPatch(`/combos/${encodeURIComponent(combo.name)}`, payload);
      Toast.ok(
        values.name === combo.name ? "Combo saved." : `Renamed to @${values.name}.`
      );
    }
    await refreshAll();

    if (values.strategy === "weighted") {
      await editComboWeights(values.name);
    }
    if (values.strategy === "cheapest") {
      await editComboCosts(values.name);
    }
  } catch (error) {
    Modal.alert("Could not save combo", error.message);
  }
}

function strategyLabel(key) {
  return {
    fallback: "Fallback — first that works",
    "round-robin": "Round-robin — take turns",
    weighted: "Weighted — share by capacity",
    fusion: "Fusion — ask all, judge best",
    cheapest: "Cheapest — lowest cost that works",
  }[key];
}

/** Weighted combos need one weight per model; ask for them right after saving. */
async function editComboWeights(name) {
  const combo = state.combos.find((c) => c.name === name);
  if (!combo) return;

  const values = await Modal.form(
    "Traffic weights",
    combo.models.map((model, index) => ({
      name: `w${index}`,
      label: model,
      type: "number",
      value: combo.weights?.[index] ?? 1,
      min: 0.1,
      step: 0.1,
    })),
    {
      subtitle: "Higher numbers take a larger share of requests. Equal numbers behave like round-robin.",
      submitLabel: "Save weights",
    }
  );

  if (!values) return;

  const weights = combo.models.map((_, i) => Number(values[`w${i}`]) || 1);

  try {
    await apiPatch(`/combos/${encodeURIComponent(name)}`, { weights });
    Toast.ok("Weights saved.");
    await refreshAll();
  } catch (error) {
    Modal.alert("Could not save weights", error.message);
  }
}

/**
 * A cheapest combo orders its members by cost, so ask for one figure each right
 * after it is saved — the same follow-up the weighted strategy uses for weights.
 *
 * The figure is a *relative* cost, not a bill: the operator's input price per
 * million tokens is the natural number to type, but only the ordering matters.
 * Left blank means unknown, and that member sorts last while staying usable, so
 * an optional field is honest here rather than a required one.
 */
async function editComboCosts(name) {
  const combo = state.combos.find((c) => c.name === name);
  if (!combo) return;

  const values = await Modal.form(
    "Model costs",
    combo.models.map((model, index) => ({
      name: `c${index}`,
      label: model,
      type: "number",
      value: combo.costs?.[index] ?? "",
      min: 0,
      step: 0.01,
      placeholder: "e.g. 0.15",
    })),
    {
      subtitle:
        "A relative cost per model — its input price per million tokens works well. The cheapest healthy model answers first; a failure climbs to the next cheapest. Blank means unknown (sorts last).",
      submitLabel: "Save costs",
    }
  );

  if (!values) return;

  // An emptied field is "unknown", represented as null rather than 0 — a real
  // cost of 0 would rank the model cheapest of all, which is rarely what a
  // cleared field means.
  const costs = combo.models.map((_, i) => {
    const raw = values[`c${i}`];
    return raw === "" || raw === null || raw === undefined ? null : Number(raw);
  });

  try {
    await apiPatch(`/combos/${encodeURIComponent(name)}`, { costs });
    Toast.ok("Costs saved.");
    await refreshAll();
  } catch (error) {
    Modal.alert("Could not save costs", error.message);
  }
}

async function removeCombo(name) {
  const ok = await Modal.confirm(
    "Delete combo?",
    `Apps calling @${name} will start getting errors.`,
    { confirmLabel: "Delete", danger: true }
  );
  if (!ok) return;

  try {
    await apiDelete(`/combos/${encodeURIComponent(name)}`);
    Toast.ok("Deleted.");
    await refreshAll();
  } catch (error) {
    Toast.err(error.message);
  }
}

// ── API keys ───────────────────────────────────────────────────────────────

function renderKeys() {
  const base = state.meta?.baseUrl || "";
  const anthropicMessagesUrl = state.meta?.anthropicMessagesUrl || `${base}/messages`;
  document.getElementById("endpointBox").innerHTML = `
    <div class="endpoint-options">
      <section class="endpoint-option">
        <h4>OpenAI-Compatible</h4>
        <div class="endpoint-row"><label>Base URL</label><code>${Modal.escape(base)}</code></div>
        <div class="endpoint-row"><label>Chat endpoint</label><code>${Modal.escape(state.meta?.chatCompletionsUrl || "")}</code></div>
        <div class="endpoint-row"><label>Responses endpoint</label><code>${Modal.escape(state.meta?.responsesUrl || `${base}/responses`)}</code></div>
        <div class="endpoint-row"><label>API key</label><code>one of the keys below</code></div>
        <div class="endpoint-row"><label>Model field</label><code>provider/model</code> or <code>@combo</code></div>
      </section>
      <section class="endpoint-option">
        <h4>Anthropic-Compatible</h4>
        <div class="endpoint-row"><label>Base URL</label><code>${Modal.escape(base)}</code></div>
        <div class="endpoint-row"><label>Messages endpoint</label><code>${Modal.escape(anthropicMessagesUrl)}</code></div>
        <div class="endpoint-row"><label>API key</label><code>x-api-key: br_…</code></div>
        <div class="endpoint-row"><label>Model field</label><code>provider/model</code> or <code>@combo</code></div>
        <p class="endpoint-note">Use the Anthropic Messages API and set <code>anthropic-version: 2023-06-01</code>.</p>
      </section>
    </div>
  `;

  const host = document.getElementById("keysList");

  if (state.keys.length === 0) {
    host.innerHTML = `
      <div class="empty">
        <h3>No API keys yet</h3>
        <p>Create one and put it in your app's OpenAI API key field.</p>
        <button class="btn btn-primary" onclick="showAddApiKey()">Create a key</button>
      </div>`;
    return;
  }

  host.innerHTML = state.keys.map(keyCard).join("");
}

/** One API-key card, including any policy the key carries. */
function keyCard(key) {
  const expired = key.expiresAt && new Date(key.expiresAt) <= new Date();
  const badge = !key.enabled
    ? '<span class="badge badge-off">Disabled</span>'
    : expired
    ? '<span class="badge badge-err">Expired</span>'
    : '<span class="badge badge-ok">Active</span>';

  // Only the caps that are actually set are worth showing, each as "used/limit".
  const limits = [];
  if (key.requestLimit != null) {
    limits.push(`${key.requestCount}/${key.requestLimit} req`);
  }
  if (key.tokenLimit != null) {
    limits.push(`${formatCount(key.tokensUsed)}/${formatCount(key.tokenLimit)} tokens`);
  }
  if (key.rpmLimit != null) {
    limits.push(`${key.rpmLimit}/min`);
  }

  const scope = [];
  if (key.allowedModels?.length) scope.push(`${key.allowedModels.length} model${key.allowedModels.length === 1 ? "" : "s"}`);
  if (key.allowedCombos?.length) scope.push(`${key.allowedCombos.length} combo${key.allowedCombos.length === 1 ? "" : "s"}`);

  // Who owns the key: a portal user's account, or an operator key minted here.
  const owner = key.userId
    ? (key.ownerEmail || key.ownerName || "deleted user")
    : "operator key";

  return `
    <div class="card">
      <div class="card-top">
        <div>
          <div class="card-title">
            ${Modal.escape(key.label)}
            ${badge}
          </div>
          <div class="card-owner" title="${key.userId ? "Created by this portal account" : "Minted from the admin dashboard, not owned by a portal user"}">
            ${key.userId ? '<span class="owner-dot" aria-hidden="true"></span>' : ""}
            ${Modal.escape(owner)}
          </div>
          <div class="card-meta">
            <span><code>${Modal.escape(key.keyPreview || "br_…")}</code></span>
            <span>${key.requestCount} request${key.requestCount === 1 ? "" : "s"}</span>
            <span>${key.lastUsedAt ? `last used ${new Date(key.lastUsedAt).toLocaleString()}` : "never used"}</span>
            ${key.expiresAt ? `<span>${expired ? "expired" : "expires"} ${new Date(key.expiresAt).toLocaleString()}</span>` : ""}
            ${limits.map((l) => `<span>${l}</span>`).join("")}
            ${scope.length ? `<span>limited to ${scope.join(" + ")}</span>` : ""}
          </div>
        </div>
        <div class="card-actions">
          <button class="btn btn-secondary btn-sm" onclick="rotateKey('${key.id}')">Rotate &amp; copy</button>
          <button class="btn btn-ghost btn-sm" onclick="showEditKey('${key.id}')">Edit</button>
          <button class="btn btn-ghost btn-sm" onclick="toggleKey('${key.id}', ${!key.enabled})">${key.enabled ? "Disable" : "Enable"}</button>
          <button class="btn btn-danger btn-sm" onclick="removeKey('${key.id}')">Delete</button>
        </div>
      </div>
    </div>`;
}

/** Compact large counts (12000 → 12k) so a token cap fits on the meta line. */
function formatCount(n) {
  if (n == null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 ? 1 : 0)}k`;
  return String(n);
}

/**
 * Build the scope checklist groups (models grouped by connection, then combos)
 * shared by the create and edit key forms. Values are stored exactly as the
 * gateway matches them: models as `alias/model-id`, combos as their bare name.
 */
async function keyScopeGroups() {
  const modelGroups = await loadAvailableModels();
  const groups = modelGroups.map((g) => ({ label: g.label, items: g.items }));
  if (state.combos.length) {
    groups.push({
      label: "Combos",
      items: state.combos.map((c) => ({ value: `@${c.name}`, label: `@${c.name}` })),
    });
  }
  return groups;
}

/** Whole days from now until an ISO instant, floored at 0 — for prefilling. */
function daysUntil(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  return ms > 0 ? Math.ceil(ms / 86_400_000) : 0;
}

/**
 * Collect the optional policy fields common to creating and editing a key:
 * expiry (as days from now), model/combo scope, and request/token caps.
 * Returns the policy patch, or null if the dialog was cancelled.
 */
async function keyPolicyForm({ title, submitLabel, key }) {
  let scopeGroups = [];
  try {
    scopeGroups = await keyScopeGroups();
  } catch {
    // A scope picker is a nicety; if models can't load, offer the rest anyway.
    scopeGroups = [];
  }

  // Pre-select the scope this key already has, keeping any entry whose source
  // connection/combo has since disappeared so editing never silently drops it.
  const selectedScope = [
    ...(key?.allowedModels || []),
    ...(key?.allowedCombos || []).map((name) => `@${name}`),
  ];
  const known = new Set(scopeGroups.flatMap((g) => g.items.map((i) => i.value)));
  const missing = selectedScope.filter((v) => !known.has(v));
  if (missing.length) {
    scopeGroups.push({ label: "No longer available", items: missing.map((v) => ({ value: v, label: v })) });
  }

  const fields = [
    { name: "label", label: "Label", placeholder: "e.g. Cursor, my-script", value: key?.label || "" },
    {
      name: "expiresInDays",
      label: "Expires in (days)",
      type: "number",
      min: 1,
      value: key?.expiresAt ? daysUntil(key.expiresAt) : undefined,
      placeholder: "Leave blank to never expire",
      hint: "Optional. After this many days the key stops working.",
    },
    {
      name: "scope",
      label: "Limit to models / combos",
      type: "checklist",
      searchable: true,
      groups: scopeGroups,
      value: selectedScope,
      emptyText: "Add a connection or combo first to scope a key.",
      hint: "Optional. Leave everything unchecked to allow all models and combos.",
    },
    {
      name: "requestLimit",
      label: "Request limit",
      type: "number",
      min: 1,
      value: key?.requestLimit ?? undefined,
      placeholder: "Leave blank for unlimited",
      hint: "Optional. Total requests this key may ever make.",
    },
    {
      name: "tokenLimit",
      label: "Token limit",
      type: "number",
      min: 1,
      value: key?.tokenLimit ?? undefined,
      placeholder: "Leave blank for unlimited",
      hint: "Optional. Total prompt+completion tokens this key may ever use.",
    },
    {
      name: "rpmLimit",
      label: "Requests per minute",
      type: "number",
      min: 1,
      value: key?.rpmLimit ?? undefined,
      placeholder: "Leave blank for unlimited",
      hint: "Optional. Maximum requests this key may make in any 60-second window. Separate from the lifetime request limit above.",
    },
  ];

  const values = await Modal.form(title, fields, { submitLabel });
  if (!values) return null;

  const scope = values.scope || [];
  const allowedCombos = scope.filter((v) => v.startsWith("@")).map((v) => v.slice(1));
  const allowedModels = scope.filter((v) => !v.startsWith("@"));

  return {
    label: values.label,
    // null clears the field; the backend keeps a field it never receives, so we
    // always send these so an edit can also remove a previously-set policy.
    expiresAt:
      values.expiresInDays == null
        ? null
        : new Date(Date.now() + values.expiresInDays * 86_400_000).toISOString(),
    allowedModels,
    allowedCombos,
    requestLimit: values.requestLimit == null ? null : values.requestLimit,
    tokenLimit: values.tokenLimit == null ? null : values.tokenLimit,
    rpmLimit: values.rpmLimit == null ? null : values.rpmLimit,
  };
}

async function showAddApiKey() {
  const policy = await keyPolicyForm({
    title: "Create an API key",
    submitLabel: "Create key",
  });
  if (!policy) return;

  try {
    const result = await apiPost("/keys", policy);
    await refreshAll();
    await revealApiKey(result, "Your new API key");
  } catch (error) {
    Modal.alert("Could not create key", error.message);
  }
}

/** Reveal a newly-created or rotated client key and offer a one-click copy. */
async function revealApiKey(result, title) {
  // Copy from inside the reveal, so a clipboard failure does not stack a second
  // dialog on top of the only place the key is ever shown.
  await Modal.custom({
    title,
    body: `<p>Copy it now — it cannot be shown again.</p>
     <div class="code-block" id="newKeyValue">${Modal.escape(result.key)}</div>
     <p class="field-hint" style="margin-top:12px">Base URL: <code>${Modal.escape(state.meta?.baseUrl || "")}</code></p>`,
    buttons: [
      {
        label: "Copy key",
        variant: "secondary",
        async onClick(body, { setBusy }) {
          try {
            await navigator.clipboard.writeText(result.key);
            Toast.ok("Copied to clipboard.");
          } catch {
            const node = body.querySelector("#newKeyValue");
            const range = document.createRange();
            range.selectNodeContents(node);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            Toast.warn("Clipboard blocked — the key is selected, press Ctrl+C.");
          }
          setBusy(false);
          return Modal.KEEP_OPEN;
        },
      },
      { label: "Done", variant: "primary", value: true },
    ],
  });
}

async function rotateKey(id) {
  const key = state.keys.find((item) => item.id === id);
  if (!key) return;
  const ok = await Modal.confirm(
    "Rotate API key?",
    `The old key for ${key.label} will stop working immediately. You can copy the replacement once.`,
    { confirmLabel: "Rotate and copy", danger: true }
  );
  if (!ok) return;

  try {
    const result = await apiPost(`/keys/${id}/rotate`);
    await refreshAll();
    await revealApiKey(result, "Your replacement API key");
  } catch (error) {
    Modal.alert("Could not rotate key", error.message);
  }
}

async function showEditKey(id) {
  const key = state.keys.find((k) => k.id === id);
  if (!key) return;

  const policy = await keyPolicyForm({
    title: `Edit ${key.label}`,
    submitLabel: "Save changes",
    key,
  });
  if (!policy) return;

  try {
    await apiPatch(`/keys/${id}`, policy);
    Toast.ok("Saved.");
    await refreshAll();
  } catch (error) {
    Modal.alert("Could not save key", error.message);
  }
}

async function toggleKey(id, enabled) {
  try {
    await apiPatch(`/keys/${id}`, { enabled });
    await refreshAll();
  } catch (error) {
    Toast.err(error.message);
  }
}

async function removeKey(id) {
  const ok = await Modal.confirm(
    "Delete API key?",
    "Any app still using this key will immediately get 401 errors.",
    { confirmLabel: "Delete", danger: true }
  );
  if (!ok) return;

  try {
    await apiDelete(`/keys/${id}`);
    Toast.ok("Deleted.");
    await refreshAll();
  } catch (error) {
    Toast.err(error.message);
  }
}

async function showEndpointInfo() {
  const base = state.meta?.baseUrl || "";
  const example = state.combos[0] ? `@${state.combos[0].name}` : "@deepseek-v4.1-flash";
  const anthropicUrl = state.meta?.anthropicMessagesUrl || `${base}/messages`;

  await Modal.info(
    "Connect an app to lbrouter",
    `<p>lbrouter supports both OpenAI Chat Completions and Anthropic Messages clients.</p>
     <h4>OpenAI-Compatible</h4>
     <div class="endpoint-row"><label>Base URL</label><code>${Modal.escape(base)}</code></div>
     <div class="endpoint-row"><label>API key</label><code>a key from the API Keys tab</code></div>
     <div class="endpoint-row"><label>Model</label><code>${Modal.escape(example)}</code></div>
     <p style="margin-top:14px">curl example:</p>
     <div class="code-block">curl ${Modal.escape(base)}/chat/completions \\
  -H "Authorization: Bearer br_your_key" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${Modal.escape(example)}","messages":[{"role":"user","content":"hi"}]}'</div>
     <p class="field-hint" style="margin-top:12px">Model ids are <code>provider/model</code> for a single model, or <code>@combo</code> to use a routing strategy. <code>GET /v1/models</code> lists everything available.</p>
     <h4 style="margin:18px 0 10px">Anthropic-Compatible</h4>
     <div class="endpoint-row"><label>Base URL</label><code>${Modal.escape(base)}</code></div>
     <div class="endpoint-row"><label>Messages endpoint</label><code>${Modal.escape(anthropicUrl)}</code></div>
     <div class="endpoint-row"><label>API key</label><code>x-api-key: br_your_key</code></div>
     <div class="endpoint-row"><label>Model</label><code>${Modal.escape(example)}</code></div>
     <p class="field-hint" style="margin-top:12px">Use <code>POST /v1/messages</code> with an Anthropic Messages request and <code>anthropic-version: 2023-06-01</code>.</p>`,
    { wide: true }
  );
}

// ── Settings ───────────────────────────────────────────────────────────────

/**
 * Built from the schema `/meta` publishes rather than a hand-written form, so a
 * setting added on the server shows up here with its label, help text and range
 * without a second edit in this file.
 */
async function showSettings() {
  const schema = state.meta?.settingsSchema || [];
  const current = state.meta?.settings || {};

  if (schema.length === 0) {
    await Modal.alert("Settings", "The server did not report any settings.");
    return;
  }

  // Build the field list. A marker div starts each group; onMount turns those
  // markers into a tab bar so each config section is its own tab rather than one
  // long scroll.
  const fields = [];
  let lastGroup = null;
  for (const def of schema) {
    const group = def.group || "General";
    if (group !== lastGroup) {
      fields.push({ type: "info", html: `<div class="settings-tab-marker" data-group="${Modal.escape(group)}"></div>` });
      lastGroup = group;
    }
    fields.push({
      name: def.key,
      label: def.unit ? `${def.label} (${def.unit})` : def.label,
      type:
        def.type === "number" ? "number"
        : def.type === "string" ? (def.secret ? "password" : "text")
        : "select",
      placeholder: def.placeholder || "",
      // A select stores strings; a boolean is rendered as a two-option select, so
      // its stored true/false has to become "true"/"false" to preselect it.
      value:
        def.type === "boolean"
          ? String(current[def.key] ?? def.default)
          : current[def.key] ?? def.default,
      ...(def.type === "boolean"
        ? { options: [{ value: "true", label: "On" }, { value: "false", label: "Off" }] }
        : def.type === "select"
        ? { options: def.options ?? [] }
        : def.type === "string"
        ? {}
        : { min: def.min, max: def.max, step: 1 }),
      hint:
        Modal.escape(def.help) +
        (def.type === "number" && def.min !== undefined
          ? ` <span class="mono">${def.min}–${def.max}</span>`
          : ""),
    });
  }

  // A "send test email" control. No group marker: it is the last field, so the
  // tab builder folds it into the final group (Email (SMTP)) automatically.
  fields.push({
    type: "info",
    html: `<div class="settings-test">
      <label class="settings-test-label">Send a test email</label>
      <p class="field-hint">Confirm your SMTP settings deliver. Uses the saved values — save first if you just changed them.</p>
      <div class="settings-test-row">
        <input type="email" id="smtpTestTo" placeholder="you@example.com" autocomplete="email" />
        <button type="button" class="btn btn-secondary btn-sm" id="smtpTestBtn">Send test</button>
      </div>
      <span class="field-hint" id="smtpTestResult"></span>
    </div>`,
  });

  const values = await Modal.form("Settings", fields, {
    subtitle: "Applied immediately — no restart needed.",
    submitLabel: "Save",
    wide: true,
    onMount(body) {
      buildSettingsTabs(body);

      // Wire the "send test email" control. It calls the server with whatever is
      // currently saved (the test uses stored settings), so tell the user to Save
      // first if they just changed the SMTP fields.
      const btn = document.getElementById("smtpTestBtn");
      const result = document.getElementById("smtpTestResult");
      if (!btn) return;
      btn.addEventListener("click", async () => {
        const to = document.getElementById("smtpTestTo").value.trim();
        if (!to) { result.textContent = "Enter an address first."; return; }
        result.textContent = "Sending…";
        try {
          await apiPost("/email/test", { to });
          result.innerHTML = '<span style="color:var(--ok)">Sent — check the inbox.</span>';
        } catch (error) {
          result.innerHTML = `<span style="color:var(--err)">${Modal.escape(error.message)}</span>`;
        }
      });
    },
    validate(v) {
      for (const def of schema) {
        if (def.type !== "number") continue;
        const value = v[def.key];
        if (value === undefined || Number.isNaN(value)) return `${def.label} needs a number.`;
        if (value < def.min || value > def.max) {
          return `${def.label} must be between ${def.min} and ${def.max}.`;
        }
      }
      return null;
    },
  });

  if (!values) return;

  // Only send what changed: a patch is all-or-nothing server side, so a field the
  // user did not touch should not be able to fail the whole save.
  const patch = {};
  for (const def of schema) {
    const next = def.type === "boolean" ? values[def.key] === "true" : values[def.key];
    if (next !== (current[def.key] ?? def.default)) patch[def.key] = next;
  }

  if (Object.keys(patch).length === 0) {
    Toast.show("Nothing changed.");
    return;
  }

  try {
    await apiPatch("/settings", patch);
    // Re-fetch /meta rather than merging just the settings back: publicUrl feeds
    // baseUrl, chatCompletionsUrl and the rest of the example URLs, so a partial
    // merge would save the value but leave every code sample on the old domain.
    state.meta = await apiGet("/meta");
    renderKeys();
    Toast.ok("Settings saved.");
  } catch (error) {
    Toast.err(error.message);
  }
}

/**
 * Turn the settings form's group markers into a tab bar.
 *
 * Each `.settings-tab-marker` sits just before the fields of one group. We read
 * the group name off each marker, wrap every field up to the next marker into a
 * per-tab panel, and build a row of tab buttons above them — so a long form
 * (General / User portal / Email) becomes one tab per section. Runs entirely on
 * the rendered DOM, so the form's read/validate logic is untouched.
 */
function buildSettingsTabs(body) {
  const markers = [...body.querySelectorAll(".settings-tab-marker")];
  if (markers.length < 2) return; // one group — a tab bar would be noise

  // Group the field wrappers: everything between one marker and the next.
  const groups = [];
  markers.forEach((marker, i) => {
    const name = marker.dataset.group || "General";
    const panel = document.createElement("div");
    panel.className = "settings-tab-panel";
    // Collect siblings after the marker's own field wrapper until the next marker.
    const startWrap = marker.closest(".field") || marker.parentElement;
    let node = startWrap.nextElementSibling;
    const nextMarkerWrap = markers[i + 1]
      ? (markers[i + 1].closest(".field") || markers[i + 1].parentElement)
      : null;
    const nodes = [];
    while (node && node !== nextMarkerWrap) {
      nodes.push(node);
      node = node.nextElementSibling;
    }
    // A group may already have a panel from a duplicate marker (e.g. the SMTP
    // test block re-tags "Email (SMTP)"); merge into it instead of adding a tab.
    const existing = groups.find((g) => g.name === name);
    const target = existing ? existing.panel : panel;
    nodes.forEach((n) => target.appendChild(n));
    startWrap.remove();
    if (!existing) groups.push({ name, panel });
  });

  if (groups.length < 2) return;

  const bar = document.createElement("div");
  bar.className = "settings-tabs";
  groups.forEach((g, i) => {
    g.panel.hidden = i !== 0;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "settings-tab" + (i === 0 ? " active" : "");
    btn.textContent = g.name;
    btn.addEventListener("click", () => {
      groups.forEach((other) => { other.panel.hidden = other !== g; });
      bar.querySelectorAll(".settings-tab").forEach((b) => b.classList.toggle("active", b === btn));
    });
    bar.appendChild(btn);
  });

  body.prepend(bar);
  groups.forEach((g) => body.appendChild(g.panel));
}

// ── Proxies ────────────────────────────────────────────────────────────────

function renderProxies() {
  const host = document.getElementById("proxiesList");

  if (state.proxies.length === 0) {
    host.innerHTML = `
      <div class="empty">
        <h3>No proxies</h3>
        <p>Proxies are optional. Add one if a provider is blocked from your network, or to give an account a stable egress IP.</p>
        <button class="btn btn-primary" onclick="showAddProxy()">Add a proxy</button>
      </div>`;
    return;
  }

  host.innerHTML = state.proxies
    .map((proxy) => {
      const badge =
        proxy.testStatus === "ok"
          ? '<span class="badge badge-ok">Working</span>'
          : proxy.testStatus === "fail"
          ? '<span class="badge badge-err">Failing</span>'
          : '<span class="badge badge-off">Untested</span>';

      const users = state.connections.filter((c) => c.proxyIds.includes(proxy.id));

      return `
      <div class="card">
        <div class="card-top">
          <div>
            <div class="card-title">${Modal.escape(proxy.name)} ${badge}
              <span class="badge badge-info">${Modal.escape(proxy.type)}</span></div>
            <div class="card-meta">
              ${proxy.lastEgressIp ? `<span>egress ${Modal.escape(proxy.lastEgressIp)}</span>` : ""}
              ${proxy.lastTestedAt ? `<span>last checked ${new Date(proxy.lastTestedAt).toLocaleString()}</span>` : "<span>never checked</span>"}
              <span>${users.length} connection${users.length === 1 ? "" : "s"}</span>
              ${proxy.isActive ? "" : "<span>inactive</span>"}
            </div>
          </div>
          <div class="card-actions">
            <button class="btn btn-secondary btn-sm" onclick="testProxy('${proxy.id}', this)">Test</button>
            <button class="btn btn-danger btn-sm" onclick="removeProxy('${proxy.id}')">Delete</button>
          </div>
        </div>
        ${proxy.lastError ? `<div class="card-error">${Modal.escape(proxy.lastError)}</div>` : ""}
      </div>`;
    })
    .join("");
}

async function showAddProxy() {
  const values = await Modal.form(
    "Add a proxy",
    [
      {
        name: "url",
        label: "Proxy URL",
        placeholder: "http://user:pass@host:8080",
        hint: "Supported schemes: <code>http://</code>, <code>https://</code>, <code>socks5://</code>. Credentials go in the URL.",
      },
      { name: "name", label: "Name (optional)", placeholder: "e.g. Tokyo residential" },
      {
        name: "type",
        label: "Type",
        type: "select",
        value: "http",
        options: [
          { value: "http", label: "HTTP" },
          { value: "https", label: "HTTPS" },
          { value: "socks5", label: "SOCKS5" },
        ],
      },
      {
        name: "noProxy",
        label: "Bypass list (optional)",
        placeholder: "localhost,127.0.0.1,.internal",
        hint: "Comma-separated hosts that should skip this proxy.",
      },
    ],
    {
      submitLabel: "Add proxy",
      validate: (v) => {
        if (!v.url) return "Enter the proxy URL.";
        if (!/^(https?|socks5):\/\//.test(v.url)) return "URL must start with http://, https:// or socks5://";
        return null;
      },
    }
  );

  if (!values) return;

  try {
    const proxy = await apiPost("/proxies", values);
    Toast.ok("Proxy added.");
    await refreshAll();

    const test = await Modal.confirm("Test it now?", "lbrouter will check the proxy and report its egress IP.", {
      confirmLabel: "Test",
      cancelLabel: "Later",
    });
    if (test) await testProxy(proxy.id);
  } catch (error) {
    Modal.alert("Could not add proxy", error.message);
  }
}

async function testProxy(id, button) {
  const original = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = "Testing…";
  }

  try {
    const result = await apiPost(`/proxies/${id}/test`);
    const upstreams = Array.isArray(result.upstreams) ? result.upstreams : [];
    if (result.success) {
      const reached = upstreams.length
        ? ` Reached ${upstreams.length} upstream host${upstreams.length === 1 ? "" : "s"}.`
        : "";
      Toast.ok(`Working — egress ${result.egressIp} in ${result.latencyMs}ms.${reached}`);
    } else {
      // The failure may be the egress probe, or a specific host the proxy
      // cannot tunnel to; the list is what says which.
      const lines = [
        result.error || "Unknown error",
        ...upstreams.map((u) => `${u.ok ? "✓" : "✗"} ${u.host}${u.ok ? ` (${u.latencyMs}ms)` : ` — ${u.error}`}`),
      ];
      Modal.alert("Proxy test failed", lines.join("\n"));
    }
    await refreshAll();
  } catch (error) {
    Toast.err(error.message);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = original;
    }
  }
}

async function removeProxy(id) {
  const ok = await Modal.confirm("Delete proxy?", "Connections using it will fall back to a direct connection.", {
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;

  try {
    await apiDelete(`/proxies/${id}`);
    Toast.ok("Deleted.");
    await refreshAll();
  } catch (error) {
    // 409 means connections still reference it — surface the list.
    Modal.alert("Could not delete", error.message);
  }
}

// ── Usage ──────────────────────────────────────────────────────────────────

/**
 * Live refresh for the Usage tab.
 *
 * The tab is where someone watches traffic arrive — during a rollout, or while
 * chasing a model that keeps failing — and until now it was a snapshot taken
 * when the tab was opened, so a request that had just been made was invisible
 * until a manual reload.
 *
 * The timer is keyed to *visibility*, not to the checkbox alone: a page in a
 * background tab, or with the Usage tab closed, stops polling. That matters
 * because each tick is two admin requests, and a forgotten tab left open
 * overnight would spend the night asking for data nobody is reading. Coming
 * back refreshes immediately, so the pause is never visible.
 */
const USAGE_LIVE_MS = 5000;
let usageTimer = null;

function usageIsLive() {
  return document.getElementById("usageLive")?.checked === true;
}

function usageTabIsOpen() {
  return document.getElementById("tab-usage")?.classList.contains("active") === true;
}

/** Start or stop the ticker, and refresh at once when starting from a pause. */
function syncUsageTicker({ immediate = false } = {}) {
  const shouldRun = usageIsLive() && usageTabIsOpen() && !document.hidden;

  clearInterval(usageTimer);
  usageTimer = null;

  if (!shouldRun) return;
  if (immediate) loadUsage({ silent: true });
  usageTimer = setInterval(() => {
    // Re-checked every tick: the tab can be closed or hidden mid-run.
    if (!usageIsLive() || !usageTabIsOpen() || document.hidden) return syncUsageTicker();
    loadUsage({ silent: true });
  }, USAGE_LIVE_MS);
}

function setUsageLive(on) {
  if (on) Toast.show("Live updates on — this tab reloads every 5s.", "info", 2500);
  syncUsageTicker({ immediate: on });
}

/**
 * Coming back to the tab shows current data straight away, rather than the
 * figures that were true when it was last looked at.
 */
document.addEventListener("visibilitychange", () => {
  syncUsageTicker({ immediate: !document.hidden });
  syncLiveTrafficTicker({ immediate: !document.hidden });
});

// ── Live traffic animation ──────────────────────────────────────────────────

/**
 * The animated "Live traffic" card at the top of the Usage tab.
 *
 * It polls /api/usage/live on a short cadence (1s — fast enough to feel live,
 * cheap because the server answers from an in-memory ring), feeds each batch to
 * the canvas, and updates the in-flight counter. Like the usage ticker it only
 * runs while the tab is on screen and the page is visible, so a tab left open
 * overnight does not poll for nobody; and its render loop pauses with it so a
 * hidden tab is not burning frames.
 */
const LIVE_TRAFFIC_MS = 1000;
let liveTrafficTimer = null;
let liveTrafficCursor = -1;

function liveTrafficTabIsOpen() {
  return document.getElementById("tab-usage")?.classList.contains("active") === true;
}

function syncLiveTrafficTicker({ immediate = false } = {}) {
  const shouldRun = liveTrafficTabIsOpen() && !document.hidden && !!window.LiveTraffic;

  clearInterval(liveTrafficTimer);
  liveTrafficTimer = null;

  if (!shouldRun) {
    if (window.LiveTraffic) window.LiveTraffic.stop();
    return;
  }

  if (window.LiveTraffic && !window.LiveTraffic.mounted) {
    window.LiveTraffic.mount();
    // A first fetch backfills the ring, so the view is not empty on open.
    liveTrafficCursor = -1;
  }
  if (window.LiveTraffic) window.LiveTraffic.start();

  if (immediate) pollLiveTraffic();
  liveTrafficTimer = setInterval(pollLiveTraffic, LIVE_TRAFFIC_MS);
}

async function pollLiveTraffic() {
  if (!liveTrafficTabIsOpen() || document.hidden) return syncLiveTrafficTicker();
  try {
    const since = liveTrafficCursor >= 0 ? `?since=${liveTrafficCursor}` : "";
    const snapshot = await apiGet(`/usage/live${since}`);
    liveTrafficCursor = snapshot.cursor;
    if (window.LiveTraffic) {
      window.LiveTraffic.ingest(snapshot.events, snapshot);
      updateLiveTrafficBadge(snapshot.inFlight);
    }
  } catch (error) {
    // A background poll that fails stays quiet; the ticker keeps trying, and a
    // real auth failure is already handled centrally by api().
    if (error.message !== "Unauthorized") {
      // Stop on a hard error rather than hammering a broken endpoint.
      clearInterval(liveTrafficTimer);
      liveTrafficTimer = null;
      if (window.LiveTraffic) window.LiveTraffic.stop();
    }
  }
}

function updateLiveTrafficBadge(inFlight) {
  const countEl = document.getElementById("liveTrafficCount");
  if (countEl) countEl.textContent = String(inFlight ?? 0);
  const badge = document.getElementById("liveTrafficInline");
  if (badge) badge.classList.toggle("on", (inFlight ?? 0) > 0);
  const empty = document.getElementById("liveTrafficEmpty");
  if (empty) {
    // Hide the placeholder once anything has been drawn or is in flight.
    const anyActivity = (inFlight ?? 0) > 0 || (window.LiveTraffic && window.LiveTraffic.particleCount > 0);
    empty.classList.toggle("hidden", !!anyActivity);
  }
}

/** Clicking the in-flight badge toggles the animation on or off. */
document.addEventListener("click", (e) => {
  const badge = e.target.closest && e.target.closest("#liveTrafficInline");
  if (!badge) return;
  if (liveTrafficTimer) {
    clearInterval(liveTrafficTimer);
    liveTrafficTimer = null;
    if (window.LiveTraffic) window.LiveTraffic.stop();
    Toast.show("Live traffic paused.", "info", 2000);
  } else {
    syncLiveTrafficTicker({ immediate: true });
    Toast.show("Live traffic on.", "info", 2000);
  }
});

async function loadUsage({ silent = false } = {}) {
  const hours = document.getElementById("usageRange").value;

  try {
    const [summary, logs] = await Promise.all([
      apiGet(`/usage/summary?hours=${hours}`),
      apiGet("/usage?limit=200"),
    ]);

    const t = summary.totals;
    /**
     * The token cards break the total down the way the bill does: fresh input,
     * cache read, cache write, output. A single "tokens" figure hid the only
     * number that shows whether caching is working — the share of input that
     * came from the cache — so the hit rate is computed here and shown as its
     * own card.
     */
    const cacheRead = t.cacheReadTokens || 0;
    const cacheWrite = t.cacheWriteTokens || 0;
    const freshIn = t.promptTokens || 0;
    const outTokens = t.completionTokens || 0;
    const inputTotal = freshIn + cacheRead;
    const hitRate = inputTotal > 0 ? Math.round((cacheRead / inputTotal) * 100) : 0;
    /**
     * A write with no read is the failure mode worth naming: the prefix is
     * being re-paid every turn because the conversation moved to another
     * account, or a breakpoint sits on a tail that changes. The ratio is shown
     * beside the hit rate so an operator sees it without opening the log.
     */
    const writeReadRatio = cacheRead > 0 ? cacheWrite / cacheRead : (cacheWrite > 0 ? Infinity : 0);
    const writeReadHint = cacheWrite === 0
      ? "No cache writes in this window."
      : cacheRead === 0
        ? `${cacheWrite.toLocaleString()} written, never read — every turn is re-paying the prefix. Check routing affinity and whether the conversation stays on one account.`
        : `${(writeReadRatio * 100).toFixed(0)}% as much written as read. A healthy cached conversation writes far less than it reads.`;
    const savedMicros = t.cacheSavedMicros || 0;
    const uncachedMicros = t.cacheUncachedMicros || 0;
    const savedPct = uncachedMicros > 0 ? Math.round((savedMicros / uncachedMicros) * 100) : 0;
    document.getElementById("usageSummary").innerHTML = `
      <div class="usage-stat"><b>${t.requests}</b><span>requests</span></div>
      <div class="usage-stat"><b>${t.requests ? Math.round((t.successes / t.requests) * 100) : 0}%</b><span>success rate</span></div>
      <div class="usage-stat"><b>${t.avgLatencyMs}ms</b><span>avg latency</span></div>
      <div class="usage-stat" title="Input tokens billed at the full rate — everything the upstream did not serve from its cache."><b>${freshIn.toLocaleString()}</b><span>input tokens</span></div>
      <div class="usage-stat" title="Input tokens served from the upstream's prompt cache, billed far cheaper than a fresh read."><b>${cacheRead.toLocaleString()}</b><span>cache read</span></div>
      <div class="usage-stat" title="${writeReadHint}"><b>${cacheWrite.toLocaleString()}</b><span>cache write</span></div>
      <div class="usage-stat" title="Share of all input tokens that came from the cache. Rising across a conversation is healthy; flat at 0% means the prefix is being rewritten every turn."><b>${hitRate}%</b><span>cache hit rate</span></div>
      <div class="usage-stat" title="Money the prompt cache saved on paid combos over this window: what this traffic would have cost with no cache, minus what it did cost."><b>${savedMicros > 0 ? `$${(savedMicros / 1e6).toFixed(2)}` : "—"}</b><span>${savedPct > 0 ? `cache saved · ${savedPct}%` : "cache saved"}</span></div>
      <div class="usage-stat" title="Tokens the model generated"><b>${outTokens.toLocaleString()}</b><span>output tokens</span></div>
      <div class="usage-stat"><b>${t.failures}</b><span>failures</span></div>
    `;

    document.getElementById("usageBreakdown").innerHTML = [
      // The provider row is the one that can show the cache: it is the level at
      // which a cache actually exists (per upstream), and the summary already
      // carries the counts.
      breakdownCard("By provider", summary.byProvider, (r) => r.provider, true),
      breakdownCard("By model", summary.byModel, (r) => r.model),
      // Answers "which of my apps is spending this", which the log alone cannot.
      breakdownCard("By key", summary.byKey, (r) => r.keyLabel || "(no key)"),
      // The by-key card names a credential; on a dashboard that spans every
      // account, "My key" repeats, so this is the card that names the account.
      breakdownCard("By user", summary.byUser || [], (r) => r.userName || r.userEmail || "operator"),
      sharedIpCard(summary.sharedIps || []),
      dailyCard(summary.daily),
    ].join("");

    const host = document.getElementById("usageList");

    if (logs.length === 0) {
      host.innerHTML = `
        <div class="empty">
          <h3>No requests yet</h3>
          <p>Once an app calls lbrouter, every request shows up here with its provider, latency and tokens.</p>
        </div>`;
      return;
    }

    host.innerHTML = `
      <div class="table-wrap"><table class="log">
        <thead><tr>
          <th>Time</th><th>Model</th><th>Combo</th><th>Key</th><th>User</th><th title="Client IP the request came from — the same value in two accounts' rows means one machine. Only trust it when TRUST_PROXY is set correctly on the server.">IP</th><th>Status</th><th>Latency</th>
          <th title="Input tokens the upstream charged at the full rate (cache hits excluded)">In</th>
          <th title="Input tokens served from the upstream's prompt cache, and tokens written into it">Cache</th>
          <th title="Output tokens">Out</th>
          <th>Error</th>
        </tr></thead>
        <tbody>
          ${logs
            .map(
              (log) => `
            <tr>
              <td>${new Date(log.ts).toLocaleTimeString()}</td>
              <td class="mono">${Modal.escape(log.model)}</td>
              <td>${log.combo ? `@${Modal.escape(log.combo)}` : "—"}</td>
              <td>${log.keyLabel ? Modal.escape(log.keyLabel) : log.apiKeyId ? "(deleted key)" : "—"}</td>
              ${usageUserCell(log)}
              ${usageIpCell(log)}
              <td>${statusBadge(log.status)}</td>
              <td>${log.latencyMs}ms</td>
              <td class="num">${log.promptTokens ? log.promptTokens.toLocaleString() : "—"}</td>
              ${tokenCacheCell(log)}
              <td class="num">${log.completionTokens ? log.completionTokens.toLocaleString() : "—"}</td>
              <td title="${log.error ? Modal.escape(String(log.error)) : ""}">${log.error ? Modal.escape(String(log.error).slice(0, 120)) : "—"}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table></div>`;
  } catch (error) {
    /**
     * A background tick that fails stays quiet, and stops.
     *
     * A refresh nobody asked for must not interrupt with an error — and the
     * usual cause (server restarted, session expired) will not fix itself on
     * the next tick either, so retrying forever would only train the operator
     * to ignore these toasts. Switching the toggle back on is the retry.
     */
    if (error.message === "Unauthorized") return;
    if (silent) {
      const toggle = document.getElementById("usageLive");
      if (toggle) toggle.checked = false;
      syncUsageTicker();
      Toast.err(`Live updates stopped: ${error.message}`);
      return;
    }
    Toast.err(error.message);
  }
}

/**
 * The cache column of one usage row: `read ▸write`, with the split spelled out.
 *
 * This column used to be a ⚡ on the combined total, which said "some of this
 * was cached" and nothing about how much — the one number an operator needs to
 * tell a healthy cache from a conversation that is rewriting its prefix on
 * every turn. A read and a write are different events with different prices, so
 * they are shown apart:
 *
 *   - `12,340` alone: reads only (the normal, healthy case).
 *   - `12,340 ▸ 900`: reads plus 900 tokens newly written (first turn, or the
 *     prefix grew).
 *   - `▸ 900` alone: a write with no read — the signature of a cache miss.
 *
 * The tooltip names each count, so the row is readable without a legend.
 */
/**
 * The user column of one usage row: which portal account spent this request.
 *
 * The log records the API key, and a key belongs to a user — but on this tab an
 * operator needs the account, not the credential, and a key label like "My key"
 * is identical across every account. A name is shown when the account has one,
 * otherwise the email, with both in the tooltip so the short form is still
 * unambiguous. A key with no owner is an operator's own key, which is a real
 * distinction here rather than missing data, so it is labelled as such instead
 * of drawn as an em dash.
 */
/**
 * The IP column: the address, with a marker when it belongs to proxy/VPN
 * infrastructure rather than a user's own connection.
 *
 * Without the marker a Cloudflare address reads like a home IP, and one person
 * on WARP looks like a dozen different users across a session. The class is
 * applied from the same range list the server uses to decide whether the
 * address was trustworthy enough to unwrap, so the two cannot disagree.
 */
function usageIpCell(log) {
  if (!log.clientIp) return `<td class="mono ud-ip ud-faint" title="No client IP was derived for this request">—</td>`;
  const proxy = isProxyIp(log.clientIp);
  return `<td class="mono ud-ip${proxy ? " ud-ip-proxy" : ""}" title="${
    proxy
      ? "Cloudflare or another proxy/VPN exit — rotates and is shared, not a stable identity"
      : "Client IP from this request"
  }">${Modal.escape(log.clientIp)}</td>`;
}

/**
 * Whether an address is proxy/VPN infrastructure, mirroring the server's list.
 *
 * Kept inline (rather than fetched) because the check runs per rendered row and
 * the range list is a constant; it is only used for the label, never to decide
 * what is recorded, so a stale copy could only mis-colour a cell.
 */
function isProxyIp(ip) {
  const v4 = [
    ["173.245.48.0", 20], ["103.21.244.0", 22], ["103.22.200.0", 22], ["103.31.4.0", 22],
    ["141.101.64.0", 18], ["108.162.192.0", 18], ["190.93.240.0", 20], ["188.114.96.0", 20],
    ["197.234.240.0", 22], ["198.41.128.0", 17], ["162.158.0.0", 15], ["104.16.0.0", 13],
    ["104.24.0.0", 14], ["172.64.0.0", 13], ["131.0.72.0", 22],
  ];
  const toInt = (s) => s.split(".").reduce((n, o) => (n << 8) + (Number(o) & 255), 0) >>> 0;
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return ip.includes(":") && /^(?:2400:cb00|2606:4700|2803:f800|2405:b500|2405:8100|2a06:98c0|2c0f:f248)/i.test(ip);
  const n = toInt(ip);
  return v4.some(([net, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (toInt(net) & mask);
  });
}

function usageUserCell(log) {
  if (!log.userEmail && !log.userName) {
    return `<td class="muted" title="An operator key, not owned by a portal account">operator</td>`;
  }
  const short = log.userName || log.userEmail;
  const title = [log.userName, log.userEmail].filter(Boolean).join(" · ");
  return `<td title="${Modal.escape(title)}">${Modal.escape(short)}</td>`;
}

function tokenCacheCell(log) {
  const read = Number(log.cacheReadTokens) || 0;
  const written = Number(log.cacheWriteTokens) || 0;
  if (!read && !written) return `<td class="num cache-none" title="No prompt cache used on this request">—</td>`;

  const parts = [];
  if (read) parts.push(`${read.toLocaleString()}<span class="cache-tag">read</span>`);
  if (written) parts.push(`${written.toLocaleString()}<span class="cache-tag">write</span>`);

  // A read at or above the fresh input is what a healthy, warm prefix looks
  // like; mark it so a column of plain numbers can be scanned quickly.
  const hit = read > 0;
  const title = [
    read ? `${read.toLocaleString()} tokens served from the cache (billed at the cached rate)` : "",
    written ? `${written.toLocaleString()} tokens written into the cache (billed at the write rate)` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return `<td class="num cache-cell${hit ? " cache-hit" : " cache-miss"}" title="${Modal.escape(title)}">${parts.join(" ")}</td>`;
}

/**
 * One breakdown panel: rows sorted by volume, each with a proportional bar whose
 * red segment is the failures. The summary endpoint has always returned these
 * three groupings; nothing displayed them, so the tab showed 200 raw log lines
 * and no way to see where the traffic actually went.
 */
/**
 * The cache line under a breakdown row, or "" when the row has no token data.
 *
 * The hit rate alone does not say whether a miss is a problem: a provider that
 * never caches (most OpenAI-compatible gateways) and a provider whose cache is
 * being defeated look identical at 0%. What separates them is the write count —
 * something that only ever writes is paying the premium and never collecting
 * the discount, which is the signature of a conversation moving between keys or
 * a prefix that changes every turn.
 */
function cacheLine(row) {
  const read = Number(row.cacheReadTokens) || 0;
  const written = Number(row.cacheWriteTokens) || 0;
  const fresh = Number(row.promptTokens) || 0;
  if (!read && !written && !fresh) return "";

  const inputTotal = fresh + read;
  const rate = inputTotal > 0 ? Math.round((read / inputTotal) * 100) : 0;
  const tone = read > 0 ? "ok" : written > 0 ? "warn" : "muted";
  const detail =
    read || written
      ? `cache ${rate}% · ${read.toLocaleString()} read / ${written.toLocaleString()} write`
      : `cache ${rate}% · no cache reported`;
  const hint =
    read > 0
      ? "Share of input served from the prompt cache. Healthy once a conversation is a few turns old."
      : written > 0
        ? "Writes but never reads: the prefix is being rewritten instead of reused. Check that one conversation is not spread across accounts, and that the provider really caches."
        : "This provider reported no cache activity at all. Most OpenAI-compatible gateways do not cache; Anthropic, OpenAI and Gemini do.";

  return `<div class="breakdown-cache ${tone}" title="${Modal.escape(hint)}">${detail}</div>`;
}

function breakdownCard(title, rows, labelOf, showCache = false) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return `<div class="breakdown"><h4>${title}</h4><div class="breakdown-empty">No data yet</div></div>`;
  }

  const max = Math.max(...rows.map((r) => r.requests || 0), 1);
  const body = rows
    .slice(0, 8)
    .map((row) => {
      const requests = row.requests || 0;
      const failures = row.failures || 0;
      const width = (requests / max) * 100;
      // Split the same bar so a mostly-failing row is obvious at a glance.
      const failWidth = requests ? (failures / requests) * width : 0;
      const label = labelOf(row);
      return `
        <div class="breakdown-row">
          <div class="breakdown-head">
            <span class="breakdown-name" title="${Modal.escape(label)}">${Modal.escape(label)}</span>
            <span class="breakdown-num">${requests}${failures ? ` · ${failures} fail` : ""}</span>
          </div>
          <div class="breakdown-bar">
            <i style="width:${(width - failWidth).toFixed(1)}%"></i>
            <i class="fail" style="width:${failWidth.toFixed(1)}%"></i>
          </div>
          ${showCache ? cacheLine(row) : ""}
        </div>`;
    })
    .join("");

  return `<div class="breakdown"><h4>${title}</h4>${body}</div>`;
}

/**
 * Client IPs that more than one account used in the window, split by whether the
 * address is a real connection or proxy/VPN infrastructure.
 *
 * The distinction is the whole point. A shared residential address is a weak
 * signal — households and offices share one — but it is at least a stable
 * identity. A Cloudflare address is not: Cloudflare's edge (and WARP, and any
 * Worker a user runs) rotates the address every few minutes, so *one* person
 * shows up under several of them while *two different* people can land on the
 * same one. Mixing the two groups made the list unreadable.
 *
 * So: "Shared IPs" lists real addresses that served several accounts (the
 * suspicious case worth a look), and "Proxy / VPN IPs" separately lists the
 * infrastructure ones, with a note that they are not evidence of anything on
 * their own. Both empty is the normal, quiet case.
 */
function sharedIpCard(rows) {
  const all = Array.isArray(rows) ? rows : [];
  const direct = all.filter((r) => !r.proxy);
  const proxied = all.filter((r) => r.proxy);

  const list = (items, cls) =>
    items
      .slice(0, 8)
      .map(
        (r) => `
      <div class="breakdown-row breakdown-row-click" data-ip="${Modal.escape(r.ip)}">
        <div class="breakdown-head" onclick="showIpAccounts('${Modal.escape(r.ip)}')" role="button" tabindex="0" title="Show the accounts behind this IP">
          <span class="breakdown-name mono ${cls}">${Modal.escape(r.ip)} <span class="ip-expand" aria-hidden="true">▸</span></span>
          <span class="breakdown-num">${r.accounts} accounts · ${(r.requests || 0).toLocaleString()} req</span>
        </div>
      </div>`
      )
      .join("");

  const directBody = direct.length
    ? `<p class="breakdown-cache warn" style="margin:0 0 8px">These real addresses served more than one account. A household, a shared office or a VPN exit — or one person running several accounts.</p>${list(direct, "")}`
    : `<div class="breakdown-empty">No two accounts share a real address in this window</div>`;

  const proxyBody = proxied.length
    ? `<p class="breakdown-cache muted" style="margin:0 0 8px">Cloudflare / proxy addresses that served more than one account. Not evidence on its own — proxy IPs rotate and are shared by many people.</p>${list(proxied, "ud-ip-proxy")}`
    : "";

  return (
    `<div class="breakdown"><h4>Shared IPs</h4>${directBody}</div>` +
    (proxyBody ? `<div class="breakdown"><h4>Proxy / VPN IPs</h4>${proxyBody}</div>` : "")
  );
}

/**
 * Render one shared IP's accounts as HTML rows.
 *
 * Kept separate from the modal so the same markup can be re-rendered in place
 * after disabling an account, without reopening the dialog.
 */
function renderIpAccountsHtml(accounts) {
  if (!accounts || !accounts.length) {
    return `<div class="ip-accounts-empty">No accounts in this window.</div>`;
  }
  return accounts
    .map((a) => {
      const name = a.displayName || a.email || a.userId;
      const badges = [
        a.disabled ? '<span class="badge badge-warn">disabled</span>' : "",
        a.disposable ? '<span class="badge badge-err" title="Disposable/throwaway address">disposable</span>' : "",
      ].join(" ");
      return `
      <div class="ip-account-row">
        <div class="ip-account-id">
          <span class="ip-account-name">${Modal.escape(name)}</span> ${badges}
          <div class="ip-account-mail">${Modal.escape(a.email || "no email")}</div>
        </div>
        <div class="ip-account-meta">${a.requests.toLocaleString()} req · ${a.keyCount} key${a.keyCount === 1 ? "" : "s"}</div>
        ${
          a.disabled
            ? '<span class="ip-account-state">suspended</span>'
            : `<button class="btn btn-sm btn-secondary" data-ip-disable="${Modal.escape(a.userId)}">Disable</button>`
        }
      </div>`;
    })
    .join("");
}

/**
 * Show the accounts behind one shared IP in a modal.
 *
 * A modal, not an inline expansion: the Usage tab reloads on a 5s ticker (and
 * a silent refresh re-renders the whole summary), which would close an inline
 * list a few seconds after it opened. The dialog is detached from that DOM, so
 * it stays put while the operator reviews and acts.
 *
 * The window matches the Usage tab's own selector so the list lines up with the
 * counts in the panel. Disabling an account re-renders the list in place rather
 * than closing, so several can be dealt with in one visit.
 */
async function showIpAccounts(ip) {
  const hours = document.getElementById("usageRange")?.value || "168";
  const body = document.createElement("div");
  body.className = "ip-accounts-modal";
  body.innerHTML = `<div class="ip-accounts-empty">Loading…</div>`;

  // Load and paint into the live body; a failed fetch shows the error in place.
  const load = async () => {
    try {
      const { accounts } = await apiGet(`/usage/ip/${encodeURIComponent(ip)}?hours=${hours}`);
      body.innerHTML = renderIpAccountsHtml(accounts);
    } catch (error) {
      body.innerHTML = `<div class="ip-accounts-empty">Could not load: ${Modal.escape(error.message)}</div>`;
    }
  };

  // Event delegation: one handler for every per-row Disable, surviving re-renders.
  body.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-ip-disable]");
    if (!btn) return;
    const userId = btn.dataset.ipDisable;
    const ok = await Modal.confirm(
      "Disable this account?",
      "It will be signed out of the gateway, its keys stopped, and it cannot sign in. It is emailed a suspension notice and can appeal. Data is kept.",
      { danger: true, confirmLabel: "Disable" }
    );
    if (!ok) return;
    btn.disabled = true;
    try {
      const res = await apiPost("/users/bulk-disable", { ids: [userId] });
      Toast.ok(`Disabled${res.notified ? ` · ${res.notified} notified` : ""}.`);
      await load(); // refresh the list in place, keep the modal open
    } catch (error) {
      btn.disabled = false;
      Modal.alert("Could not disable account", error.message);
    }
  });

  Modal.custom({
    title: `Accounts on ${ip}`,
    subtitle: "Across the selected window. This address served more than one account.",
    body,
    wide: true,
    buttons: [{ label: "Close", variant: "ghost", value: true }],
  });
  load();
}

/** Requests per day over the selected window. */
function dailyCard(daily) {
  if (!Array.isArray(daily) || daily.length === 0) {
    return `<div class="breakdown"><h4>Per day</h4><div class="breakdown-empty">No data yet</div></div>`;
  }
  // Newest last reads naturally as a timeline, but the most recent days matter
  // most, so keep the tail rather than the head when there are many.
  return breakdownCard("Per day", daily.slice(-8), (r) => r.day);
}

function statusBadge(status) {
  if (status >= 200 && status < 300) return `<span class="badge badge-ok">${status}</span>`;
  if (status === 0) return '<span class="badge badge-err">network</span>';
  if (status === 429) return `<span class="badge badge-warn">${status}</span>`;
  return `<span class="badge badge-err">${status}</span>`;
}

async function clearUsage() {
  const ok = await Modal.confirm("Clear the usage log?", "Statistics will restart from zero. Connections and combos are untouched.", {
    confirmLabel: "Clear log",
    danger: true,
  });
  if (!ok) return;

  try {
    const result = await apiDelete("/usage");
    Toast.ok(`Removed ${result.deleted} entries.`);
    await loadUsage();
    await refreshAll();
  } catch (error) {
    Toast.err(error.message);
  }
}

// ── Utils ──────────────────────────────────────────────────────────────────

/** "An OpenAI…" vs "A GitHub…" — provider names are data, so pick at runtime. */
function article(name) {
  return /^[aeiou]/i.test(String(name).trim()) ? "An" : "A";
}
async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    Toast.ok(message || "Copied.");
  } catch {
    // Clipboard needs a secure context; show the value so it can be copied by hand.
    await Modal.info("Copy this", `<div class="code-block">${Modal.escape(text)}</div>`);
  }
}

// ── Catalog (publish combos to the user portal) ──────────────────────────────

let catalogState = [];

async function loadCatalog() {
  const host = document.getElementById("catalogList");
  try {
    catalogState = await apiGet("/catalog");
  } catch (error) {
    host.innerHTML = `<div class="empty-state">Could not load the catalog: ${Modal.escape(error.message)}</div>`;
    return;
  }
  renderCatalog();
}

function renderCatalog() {
  const host = document.getElementById("catalogList");
  if (!catalogState.length) {
    host.innerHTML = `<div class="empty-state"><h3>Nothing published yet</h3><p>Publish a combo to make it a model your portal users can attach to a key.</p></div>`;
    return;
  }
  host.innerHTML = catalogState
    .map((e) => {
      const missing = !e.comboExists;
      const cacheRead =
        e.priceCacheReadPerMTokensUsd === null || e.priceCacheReadPerMTokensUsd === undefined
          ? "default"
          : `$${e.priceCacheReadPerMTokensUsd.toFixed(2)}`;
      const price =
        e.access === "paid"
          ? `$${e.priceInputPerMTokensUsd.toFixed(2)} / M in · $${e.priceOutputPerMTokensUsd.toFixed(2)} / M out · cache read ${cacheRead} / M`
          : "Free to use";
      return `
      <div class="card">
        <div class="card-head">
          <div>
            <h3>${Modal.escape(e.title || e.comboName)}
              <span class="badge ${e.access === "paid" ? "badge-info" : "badge-ok"}">${e.access}</span>
              ${e.enabled ? "" : '<span class="badge">hidden</span>'}
              ${e.budgetExhausted ? '<span class="badge badge-err">budget spent</span>' : ""}
              ${missing ? '<span class="badge badge-warn">combo deleted</span>' : ""}
            </h3>
            <div class="mono muted">@${Modal.escape(e.comboName)}</div>
          </div>
          <div class="card-actions">
            <button class="btn btn-sm" onclick="editCatalog('${Modal.escape(e.comboName)}')">Edit</button>
            ${e.timeBudgetHours !== null && e.timeBudgetHours !== undefined ? `<button class="btn btn-sm btn-ghost" onclick="resetBudget('${Modal.escape(e.comboName)}')">Reset budget</button>` : ""}
            <button class="btn btn-sm btn-ghost" onclick="unpublishCombo('${Modal.escape(e.comboName)}')">Unpublish</button>
          </div>
        </div>
        ${e.description ? `<p class="muted">${Modal.escape(e.description)}</p>` : ""}
        <div class="muted" style="margin-top:.5rem">${price}</div>
        ${catalogLimitLine(e)}
        ${catalogBudgetLine(e)}
      </div>`;
    })
    .join("");
}

/**
 * The active-time budget meter on a catalogue card: a bar of serving time left
 * and a plain-language label. Empty for an unlimited combo so the card stays
 * exactly as it was before budgets existed.
 */
function catalogBudgetLine(e) {
  if (e.timeBudgetHours === null || e.timeBudgetHours === undefined) return "";
  const pct = e.budgetRemainingPct ?? 0;
  const tone = e.budgetExhausted ? "err" : pct <= 5 ? "err" : pct <= 25 ? "warn" : "ok";
  const usedH = (e.activeTimeSecs / 3600).toFixed(2);
  const leftH = Math.max(0, e.timeBudgetHours - e.activeTimeSecs / 3600).toFixed(2);
  const label = e.budgetExhausted
    ? `Budget spent — ${e.timeBudgetHours} h of active use used up; the combo is hidden until you reset it.`
    : `${leftH} h of ${e.timeBudgetHours} h active time left (${usedH} h used).`;
  return `
    <div class="catalog-budget ${tone}" style="margin-top:.6rem">
      <div class="catalog-budget-bar"><i style="width:${pct}%"></i></div>
      <div class="muted" style="font-size:12px;margin-top:.3rem">${label}</div>
    </div>`;
}

/**
 * The rate ceilings of one published combo, as a short caption.
 *
 * 0 is not worth a line of its own — it means "no combo-specific limit", which
 * is the default for every combo — so the caption is only drawn when at least
 * one ceiling is set. A ceiling left at 0 while the other is set is named so the
 * operator can see which is which at a glance.
 */
function catalogLimitLine(e) {
  const rpm = e.rpmLimit || 0;
  const tpm = e.tpmLimit || 0;
  if (!rpm && !tpm) return "";
  const parts = [];
  if (rpm) parts.push(`${rpm.toLocaleString()} req/min per key`);
  if (tpm) parts.push(`${tpm.toLocaleString()} tokens/min total`);
  return `<div class="muted" style="margin-top:.4rem;font-size:12px">Rate limits: ${parts.join(" · ")}</div>`;
}

async function resetBudget(comboName) {
  const ok = await Modal.confirm(
    "Reset the active-time budget?",
    `This zeroes how much serving time @${comboName} has used. It does not re-publish the combo — flip visibility back to Public on the edit form if it was auto-hidden.`,
    { confirmLabel: "Reset" }
  );
  if (!ok) return;
  try {
    await apiPost(`/catalog/${encodeURIComponent(comboName)}/reset-budget`, {});
    Toast.ok("Budget reset.");
    await loadCatalog();
  } catch (error) {
    Toast.err(error.message);
  }
}

async function showPublishCombo() {
  const combos = state.combos.length ? state.combos : await apiGet("/combos");
  state.combos = combos;
  const published = new Set(catalogState.map((e) => e.comboName));
  const options = combos
    .filter((c) => !published.has(c.name))
    .map((c) => ({ value: c.name, label: `@${c.name} (${c.strategy})` }));
  if (!options.length) {
    Modal.alert("Nothing to publish", "Every combo is already published, or you have no combos yet. Create one on the Combos tab first.");
    return;
  }
  const values = await Modal.form(
    "Publish a combo",
    catalogFields({ comboOptions: options }),
    { submitLabel: "Publish", subtitle: "Users will see this as a model they can attach to a key.", onMount: catalogOnMount }
  );
  if (!values) return;
  await saveCatalog(values.comboName, values);
}

async function editCatalog(comboName) {
  const entry = catalogState.find((e) => e.comboName === comboName);
  if (!entry) return;
  const values = await Modal.form(
    `Edit @${comboName}`,
    catalogFields({ entry }),
    { submitLabel: "Save", onMount: catalogOnMount }
  );
  if (!values) return;
  await saveCatalog(comboName, values);
}

/** The shared field spec for publish/edit. Prices are shown in USD per million tokens. */
function catalogFields({ comboOptions, entry }) {
  const fields = [];
  if (comboOptions) {
    fields.push({ type: "select", name: "comboName", label: "Combo", options: comboOptions });
  }
  fields.push(
    { name: "title", label: "Display title", value: entry?.title || "", placeholder: "e.g. Balanced (fast + smart)" },
    { type: "textarea", name: "description", label: "Description", rows: 2, value: entry?.description || "" },
    {
      type: "select", name: "access", label: "Access",
      value: entry?.access || "free",
      options: [{ value: "free", label: "Free" }, { value: "paid", label: "Paid (charge credit)" }],
    },
    {
      type: "select", name: "visibility", label: "Visibility",
      value: entry?.visibility || "public",
      options: [{ value: "public", label: "Public — listed to users" }, { value: "hidden", label: "Hidden — not listed" }],
    },
    { type: "number", name: "priceIn", label: "Input price (USD per 1M tokens)", value: entry ? entry.priceInputPerMTokensUsd : 0, min: 0, step: "0.01" },
    { type: "number", name: "priceOut", label: "Output price (USD per 1M tokens)", value: entry ? entry.priceOutputPerMTokensUsd : 0, min: 0, step: "0.01" },
    // Blank means the upstream convention (cache read = input/10, write =
    // input x1.25); a number overrides it, and 0 makes cached tokens free.
    {
      type: "number", name: "priceCacheRead",
      label: "Cache read price (USD per 1M tokens)",
      value: entry && entry.priceCacheReadPerMTokensUsd !== null ? entry.priceCacheReadPerMTokensUsd : "",
      min: 0, step: "0.01", placeholder: "default: 1/10 of input",
    },
    {
      type: "number", name: "priceCacheWrite",
      label: "Cache write price (USD per 1M tokens)",
      value: entry && entry.priceCacheWritePerMTokensUsd !== null ? entry.priceCacheWritePerMTokensUsd : "",
      min: 0, step: "0.01", placeholder: "default: 1.25 x input",
    },
    // Active-serving budget. Blank means unlimited (the default). The idle
    // window is how long one request keeps the combo "active" after it returns,
    // so overlapping bursts count once and long silences are free.
    {
      type: "number", name: "timeBudgetHours",
      label: "Active time budget (hours)",
      value: entry && entry.timeBudgetHours !== null && entry.timeBudgetHours !== undefined ? entry.timeBudgetHours : "",
      min: 0, step: "0.25", placeholder: "blank: unlimited",
    },
    {
      type: "number", name: "idleTimeoutMins",
      label: "Request idle window (minutes)",
      value: entry && entry.idleTimeoutMins !== undefined ? entry.idleTimeoutMins : 1,
      min: 0, step: "0.5", placeholder: "default: 1",
    },
    // Per-combo rate ceilings. 0 is the default and means "no combo-specific
    // limit": RPM then falls back to the platform's default requests/minute,
    // and TPM is unlimited. A positive number overrides for this combo alone.
    {
      type: "number", name: "rpmLimit",
      label: "Requests per minute (this combo)",
      value: entry && entry.rpmLimit ? entry.rpmLimit : 0,
      min: 0, step: "1", placeholder: "0: use the default RPM",
      hint: "Per API key. 0 means no combo-specific cap — the platform's default requests-per-minute (Settings → User portal) applies.",
    },
    {
      type: "number", name: "tpmLimit",
      label: "Tokens per minute (this combo)",
      value: entry && entry.tpmLimit ? entry.tpmLimit : 0,
      min: 0, step: "1", placeholder: "0: unlimited",
      hint: "Across all callers of this combo. 0 means unlimited. Counted from the request's estimated prompt size.",
    }
  );
  return fields;
}

/** Grey out the price fields unless access is "paid"; the idle window only matters when a budget is set. */
function catalogOnMount(body, { fields }) {
  const sync = () => {
    const access = body.querySelector('[data-field="access"] select')?.value;
    const paid = access === "paid";
    for (const key of ["priceIn", "priceOut", "priceCacheRead", "priceCacheWrite"]) {
      const wrap = fields[key];
      if (wrap) wrap.style.opacity = paid ? "1" : "0.45";
      const input = wrap?.querySelector("input");
      if (input) input.disabled = !paid;
    }
    // A blank budget means unlimited, and the idle window is meaningless then.
    const budgetVal = body.querySelector('[data-field="timeBudgetHours"] input')?.value;
    const hasBudget = budgetVal !== "" && Number(budgetVal) > 0;
    const idleWrap = fields.idleTimeoutMins;
    if (idleWrap) idleWrap.style.opacity = hasBudget ? "1" : "0.45";
    const idleInput = idleWrap?.querySelector("input");
    if (idleInput) idleInput.disabled = !hasBudget;
  };
  body.querySelector('[data-field="access"] select')?.addEventListener("change", sync);
  body.querySelector('[data-field="timeBudgetHours"] input')?.addEventListener("input", sync);
  sync();
}

async function saveCatalog(comboName, values) {
  try {
    await apiPut(`/catalog/${encodeURIComponent(comboName)}`, {
      title: values.title,
      description: values.description,
      access: values.access,
      visibility: values.visibility,
      enabled: values.visibility !== "hidden",
      priceInputPerMTokensUsd: Number(values.priceIn) || 0,
      priceOutputPerMTokensUsd: Number(values.priceOut) || 0,
      // An empty field is sent as null, which clears the override; the API reads
      // a missing field as "keep what is stored", so the two must be distinct.
      priceCacheReadPerMTokensUsd:
        values.priceCacheRead === "" || values.priceCacheRead === undefined
          ? null
          : Number(values.priceCacheRead) || 0,
      priceCacheWritePerMTokensUsd:
        values.priceCacheWrite === "" || values.priceCacheWrite === undefined
          ? null
          : Number(values.priceCacheWrite) || 0,
      // Blank budget clears it back to unlimited (sent as null); the idle window
      // rides along and the server clamps it.
      timeBudgetHours:
        values.timeBudgetHours === "" || values.timeBudgetHours === undefined
          ? null
          : Number(values.timeBudgetHours) || 0,
      idleTimeoutMins:
        values.idleTimeoutMins === "" || values.idleTimeoutMins === undefined
          ? undefined
          : Number(values.idleTimeoutMins) || 1,
      // A blank or 0 ceiling is "no combo-specific limit" — sent as 0 so the
      // server stores it as such rather than keeping a stale value.
      rpmLimit: Number(values.rpmLimit) || 0,
      tpmLimit: Number(values.tpmLimit) || 0,
    });
    Toast.ok(`@${comboName} published.`);
    await loadCatalog();
  } catch (error) {
    Modal.alert("Could not publish", error.message);
  }
}

async function unpublishCombo(comboName) {
  const ok = await Modal.confirm("Unpublish this combo?", `Users will no longer see @${comboName}. Keys already using it keep working until you remove it from them.`, { danger: true, confirmLabel: "Unpublish" });
  if (!ok) return;
  try {
    await apiDelete(`/catalog/${encodeURIComponent(comboName)}`);
    Toast.ok("Unpublished.");
    await loadCatalog();
  } catch (error) {
    Toast.err(error.message);
  }
}

// ── Users (portal accounts) ───────────────────────────────────────────────────

let usersState = [];

async function loadUsers() {
  const host = document.getElementById("usersList");
  try {
    usersState = await apiGet("/users");
  } catch (error) {
    host.innerHTML = `<div class="empty-state">Could not load users: ${Modal.escape(error.message)}</div>`;
    return;
  }
  renderUsers();
}

/** Does a user match the free-text search (name, email, or id)? */
function userMatchesSearch(u, term) {
  if (!term) return true;
  const hay = `${u.displayName || ""} ${u.email || ""} ${u.id}`.toLowerCase();
  return hay.includes(term);
}

/** Does a user match the active status/sort filter? */
function userMatchesFilter(u, filter) {
  switch (filter) {
    case "active": return !u.disabled;
    case "disabled": return Boolean(u.disabled);
    case "admin": return u.role === "admin";
    case "balance": return (u.balanceUsd || 0) > 0;
    case "noemail": return !u.email;
    case "disposable": return Boolean(u.disposable);
    default: return true;
  }
}

/** Apply the users search + filter + sort to the fetched list. */
function visibleUsers() {
  const term = state.usersSearch;
  const filter = state.usersFilter;
  const list = usersState.filter(
    (u) =>
      userMatchesSearch(u, term) &&
      userMatchesFilter(u, filter) &&
      // "Hide disabled" removes suspended accounts from every view but the
      // explicit Disabled filter, which is the one place you go to find them.
      !(state.usersHideDisabled && u.disabled && filter !== "disabled")
  );
  const dir = state.usersSort;
  return list.sort((a, b) => {
    switch (dir) {
      case "oldest": return new Date(a.createdAt) - new Date(b.createdAt);
      case "balance": return (b.balanceUsd || 0) - (a.balanceUsd || 0);
      case "name":
        return (a.displayName || a.email || "").localeCompare(b.displayName || b.email || "");
      default: return new Date(b.createdAt) - new Date(a.createdAt); // newest
    }
  });
}

/**
 * The typed search term, normalised (trimmed, lowercased) for the match. It is
 * never written back into the input while the operator is typing: the sync
 * compares the box's normalised value to this, so "Ada " and "ada" count as
 * equal and the caret is left where it is. `state.usersSearch` holds the
 * normalised value purely for filtering; the box keeps exactly what was typed.
 */
function setUsersSearch(v) { state.usersSearch = String(v || "").trim().toLowerCase(); renderUsers(); }
function setUsersFilter(v) { state.usersFilter = v; renderUsers(); }
function setUsersSort(v) { state.usersSort = v; renderUsers(); }
function setUsersHideDisabled(on) { state.usersHideDisabled = Boolean(on); renderUsers(); }
function clearUsersSearch() {
  state.usersSearch = "";
  const input = document.getElementById("usersSearch");
  if (input) input.value = "";
  renderUsers();
}

// ── Bulk selection & actions in the Users tab ─────────────────────────────────

function toggleUserSelected(id, on) {
  if (on) state.usersSelected.add(id);
  else state.usersSelected.delete(id);
  renderUsers();
}

/** Tick or untick every row currently shown (respects the active filter/search). */
function toggleSelectAllUsers(on) {
  const visible = visibleUsers();
  state.usersSelected.clear();
  if (on) for (const u of visible) state.usersSelected.add(u.id);
  renderUsers();
}

function clearUsersSelection() {
  state.usersSelected.clear();
  renderUsers();
}

/**
 * Disable a set of accounts in one request, with the same notice the per-row
 * Manage → Disabled toggle sends. Confirms first because it affects people, and
 * reports how many were disabled and how many notices went out.
 */
async function bulkDisableUsers(ids) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return Modal.alert("Nothing selected", "Tick some accounts first.");
  const ok = await Modal.confirm(
    `Disable ${list.length} account${list.length === 1 ? "" : "s"}?`,
    "Each will be signed out of the gateway, its keys stopped, and it cannot sign in. " +
      "They are emailed a suspension notice and can appeal. Data is kept.",
    { danger: true, confirmLabel: `Disable ${list.length}` }
  );
  if (!ok) return;
  try {
    const res = await apiPost("/users/bulk-disable", { ids: list });
    Toast.ok(`Disabled ${res.disabled}${res.notified ? ` · ${res.notified} notified` : ""}${res.skipped?.length ? ` · ${res.skipped.length} skipped` : ""}.`);
    clearUsersSelection();
    await loadUsers();
  } catch (error) {
    Modal.alert("Could not disable accounts", error.message);
  }
}

/**
 * Disable every account the current filter/search shows — the one-click way to
 * clear a spam wave (e.g. filter to "Disposable email", then this). Re-reads the
 * visible set at call time so it reflects what the operator is looking at.
 */
async function bulkDisableMatching() {
  const ids = visibleUsers().map((u) => u.id);
  if (!ids.length) return Modal.alert("Nothing to disable", "No accounts match the current filter.");
  await bulkDisableUsers(ids);
}

/**
 * A user's balance broken into where the money came from. The headline is the
 * current total; beneath it, each source's share of what is *left* (signup bonus,
 * referral payouts, add-funds), with the lifetime ever-credited amount on hover.
 * Only sources that still hold something are shown; an empty wallet is just "$0.00".
 */
function balanceCell(u) {
  const c = u.credit || {};
  const total = u.balanceUsd || 0;
  const parts = [
    { key: "signup", label: "Signup", rem: c.signupRemainingUsd || 0, ever: c.signupEverUsd || 0 },
    { key: "referral", label: "Referral", rem: c.referralRemainingUsd || 0, ever: c.referralEverUsd || 0 },
    { key: "funds", label: "Add funds", rem: c.addFundsRemainingUsd || 0, ever: c.addFundsEverUsd || 0 },
  ].filter((p) => p.rem > 0.004);
  const sub = parts.length
    ? parts
        .map(
          (p) =>
            `<span class="bal-part bal-${p.key}" title="${p.label}: $${p.rem.toFixed(2)} left of $${p.ever.toFixed(2)} credited">${p.label} $${p.rem.toFixed(2)}</span>`
        )
        .join("")
    : "";
  return `<td class="num users-cell-balance"><div class="users-balance-total">$${total.toFixed(2)}</div>${
    sub ? `<div class="users-balance-parts">${sub}</div>` : ""
  }</td>`;
}

/**
 * Keep the Users toolbar (search box, filters, sort) in sync with state.
 *
 * These controls live in the static page markup, not in `#usersList`, because
 * they used to be rebound on every render: typing one character repainted the
 * whole tab, which replaced the focused input, so the next keystroke went
 * nowhere and the cursor vanished. Static markup means the search box keeps
 * focus and the caret stays where it was; only the table below is redrawn.
 * Programmatic changes (a filter cleared, a tab reopened) still update the
 * controls' displayed values here.
 */
function syncUsersToolbar() {
  const search = document.getElementById("usersSearch");
  if (search && search.value.trim().toLowerCase() !== state.usersSearch) search.value = state.usersSearch;

  const filter = document.getElementById("usersFilter");
  if (filter) {
    filter.value = state.usersFilter;
    // The "All users" option doubles as a live count of every account. When
    // "Hide disabled" is on, that many suspended accounts are hidden, so the
    // count matches what's actually shown.
    const disabledCount = usersState.filter((u) => u.disabled).length;
    const shownTotal = state.usersHideDisabled ? usersState.length - disabledCount : usersState.length;
    const all = filter.querySelector('option[value="all"]');
    if (all) all.textContent = `All users (${shownTotal})`;
    const disabled = disabledCount;
    const disposable = usersState.filter((u) => u.disposable).length;
    const admins = usersState.filter((u) => u.role === "admin").length;
    const withCount = (val, label, n) => {
      const opt = filter.querySelector(`option[value="${val}"]`);
      if (opt) opt.textContent = n ? `${label} (${n})` : label;
    };
    withCount("disabled", "Disabled", disabled);
    withCount("disposable", "Disposable email", disposable);
    withCount("admin", "Admins", admins);
  }

  const sort = document.getElementById("usersSort");
  if (sort && sort.value !== state.usersSort) sort.value = state.usersSort;

  const hideDisabled = document.getElementById("usersHideDisabled");
  if (hideDisabled && hideDisabled.checked !== state.usersHideDisabled) hideDisabled.checked = state.usersHideDisabled;

  const emailAll = document.getElementById("usersEmailAll");
  // Must match composeEmail's recipient set, or the button invites a dialog that
  // says there is nobody to write to.
  if (emailAll) emailAll.disabled = !usersState.some((u) => u.email && !u.disabled);
}

function renderUsers() {
  syncUsersToolbar();
  const host = document.getElementById("usersList");
  if (!usersState.length) {
    host.innerHTML = `<div class="empty-state"><h3>No portal accounts yet</h3><p>Users appear here once they register at <span class="mono">/app</span>.</p></div>`;
    return;
  }

  const visible = visibleUsers();
  const selectedCount = state.usersSelected.size;

  // Bulk actions act on the ticked rows; "all matching" acts on the current
  // filter/search result, so an operator can punch out a whole spam wave (e.g.
  // filter to "Disposable" then disable all matching) without ticking each row.
  const bulkBar = `
    <div class="users-bulkbar">
      <label class="users-selectall">
        <input type="checkbox" id="usersSelectAll" ${visible.length && selectedCount === visible.length ? "checked" : ""} onchange="toggleSelectAllUsers(this.checked)">
        <span>Select all shown</span>
      </label>
      <span class="users-bulkbar-count">${selectedCount ? `${selectedCount} selected` : "None selected"}</span>
      <div class="users-bulkbar-actions">
        <button class="btn btn-sm btn-secondary" onclick="bulkDisableUsers([...state.usersSelected])" ${selectedCount ? "" : "disabled"}>Disable selected</button>
        <button class="btn btn-sm btn-secondary" onclick="bulkDisableMatching()">Disable all matching (${visible.length})</button>
        <button class="btn btn-sm" onclick="clearUsersSelection()" ${selectedCount ? "" : "disabled"}>Clear</button>
      </div>
    </div>`;

  if (!visible.length) {
    const why = state.usersSearch || state.usersFilter !== "all";
    host.innerHTML = bulkBar + `<div class="empty">
      <h3>No users match</h3>
      <p>${why ? "Try another search or filter." : "No portal accounts yet."}</p>
      ${why ? `<button class="btn btn-secondary btn-sm" onclick="clearUsersSearch()">Clear search</button>` : ""}
    </div>`;
    return;
  }

  const rows = visible.map((u) => {
    const name = u.displayName || u.email || "User";
    const initial = (name.trim()[0] || "?").toUpperCase();
    const badges = [
      u.role === "admin" ? '<span class="badge badge-info">admin</span>' : "",
      u.disabled ? '<span class="badge badge-warn">disabled</span>' : "",
      u.disposable ? '<span class="badge badge-err" title="Address is on the disposable/throwaway list">disposable</span>' : "",
    ].join("");
    const checked = state.usersSelected.has(u.id) ? "checked" : "";
    // Opening the detail modal hangs off the name cell only: the row itself
    // carries checkboxes and action buttons, and a click anywhere would fight
    // them. Editing and top-up stay in their own buttons.
    return `
      <tr${state.usersSelected.has(u.id) ? ' class="is-selected"' : ""} data-user-id="${Modal.escape(u.id)}">
        <td class="users-cell-check">
          <input type="checkbox" class="users-row-check" data-id="${Modal.escape(u.id)}" ${checked} onchange="toggleUserSelected(this.dataset.id, this.checked)">
        </td>
        <td class="users-cell-name">
          <button class="users-name users-name-btn" onclick="showUserDetail('${Modal.escape(u.id)}')" title="View this account's details"
            aria-label="View ${Modal.escape(name)}">
            <span class="users-avatar" aria-hidden="true">${Modal.escape(initial)}</span>
            <span class="users-name-text">
              <span class="users-name-main">${Modal.escape(name)} ${badges}</span>
              <span class="users-name-mail">${Modal.escape(u.email || "no email (social login)")}</span>
            </span>
          </button>
        </td>
        ${balanceCell(u)}
        <td class="mono users-joined">${new Date(u.createdAt).toLocaleDateString()}</td>
        <td class="users-cell-actions">
          ${u.email && !u.disabled ? `<button class="btn btn-sm btn-ghost" onclick="composeEmail('${Modal.escape(u.id)}')">Email</button>` : ""}
          <button class="btn btn-sm btn-primary" onclick="topUpUser('${Modal.escape(u.id)}')">Add credit</button>
          <button class="btn btn-sm" onclick="editUser('${Modal.escape(u.id)}')">Manage</button>
        </td>
      </tr>`;
  }).join("");

  host.innerHTML = `
    ${bulkBar}
    <div class="table-wrap">
      <table class="log users-table">
        <thead><tr>
          <th class="users-th-check"></th><th>User</th><th class="num">Balance</th><th>Joined</th><th class="users-th-actions">Actions</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="users-count">${visible.length} of ${usersState.length} user${usersState.length === 1 ? "" : "s"}</p>`;
}

/**
 * Compose an email to one user (preselected) or a chosen set / everyone.
 *
 * The recipient picker is a checklist of accounts that have an email, plus an
 * "Everyone" shortcut. Addresses never leave the server — the form sends user
 * ids (or "all"), and the server resolves them.
 */
async function composeEmail(preselectId) {
  /**
   * Only active accounts with an address are recipients.
   *
   * The server has always skipped disabled accounts when it resolves the
   * broadcast, but the picker was built from every account with an email: it
   * listed disabled people, counted them in "(N)", and — worst — offered an
   * "Email" button on a disabled user's own row that then produced "None of the
   * selected users has an email address." Filter here so the dialog and the
   * delivery agree.
   */
  const withEmail = usersState.filter((u) => u.email && !u.disabled);
  if (!withEmail.length) {
    return Modal.alert(
      "No recipients",
      usersState.some((u) => u.email)
        ? "No active user has an email address — every account with one is disabled."
        : "No user has an email address yet."
    );
  }

  // A preselected account that is disabled (the Email button on its row) has no
  // recipient to tick; start the form with nobody selected rather than fail.
  const preselect = preselectId && withEmail.some((u) => u.id === preselectId) ? [preselectId] : [];

  const options = withEmail.map((u) => ({
    value: u.id,
    label: `${u.displayName ? u.displayName + " — " : ""}${u.email}`,
  }));

  /**
   * The portal's own address, for template buttons. `/meta` reports the API
   * base (`https://host/v1`); the portal is one level up. Falling back to the
   * page origin keeps the templates working when the API and dashboard are
   * served from different hosts.
   */
  const portalUrl = (() => {
    const base = state.meta?.baseUrl || "";
    if (base) return base.replace(/\/v1\/?$/, "");
    return window.location.origin;
  })();

  /** Set by the `body` field's mount; read again by the send below. */
  let editor = null;

  const values = await Modal.form(
    "Email users",
    [
      {
        type: "select", name: "audience", label: "Send to",
        value: preselectId ? "selected" : "all",
        options: [
          // The count is the deliverable set: active accounts only. Disabled
          // people never receive a broadcast, so counting them here would
          // promise a reach the send does not deliver.
          { value: "all", label: `Everyone active with an email (${withEmail.length})` },
          { value: "selected", label: "Selected users…" },
        ],
        onChange: (v, sel) => {
          // The modal body is a plain container, not a <form>, so walk up to the
          // modal and find the recipients field by its data-field marker.
          const root = sel.closest(".modal-body") || sel.closest(".modal") || document;
          const wrap = root.querySelector('[data-field="userIds"]');
          if (wrap) wrap.style.display = v === "selected" ? "" : "none";
        },
      },
      {
        type: "checklist", name: "userIds", label: "Recipients", searchable: true,
        options, value: preselect,
        hidden: !preselectId, emptyText: "No users with an email.",
      },
      { name: "subject", label: "Subject", placeholder: "e.g. Scheduled maintenance" },
      {
        type: "custom", name: "body", label: "Message",
        mount(wrap) {
          const host = document.createElement("div");
          wrap.appendChild(host);
          editor = EmailEditor.mount(host, {
            brand: state.meta?.settings?.brandName || "lbrouter",
            portal: portalUrl,
            baseUrl: state.meta?.baseUrl || "",
            placeholder: "Write your message, or start from a template above.",
            // A template that ships its own subject fills the subject field,
            // unless the admin has already typed one.
            onTemplate(tpl, subject) {
              if (!subject) return;
              const subjectInput = wrap
                .closest(".modal-body")
                ?.querySelector('[data-field="subject"] input');
              if (subjectInput && !subjectInput.value.trim()) subjectInput.value = subject;
            },
          });
          return { read: () => editor.getHtml(), focus: () => editor.focus() };
        },
        hint:
          `<span class="ec-hint">Formatting buttons, raw HTML and a preview sit right above the message. ` +
          `Templates fill in <code>{{brand}}</code>, <code>{{portal}}</code> and <code>{{baseUrl}}</code>.</span>`,
      },
    ],
    {
      wide: "xl",
      submitLabel: "Send",
      // The recipients checklist only matters when "Selected" is chosen; hide it
      // for "Everyone" on first render.
      onMount: (body) => {
        const wrap = body.querySelector('[data-field="userIds"]');
        const sel = body.querySelector('[data-field="audience"] select');
        if (wrap && sel) wrap.style.display = sel.value === "selected" ? "" : "none";
      },
      validate: (v) => {
        if (!v.subject?.trim()) return "Enter a subject.";
        if (!v.body?.trim()) return "Write a message.";
        if (v.audience === "selected" && (!v.userIds || v.userIds.length === 0)) return "Pick at least one recipient.";
        return null;
      },
    }
  );
  if (!values) return;

  // Markup in the body means the admin styled it; a body of nothing but text
  // keeps the server's plain-text path (escaped, newlines preserved). This is
  // what lets the same composer send either kind without a mode switch.
  const isHtml = /<[a-z][\s\S]*>/i.test(values.body);
  const payload = {
    subject: values.subject,
    body: values.body,
    format: isHtml ? "html" : "text",
    ...(values.audience === "all" ? { recipients: "all" } : { userIds: values.userIds }),
  };

  const recipientCount = values.audience === "all" ? withEmail.length : values.userIds.length;

  try {
    // The route queues the broadcast and answers at once with a batch id. A send
    // bigger than the relay's daily allowance (Brevo free: 300) continues
    // automatically tomorrow, so "done" can mean "done for today".
    const started = await apiPost("/email/broadcast", payload);
    const result = await pollBroadcast(started.batchId, recipientCount);
    reportBroadcast(result);
  } catch (error) {
    Modal.alert("Could not send", error.message);
  }
}

/**
 * Tell the admin what became of the broadcast, in terms of what is actually
 * true: sent now, sent and still queued, or waiting for tomorrow's allowance.
 */
function reportBroadcast(progress) {
  const total = progress.total ?? 0;
  const sent = progress.sent ?? 0;
  const failed = progress.failed ?? 0;
  const pending = progress.pending ?? 0;

  if (sent === 0 && failed === 0 && pending === 0) {
    Modal.alert("Could not send", "Nothing was sent. Check the mail settings and try again.");
    return;
  }

  const parts = [`Sent ${sent} of ${total}`];
  if (failed) parts.push(`${failed} failed`);
  if (pending) {
    parts.push(
      progress.nextAttemptAt
        ? `${pending} queued for after ${new Date(progress.nextAttemptAt).toLocaleString()}`
        : `${pending} queued`
    );
  }

  if (pending && sent > 0) Toast.warn(`${parts.join(" · ")}.`);
  else if (pending) Toast.show(`${parts.join(" · ")}. They send automatically once the allowance resets.`, "info", 8000);
  else if (failed) Toast.warn(`${parts.join(" · ")}.`);
  else Toast.ok(`${parts.join(" · ")}.`);
}

/**
 * Follow a queued broadcast until nothing more can be sent right now.
 *
 * Resolves when the batch has no pending rows, or when the only rows left are
 * waiting on a future allowance — in which case it returns with `pending > 0`
 * and `nextAttemptAt` set, and `reportBroadcast` says so. Polls quickly at first
 * and backs off, so a 300-address batch is not hundreds of requests.
 */
async function pollBroadcast(batchId, recipientCount) {
  const toast = Toast.show(`Sending to ${recipientCount} recipient(s)…`, "info", 10 * 60 * 1000);
  const deadline = Date.now() + 10 * 60 * 1000;
  let delay = 700;
  let last = null;
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, delay));
      try {
        last = await apiGet(`/email/broadcasts/${batchId}`);
      } catch (error) {
        if (Date.now() > deadline) throw error;
        delay = Math.min(delay * 1.5, 5000);
        continue;
      }

      // No pending rows left — the batch is finished for good.
      if (!last.pending) return last;

      // Pending, but nothing is due until a future allowance reset: stop
      // polling rather than wait out hours.
      if (!last.draining && last.nextAttemptAt && Date.parse(last.nextAttemptAt) > Date.now()) {
        return last;
      }

      if (Date.now() > deadline) return last;
      delay = Math.min(delay * 1.4, 5000);
    }
  } finally {
    toast.remove();
  }
}


async function topUpUser(userId) {
  const user = usersState.find((u) => u.id === userId);
  const values = await Modal.form(
    `Add credit — ${user?.email || user?.displayName || "user"}`,
    [
      { type: "info", html: `<p class="muted">Current balance: <b>$${(user?.balanceUsd || 0).toFixed(2)}</b>. Enter a positive amount to top up, or a negative amount to deduct.</p>` },
      { type: "number", name: "amountUsd", label: "Amount (USD)", value: 10, step: "0.01" },
      { name: "note", label: "Note (optional)", placeholder: "e.g. monthly grant" },
      { type: "select", name: "bonusMode", label: "Deposit bonus", value: "yes", options: [
        { value: "yes", label: "Apply the configured bonus (top-ups only)" },
        { value: "no", label: "Skip the bonus — plain credit" },
      ], hint: "A positive top-up earns the deposit bonus set in Settings → Payments. Negative amounts are deductions and never bonus." },
    ],
    { submitLabel: "Apply", validate: (v) => (Number(v.amountUsd) ? null : "Enter a non-zero amount.") }
  );
  if (!values) return;
  try {
    const res = await apiPost(`/users/${userId}/credit`, {
      amountUsd: Number(values.amountUsd),
      note: values.note,
      noBonus: values.bonusMode === "no",
    });
    Toast.ok(`New balance: $${res.balanceUsd.toFixed(2)}`);
    await loadUsers();
  } catch (error) {
    Modal.alert("Could not adjust credit", error.message);
  }
}

/**
 * Open an account's detail modal: who it is, what it holds, and where that came
 * from. Read-only — every mutation the operator can make here is a footer
 * button that opens the existing Add credit / Manage forms, so this view and
 * those forms do not carry two copies of the same edit.
 *
 * It fetches `GET /users/:id` fresh rather than reusing `usersState`, because
 * the list only carries the summary (balance by source, role, status); the
 * modal needs the lifetime token totals, the per-key breakdown, and the gift
 * details, which would be wasteful to load for every row.
 */
async function showUserDetail(userId) {
  let detail;
  try {
    detail = await apiGet(`/users/${encodeURIComponent(userId)}`);
  } catch (error) {
    return Modal.alert("Could not load user", error.message);
  }

  const name = detail.displayName || detail.email || "User";
  const initial = (name.trim()[0] || "?").toUpperCase();

  const handle = Modal.custom({
    title: name,
    subtitle: detail.email || "no email (social login)",
    wide: true,
    buttons: [
      { label: "Close", variant: "ghost", value: null },
      ...(detail.email ? [{ label: "Email", variant: "secondary", value: "email" }] : []),
      { label: "Add credit", variant: "secondary", value: "credit" },
      { label: "Manage", variant: "primary", value: "manage" },
    ],
    onMount: (body) => {
      body.innerHTML = `
        <div class="ud-hero">
          <span class="users-avatar users-avatar-lg" aria-hidden="true">${Modal.escape(initial)}</span>
          <div class="ud-hero-text">
            <div class="ud-hero-name">${Modal.escape(name)}</div>
            <div class="ud-hero-mail">${Modal.escape(detail.email || "no email (social login)")}</div>
            <div class="ud-hero-badges">
              ${detail.role === "admin" ? '<span class="badge badge-info">admin</span>' : '<span class="badge">user</span>'}
              ${detail.disabled ? '<span class="badge badge-warn">disabled</span>' : '<span class="badge badge-ok">active</span>'}
              ${detail.disposable ? '<span class="badge badge-err" title="Address is on the disposable/throwaway list">disposable</span>' : ""}
            </div>
            <div class="ud-hero-meta">Joined ${new Date(detail.createdAt).toLocaleDateString()} · ID <span class="mono">${Modal.escape(detail.id)}</span>${detail.referred ? " · referred" : ""}</div>
          </div>
        </div>

        <section class="ud-section">
          <h4>Credit <span class="ud-total">$${(detail.balanceUsd || 0).toFixed(2)}</span></h4>
          <p class="ud-note">Where the current balance came from — each source's share of what is left, of everything it has ever credited.</p>
          ${creditSourceTable(detail.credit || {})}
        </section>

        <section class="ud-section">
          <h4>Free tokens</h4>
          ${freeTokenBlock(detail.freeTokens || {})}
        </section>

        <section class="ud-section">
          <h4>API keys <span class="ud-total">${detail.keys?.length || 0}</span></h4>
          ${keysTable(detail.keys || [])}
        </section>

        <section class="ud-section">
          <h4>Lifetime usage</h4>
          ${lifetimeBlock(detail.lifetime || {})}
        </section>

        <section class="ud-section">
          <h4>Credit ledger <span class="ud-total">last ${detail.transactions?.length || 0}</span></h4>
          ${ledgerTable(detail.transactions || [])}
        </section>`;
    },
  });

  const action = await handle;
  if (action === "credit") await topUpUser(userId);
  else if (action === "manage") await editUser(userId);
  else if (action === "email") await composeEmail(userId);
}

/** The Credit section's three-row source table (signup / referral / funded). */
function creditSourceTable(c) {
  const rows = [
    { label: "Signup grant", cls: "bal-signup", rem: c.signupRemainingUsd || 0, ever: c.signupEverUsd || 0 },
    { label: "Referral rewards", cls: "bal-referral", rem: c.referralRemainingUsd || 0, ever: c.referralEverUsd || 0 },
    { label: "Top-ups & adjustments", cls: "bal-funds", rem: c.addFundsRemainingUsd || 0, ever: c.addFundsEverUsd || 0 },
  ];
  const body = rows
    .map(
      (r) => `
      <tr>
        <td><span class="bal-part ${r.cls}">${r.label}</span></td>
        <td class="num">$${r.rem.toFixed(2)}</td>
        <td class="num ud-faint">$${r.ever.toFixed(2)}</td>
      </tr>`
    )
    .join("");
  return `
    <table class="log ud-table">
      <thead><tr><th>Source</th><th class="num">Remaining</th><th class="num">Ever credited</th></tr></thead>
      <tbody>${body}</tbody>
    </table>`;
}

/** Free-token allowance, its source (cap vs gift codes), and usage. */
function freeTokenBlock(f) {
  const nfmt = (n) => (Number(n) || 0).toLocaleString();
  const cap = f.cap;
  const gift = f.gift || 0;
  // Earned tokens still unspent and unexpired — this, not the lifetime gift
  // total, is what raises the ceiling the gateway enforces today.
  const earned = f.earned || 0;
  const limit = f.limit;
  const used = f.used || 0;

  const periodLabel =
    f.period === "daily" ? "today" : f.period === "monthly" ? "this month" : "all time";
  const remaining = limit == null ? null : Math.max(0, limit - used);
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : null;

  // The two halves are shown apart: the operator's cap resets on its cadence,
  // earned tokens do not — they lapse after the configured days, or never. A
  // single merged figure hides which part an operator can change.
  const base = cap ?? 0;
  const expiryDays = f.earnedExpiryDays || 0;
  const baseUsed = Math.min(used, base);
  const earnedUsed = Math.max(0, used - base);

  const resetLabel =
    f.period === "daily" ? "Resets daily — unused part does not carry over."
      : f.period === "monthly" ? "Resets monthly — unused part does not carry over."
        : f.period === "lifetime" ? "One-off allowance, never resets."
          : "No window set.";

  const giftRows = (f.giftCodes || []).length
    ? `<table class="log ud-table ud-table-tight">
         <thead><tr><th>Code</th><th class="num">Tokens</th><th>Redeemed</th></tr></thead>
         <tbody>${f.giftCodes
           .map(
             (g) => `<tr>
               <td class="mono">${Modal.escape(g.code)}</td>
               <td class="num">${nfmt(g.tokens)}</td>
               <td class="ud-faint">${new Date(g.redeemedAt).toLocaleDateString()}</td>
             </tr>`
           )
           .join("")}</tbody>
       </table>`
    : `<p class="ud-note">No gift codes redeemed.</p>`;

  return `
    <div class="ud-stats">
      <div class="usage-stat"><b>${nfmt(used)}</b><span>used ${periodLabel}</span></div>
      <div class="usage-stat"><b>${limit == null ? "Unlimited" : nfmt(limit)}</b><span>allowance</span></div>
      <div class="usage-stat"><b>${remaining == null ? "—" : nfmt(remaining)}</b><span>remaining</span></div>
      <div class="usage-stat"><b>${nfmt(f.usedLifetime || 0)}</b><span>used (lifetime)</span></div>
    </div>
    ${
      pct != null
        ? `<div class="ud-meter" title="${pct}% of the ${periodLabel} allowance used"><i style="width:${pct}%"></i></div>`
        : ""
    }
    <table class="log ud-table ud-table-tight" style="margin-top:.6rem">
      <thead><tr><th>Allowance</th><th class="num">Left</th><th class="num">Total</th><th>Behaviour</th></tr></thead>
      <tbody>
        <tr>
          <td>Daily allowance (operator)</td>
          <td class="num">${nfmt(Math.max(0, base - baseUsed))}</td>
          <td class="num">${cap == null ? "—" : nfmt(cap)}</td>
          <td class="ud-faint">${Modal.escape(resetLabel)}</td>
        </tr>
        <tr>
          <td>Earned from tasks</td>
          <td class="num">${nfmt(Math.max(0, earned - earnedUsed))}</td>
          <td class="num">${nfmt(earned)}</td>
          <td class="ud-faint">${
            earned === 0
              ? "None unspent."
              : expiryDays > 0
                ? `Unused ones expire after ${expiryDays} day${expiryDays === 1 ? "" : "s"} — they do not reset.`
                : "No expiry — never lost."
          }</td>
        </tr>
      </tbody>
    </table>
    <p class="ud-note">The enforced ceiling is the daily allowance plus unspent earned tokens. Lifetime gift codes redeemed: ${nfmt(gift)}. A task's tokens are drawn only after the daily allowance is spent.</p>
    ${giftRows}`;
}

/** One row per API key: what it is called, whether it works, what it has done. */
function keysTable(keys) {
  if (!keys.length) return `<p class="ud-note">No API keys yet.</p>`;
  return `
    <table class="log ud-table">
      <thead><tr><th>Key</th><th>Status</th><th class="num">Requests</th><th class="num">Tokens</th><th class="num">Spend</th><th>Last used</th></tr></thead>
      <tbody>${keys
        .map(
          (k) => `<tr>
            <td>
              <div class="ud-key-label">${Modal.escape(k.label)}</div>
              <div class="ud-faint mono">${Modal.escape(k.keyPreview || "")}</div>
            </td>
            <td>${
              k.enabled
                ? `<span class="badge badge-ok">active</span>`
                : `<span class="badge badge-warn">off</span>`
            }</td>
            <td class="num">${(Number(k.requestCount) || 0).toLocaleString()}</td>
            <td class="num">${(Number(k.tokensUsed) || 0).toLocaleString()}</td>
            <td class="num">$${(k.spendUsd || 0).toFixed(2)}</td>
            <td class="ud-faint">${k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleDateString() : "never"}</td>
          </tr>`
        )
        .join("")}</tbody>
    </table>`;
}

/** Lifetime request/token totals from the frozen usage rows. */
function lifetimeBlock(l) {
  const nfmt = (n) => (Number(n) || 0).toLocaleString();
  const out = l.completionTokens || 0;
  const freshIn = l.promptTokens || 0;
  const cacheRead = l.cacheReadTokens || 0;
  const cacheWrite = l.cacheWriteTokens || 0;
  const inputTotal = freshIn + cacheRead;
  const hitRate = inputTotal > 0 ? Math.round((cacheRead / inputTotal) * 100) : 0;
  return `
    <div class="ud-stats">
      <div class="usage-stat"><b>${nfmt(l.requests)}</b><span>requests</span></div>
      <div class="usage-stat"><b>${nfmt(l.failures)}</b><span>failures</span></div>
      <div class="usage-stat"><b>${nfmt(freshIn)}</b><span>input tokens</span></div>
      <div class="usage-stat"><b>${nfmt(cacheRead)}</b><span>cache read</span></div>
      <div class="usage-stat"><b>${nfmt(cacheWrite)}</b><span>cache write</span></div>
      <div class="usage-stat"><b>${nfmt(out)}</b><span>output tokens</span></div>
      <div class="usage-stat"><b>${hitRate}%</b><span>cache hit rate</span></div>
      <div class="usage-stat"><b>$${(l.spendUsd || 0).toFixed(2)}</b><span>spent</span></div>
      <div class="usage-stat"><b>$${(l.cacheSavedUsd || 0).toFixed(2)}</b><span>cache saved</span></div>
    </div>`;
}

/**
 * A money figure for the ledger, at the precision the number actually has.
 *
 * A cheap, cache-heavy request costs a few hundred micro-USD — `$0.000208` —
 * and `toFixed(2)` rounded every one to `$0.00`. A column of `−$0.00` rows at a
 * balance that looked pinned read as "nothing is being charged", which is the
 * opposite of the truth, so sub-cent amounts print their leading digits (down
 * to six places) and only a truly vanishing amount floors at "<$0.01".
 */
function moneyPrecise(micros, showCentsMovement = false) {
  const v = Math.abs(Number(micros) || 0) / 1e6;
  if (v === 0) return "$0.00";
  // A running balance drops by sub-cent steps, so two decimals can show the
  // same "$0.80" on every row while the wallet is in fact moving. When the
  // caller asks for movement (`showCentsMovement`, used by the balance-after
  // column) the cents are kept and the fractional remainder is shown too,
  // capped at six places so a normal balance still reads as "$12.345678".
  if (v >= 0.01 && !showCentsMovement) {
    return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (v >= 0.01) {
    return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
  }
  const s = v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  return s === "0.00" ? "<$0.01" : `$${s}`;
}

/** The most recent wallet movements. */
function ledgerTable(tx) {
  if (!tx.length) return `<p class="ud-note">No transactions yet.</p>`;
  return `
    <table class="log ud-table ud-table-tight">
      <thead><tr><th>When</th><th>Type</th><th class="num">Amount</th><th class="num">Balance after</th><th>Reference</th></tr></thead>
      <tbody>${tx
        .map((t) => {
          const signed = (t.amountMicros || 0) < 0 ? "−" : "+";
          return `<tr>
            <td class="ud-faint">${new Date(t.createdAt).toLocaleDateString()}</td>
            <td>${Modal.escape(t.type)}</td>
            <td class="num ${(t.amountMicros || 0) >= 0 ? "ud-pos" : "ud-neg"}">${signed}${moneyPrecise(t.amountMicros)}</td>
            <td class="num">${moneyPrecise(t.balanceAfterMicros, true)}</td>
            <td class="ud-faint mono ud-ref" title="${Modal.escape(t.ref || "")}">${Modal.escape((t.ref || "").slice(0, 28)) || "—"}</td>
          </tr>`;
        })
        .join("")}</tbody>
    </table>`;
}

async function editUser(userId) {
  const user = usersState.find((u) => u.id === userId);
  if (!user) return;
  const values = await Modal.form(
    `Manage — ${user.email || user.displayName}`,
    [
      { type: "select", name: "role", label: "Role", value: user.role, options: [{ value: "user", label: "User" }, { value: "admin", label: "Admin" }] },
      { type: "select", name: "disabled", label: "Status", value: user.disabled ? "1" : "0", options: [{ value: "0", label: "Active" }, { value: "1", label: "Disabled" }] },
    ],
    { submitLabel: "Save" }
  );
  if (!values) return;
  try {
    await apiPatch(`/users/${userId}`, { role: values.role, disabled: values.disabled === "1" });
    Toast.ok("User updated.");
    await loadUsers();
  } catch (error) {
    Modal.alert("Could not update user", error.message);
  }
}

// ── Top-up requests (support queue) ──────────────────────────────────────────

let requestsState = [];

async function loadTopupRequests() {
  const host = document.getElementById("requestsList");
  const pendingOnly = document.getElementById("requestsPendingOnly")?.checked ? "1" : "0";
  try {
    const res = await apiGet(`/topup-requests?pending=${pendingOnly}`);
    requestsState = res.requests;
    // Surface the pending count on the tab so it reads like an inbox.
    const tab = document.querySelector('.tab[data-tab="requests"]');
    if (tab) tab.textContent = res.pendingCount ? `Requests (${res.pendingCount})` : "Requests";
  } catch (error) {
    host.innerHTML = `<div class="empty-state">Could not load requests: ${Modal.escape(error.message)}</div>`;
    return;
  }
  renderTopupRequests();
}

function renderTopupRequests() {
  const host = document.getElementById("requestsList");
  if (!requestsState.length) {
    host.innerHTML = `<div class="empty-state"><h3>No requests</h3><p>Credit requests from portal users show up here.</p></div>`;
    return;
  }
  host.innerHTML = requestsState
    .map((r) => {
      const badge =
        r.status === "pending" ? '<span class="badge badge-warn">Pending</span>'
        : r.status === "approved" ? '<span class="badge badge-ok">Approved</span>'
        : '<span class="badge badge-err">Rejected</span>';
      return `
      <div class="card">
        <div class="card-head">
          <div>
            <h3>$${r.amountUsd.toFixed(2)} ${badge}</h3>
            <div class="muted">${Modal.escape(r.userEmail || r.userName || r.userId)} · ${new Date(r.createdAt).toLocaleString()}</div>
          </div>
          ${r.status === "pending"
            ? `<div class="card-actions">
                 <button class="btn btn-sm btn-primary" onclick="resolveTopup('${Modal.escape(r.id)}', true)">Approve</button>
                 <button class="btn btn-sm btn-danger" onclick="resolveTopup('${Modal.escape(r.id)}', false)">Reject</button>
               </div>`
            : ""}
        </div>
        ${r.message ? `<p class="muted">"${Modal.escape(r.message)}"</p>` : ""}
        ${r.adminNote ? `<p class="muted" style="font-size:12.5px">Note: ${Modal.escape(r.adminNote)}</p>` : ""}
      </div>`;
    })
    .join("");
}

async function resolveTopup(id, approve) {
  const req = requestsState.find((r) => r.id === id);
  const values = await Modal.form(
    approve ? "Approve top-up" : "Reject request",
    [
      { type: "info", html: `<p class="muted">${approve ? `This credits <b>$${(req?.amountUsd || 0).toFixed(2)}</b> to ${Modal.escape(req?.userEmail || "the user")}.` : "The user is told their request was declined."}</p>` },
      { name: "note", label: "Note to the user (optional)", placeholder: approve ? "e.g. thanks!" : "e.g. please contact support" },
    ],
    { submitLabel: approve ? "Approve & credit" : "Reject", danger: !approve }
  );
  if (!values) return;
  try {
    await apiPost(`/topup-requests/${id}/resolve`, { approve, note: values.note });
    Toast.ok(approve ? "Approved and credited." : "Request rejected.");
    await loadTopupRequests();
  } catch (error) {
    Modal.alert("Could not resolve", error.message);
  }
}

// ── Gift codes (credit or free-model tokens) ─────────────────────────────────

let giftCodesState = [];

// ── Survey earnings ────────────────────────────────────────────────────────

/**
 * Load the per-account task earnings and render them.
 *
 * A separate tab rather than more columns on Users: this is a report an operator
 * reads occasionally (is the survey wall paying off?), not something consulted
 * while managing an account, and folding it into the user list would push the
 * balance and actions off-screen.
 */
async function loadRewardEarners() {
  const statHost = document.getElementById("rewardEarnerStats");
  const listHost = document.getElementById("rewardEarnersList");
  let data;
  try {
    data = await apiGet("/reward-earners");
  } catch (error) {
    if (statHost) statHost.innerHTML = "";
    if (listHost) listHost.innerHTML = `<div class="empty-state">Could not load survey earnings: ${Modal.escape(error.message)}</div>`;
    return;
  }
  renderRewardEarners(data, statHost, listHost);
}

function renderRewardEarners(data, statHost, listHost) {
  const nfmt = (n) => (Number(n) || 0).toLocaleString();
  const isCredit = data.kind === "credit";
  const unit = data.currencyName || "token";
  // The earned figure is units (tokens), or micro-USD when the operator rewards
  // credit — the same split the rest of the rewards UI uses.
  const fmtUnits = (units) =>
    isCredit ? `$${(Number(units) / 1e6).toFixed(2)}` : `${nfmt(units)} ${unit}${Math.abs(units) === 1 ? "" : "s"}`;
  // The API reports revenue in micro-USD (1,000,000 = $1), the unit the reward
  // rows store; dividing here is the only place that unit becomes dollars.
  const fmtUsd = (micros) => `$${((Number(micros) || 0) / 1e6).toFixed(2)}`;

  const t = data.totals || {};
  const rate = t.attempts ? Math.round((t.credited / t.attempts) * 100) : null;

  if (statHost) {
    statHost.innerHTML = `
      <div class="usage-stat"><b>${nfmt(t.users)}</b><span>accounts</span></div>
      <div class="usage-stat"><b>${nfmt(t.attempts)}</b><span>tasks opened</span></div>
      <div class="usage-stat"><b>${nfmt(t.credited)}</b><span>completed</span></div>
      <div class="usage-stat"><b>${rate === null ? "—" : `${rate}%`}</b><span>completion rate</span></div>
      <div class="usage-stat"><b>${fmtUnits(t.earnedUnits)}</b><span>tokens granted</span></div>
      <div class="usage-stat"><b>${fmtUsd(t.earnedUsdMicros)}</b><span>network revenue</span></div>
    `;
  }

  const earners = data.earners || [];
  if (!earners.length) {
    listHost.innerHTML = `<div class="empty-state">No account has opened a task yet. Once a user visits the Earn tokens tab, they appear here.</div>`;
    return;
  }

  const rows = earners.map((e) => {
    const done = e.attempts ? Math.round((e.credited / e.attempts) * 100) : 0;
    const networks = (e.byProvider || [])
      .filter((p) => p.units !== 0 || p.credited > 0)
      .map((p) => `${Modal.escape(p.provider)}: ${fmtUnits(p.units)} · ${fmtUsd(p.usdMicros)}`)
      .join(" · ");
    return `<tr>
      <td>
        <div>${Modal.escape(e.displayName || e.email || e.userId)}</div>
        ${e.displayName && e.email ? `<div class="ud-faint">${Modal.escape(e.email)}</div>` : ""}
      </td>
      <td class="num">${nfmt(e.attempts)}</td>
      <td class="num">${nfmt(e.credited)}</td>
      <td class="num">${e.attempts ? `${done}%` : "—"}</td>
      <td class="num">${fmtUnits(e.earnedUnits)}</td>
      <td class="num">${fmtUsd(e.earnedUsdMicros)}</td>
      <td class="ud-faint">${networks || "—"}</td>
      <td class="ud-faint">${e.lastActivityAt ? new Date(e.lastActivityAt).toLocaleDateString() : "—"}</td>
    </tr>`;
  }).join("");

  listHost.innerHTML = `
    <table class="log ud-table">
      <thead><tr>
        <th>Account</th><th class="num">Opened</th><th class="num">Completed</th><th class="num">Rate</th>
        <th class="num">Earned</th><th class="num">Revenue</th><th>By network</th><th>Last activity</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="ud-note">"Opened" counts every task session; "Completed" only those a network paid for and did not reverse. Screened-out and abandoned sessions are the remainder — normal for surveys, since each one targets a specific audience. Revenue is what the networks reported, in USD.</p>`;
}
window.loadRewardEarners = loadRewardEarners;

async function loadGiftCodes() {
  const host = document.getElementById("giftCodesList");
  try {
    giftCodesState = await apiGet("/gift-codes");
  } catch (error) {
    host.innerHTML = `<div class="empty-state">Could not load gift codes: ${Modal.escape(error.message)}</div>`;
    return;
  }
  renderGiftCodes();
}

/** The value line for a code, in its own units. */
function giftValueLabel(g) {
  return g.kind === "credit" ? `$${Number(g.creditUsd).toFixed(2)} credit` : `${Number(g.tokens).toLocaleString()} free tokens`;
}

function giftStatusBadge(g) {
  if (!g.enabled) return '<span class="badge">Off</span>';
  if (g.expired) return '<span class="badge badge-err">Expired</span>';
  if (g.exhausted) return '<span class="badge">Fully redeemed</span>';
  return '<span class="badge badge-ok">Active</span>';
}

function renderGiftCodes() {
  const host = document.getElementById("giftCodesList");
  if (!giftCodesState.length) {
    host.innerHTML = `<div class="empty-state"><h3>No gift codes yet</h3><p>Create a code to gift credit or free tokens to your users.</p></div>`;
    return;
  }
  host.innerHTML = giftCodesState.map((g) => {
    const uses = g.maxRedemptions > 0 ? `${g.redeemedCount} / ${g.maxRedemptions}` : `${g.redeemedCount} / unlimited`;
    const expiry = g.expiresAt ? ` · expires ${new Date(g.expiresAt).toLocaleDateString()}` : "";
    return `
      <div class="card">
        <div class="card-head">
          <div>
            <h3 class="mono">${Modal.escape(g.code)} ${giftStatusBadge(g)}</h3>
            <div class="muted">${Modal.escape(giftValueLabel(g))} · redeemed ${uses}${expiry}</div>
            ${g.note ? `<div class="muted" style="font-size:12.5px">${Modal.escape(g.note)}</div>` : ""}
          </div>
          <div class="card-actions">
            <button class="btn btn-secondary btn-sm" onclick="copyText('${Modal.escape(g.code)}', 'Code copied.')">Copy</button>
            <button class="btn btn-ghost btn-sm" onclick="showGiftRedemptions('${Modal.escape(g.code)}')">Redemptions</button>
            <button class="btn btn-sm ${g.enabled ? "btn-ghost" : "btn-primary"}" onclick="toggleGiftCode('${Modal.escape(g.code)}', ${g.enabled ? "false" : "true"})">${g.enabled ? "Disable" : "Enable"}</button>
          </div>
        </div>
      </div>`;
  }).join("");
}

/** Open the create form. `kind` toggles which value field is shown. */
async function showCreateGiftCode() {
  const values = await Modal.form(
    "New gift code",
    [
      {
        name: "kind",
        label: "Type",
        type: "select",
        value: "credit",
        options: [
          { value: "credit", label: "Wallet credit — spendable on paid models" },
          { value: "tokens", label: "Free-model tokens — extends the free allowance" },
        ],
        hint: "Credit adds to the wallet like a top-up. Free tokens raise this account's free-model budget.",
      },
      { name: "creditUsd", label: "Credit amount (USD)", type: "number", min: 0.01, step: 0.01, placeholder: "e.g. 5" },
      { name: "tokens", label: "Free tokens", type: "number", min: 1, step: 1, placeholder: "e.g. 500000" },
      { name: "maxRedemptions", label: "Max redemptions", type: "number", min: 0, step: 1, placeholder: "0 = unlimited" },
      { name: "expiresAt", label: "Expires on (optional)", type: "date", hint: "Leave blank for no expiry." },
      { name: "note", label: "Note (optional)", placeholder: "e.g. launch giveaway, support goodwill" },
    ],
    {
      submitLabel: "Create code",
      validate: (v) => {
        if (v.kind === "credit") {
          if (!(Number(v.creditUsd) > 0)) return "Enter a credit amount greater than zero.";
        } else if (!(Number(v.tokens) > 0) || !Number.isInteger(Number(v.tokens))) {
          return "Enter a whole number of tokens greater than zero.";
        }
        return null;
      },
    }
  );
  if (!values) return;

  const payload = {
    kind: values.kind,
    maxRedemptions: values.maxRedemptions ? Number(values.maxRedemptions) : 0,
    note: values.note || "",
  };
  if (values.kind === "credit") payload.creditUsd = Number(values.creditUsd);
  else payload.tokens = Number(values.tokens);
  const exp = typeof values.expiresAt === "string" ? values.expiresAt.trim() : "";
  if (exp) payload.expiresAt = new Date(`${exp}T23:59:59`).toISOString();

  try {
    const created = await apiPost("/gift-codes", payload);
    Toast.ok(`Created ${created.code}.`);
    await loadGiftCodes();
  } catch (error) {
    Modal.alert("Could not create gift code", error.message);
  }
}

async function showGiftRedemptions(code) {
  let detail;
  try {
    detail = await apiGet(`/gift-codes/${encodeURIComponent(code)}`);
  } catch (error) {
    return Modal.alert("Could not load redemptions", error.message);
  }
  const rows = (detail.redemptions || []).length
    ? detail.redemptions.map((r) => `<tr>
        <td>${new Date(r.redeemedAt).toLocaleString()}</td>
        <td>${Modal.escape(r.userEmail || r.userId)}</td>
        <td>${r.kind === "credit" ? `$${Number(r.creditUsd).toFixed(2)} credit` : `${Number(r.tokens).toLocaleString()} tokens`}</td>
      </tr>`).join("")
    : `<tr><td colspan="3" class="muted" style="text-align:center;padding:1.5rem">No one has redeemed this code yet.</td></tr>`;
  await Modal.info(
    `Redemptions · ${code}`,
    `<p class="muted">${Modal.escape(giftValueLabel(detail))} · ${detail.redeemedCount} redeemed${detail.maxRedemptions > 0 ? ` of ${detail.maxRedemptions}` : ""}</p>
     <div class="table-wrap"><table class="log"><thead><tr><th>When</th><th>User</th><th>Value</th></tr></thead><tbody>${rows}</tbody></table></div>`,
    { wide: true }
  );
}

async function toggleGiftCode(code, enabled) {
  try {
    await apiPatch(`/gift-codes/${encodeURIComponent(code)}`, { enabled });
    Toast.ok(enabled ? "Gift code enabled." : "Gift code disabled.");
    await loadGiftCodes();
  } catch (error) {
    Modal.alert("Could not update gift code", error.message);
  }
}

// ── Online payments (PayPal / Stripe / Waffo) ────────────────────────────────

/**
 * Each provider (live or not, and where its webhook must point), every checkout
 * with what was promised, charged, credited and refunded, and the recent
 * webhook deliveries with what each one did.
 *
 * The setup cards exist because a provider that is not configured is invisible
 * everywhere else — the portal simply has one button fewer — and the delivery
 * log because "I paid and nothing arrived" is answered by what the webhook did.
 */
async function loadPayments() {
  const setupHost = document.getElementById("paymentSetup");
  const listHost = document.getElementById("paymentsList");
  let data;
  try {
    data = await apiGet("/payment-orders");
  } catch (error) {
    listHost.innerHTML = `<div class="empty-state">Could not load payments: ${Modal.escape(error.message)}</div>`;
    return;
  }

  setupHost.innerHTML = data.providers.map((p) => `
    <div class="card">
      <div class="card-head">
        <div>
          <h3>${Modal.escape(p.label)} ${p.configured
            ? `<span class="badge badge-ok">Live</span>${p.mode === "test" ? ' <span class="badge badge-warn">Test mode</span>' : ""}`
            : '<span class="badge">Not configured</span>'}</h3>
          <div class="muted">Webhook URL: <span class="mono">${Modal.escape(p.webhookUrl)}</span></div>
        </div>
        <div class="card-actions">
          <button class="btn btn-secondary btn-sm" onclick="copyText('${Modal.escape(p.webhookUrl)}', 'Webhook URL copied.')">Copy URL</button>
        </div>
      </div>
      ${p.configured ? "" : `<p class="muted" style="font-size:12.5px">${Modal.escape(p.setupHint)} Credentials go in Settings → Payments.</p>`}
    </div>`).join("");

  const usd = (n) => `$${Number(n).toFixed(2)}`;
  const badge = (o) => {
    if (o.status === "paid") return '<span class="badge badge-ok">Paid</span>';
    if (o.status === "refunded") {
      return o.refundedUsd < o.creditedUsd
        ? `<span class="badge badge-warn">Partly refunded</span>`
        : '<span class="badge">Refunded</span>';
    }
    if (o.status === "failed") return '<span class="badge badge-err">Failed</span>';
    if (o.status === "canceled") return '<span class="badge">Cancelled</span>';
    // Past a day an open checkout was abandoned — the same rule the portal uses.
    if (Date.now() - new Date(o.createdAt).getTime() > 86_400_000) return '<span class="badge">Not completed</span>';
    if (o.status === "pending") return '<span class="badge badge-warn">Awaiting payment</span>';
    return '<span class="badge">Started</span>';
  };
  const orders = data.orders.length
    ? `<div class="table-wrap"><table class="log">
        <thead><tr><th>When</th><th>User</th><th>Method</th><th>Credit</th><th>Charged</th><th>Credited</th><th>Refunded</th><th>Status</th></tr></thead>
        <tbody>
          ${data.orders.map((o) => `
            <tr>
              <td>${new Date(o.createdAt).toLocaleString()}</td>
              <td>${Modal.escape(o.userEmail || o.userName || "—")}</td>
              <td>${Modal.escape(o.provider)}${o.mode === "test" ? ' <span class="badge badge-warn">test</span>' : ""}</td>
              <td>${usd(o.amountUsd)}</td>
              <td>${o.charged ? `${Number(o.charged.amount).toFixed(2)} ${Modal.escape(o.charged.currency)}` : "—"}</td>
              <td>${o.creditedUsd ? usd(o.creditedUsd) : "—"}</td>
              <td>${o.refundedUsd ? usd(o.refundedUsd) : "—"}</td>
              <td>${badge(o)}${o.error ? `<div class="muted" style="font-size:12px">${Modal.escape(o.error)}</div>` : ""}</td>
            </tr>`).join("")}
        </tbody>
      </table></div>`
    : `<div class="empty-state"><h3>No online payments yet</h3><p>Checkouts started from the portal show up here, including ones that were abandoned or failed.</p></div>`;

  const events = data.events.length
    ? `<h3 style="margin:1.4rem 0 .6rem">Recent webhook deliveries</h3>
      <div class="table-wrap"><table class="log">
        <thead><tr><th>Received</th><th>Provider</th><th>Event</th><th>Outcome</th></tr></thead>
        <tbody>
          ${data.events.map((e) => `
            <tr>
              <td>${new Date(e.receivedAt).toLocaleString()}</td>
              <td>${Modal.escape(e.provider)}${e.mode === "test" ? ' <span class="badge badge-warn">test</span>' : ""}</td>
              <td class="mono">${Modal.escape(e.eventType)}</td>
              <td>${Modal.escape(e.outcome || "—")}</td>
            </tr>`).join("")}
        </tbody>
      </table></div>`
    : "";

  listHost.innerHTML = orders + events;
}
window.loadPayments = loadPayments;

// ── Boot ───────────────────────────────────────────────────────────────────

(async function boot() {
  if (!state.password) return showLogin();

  try {
    await apiGet("/stats");
    document.getElementById("login").classList.add("hidden");
    document.getElementById("app").classList.remove("hidden");
    await refreshAll();
    /**
     * Restore the tab the operator was on.
     *
     * The markup ships Connections as the active tab, and refreshAll only paints
     * Connections' own lists — so without this a reload always snapped back to
     * Connections, however far into Combos or a provider config someone was.
     */
    activateTab(tabFromHash());
  } catch {
    showLogin();
  }
})();
