/**
 * Render the dashboard with the real app.js in a DOM stub, so the light and dark
 * themes can be checked side by side (and the theme switch exercised) without a
 * browser click-through. Writes static pages that use the real stylesheet.
 */
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";

const root = "D:/wamp64/www/brouter";
const appSrc = readFileSync(`${root}/public/dashboard/app.js`, "utf8");
const modalSrc = readFileSync(`${root}/public/dashboard/modal.js`, "utf8");
const shell = readFileSync(`${root}/public/index.html`, "utf8");
const connections = JSON.parse(readFileSync(`${root}/.tmp-ui/connections.json`, "utf8"));
const registry = JSON.parse(readFileSync(`${root}/.tmp-ui/registry.json`, "utf8"));
const stats = JSON.parse(readFileSync(`${root}/.tmp-ui/stats.json`, "utf8"));

function makeElement(name) {
  return {
    name, innerHTML: "", textContent: "", value: "", style: {}, dataset: {},
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, replaceChildren() {},
    setAttribute(k, v) { this[k] = v; }, removeAttribute() {}, querySelector: () => null,
    querySelectorAll: () => [], closest: () => null, focus() {}, remove() {}, scrollIntoView() {},
  };
}

const elements = new Map();
const documentStub = {
  getElementById(id) { if (!elements.has(id)) elements.set(id, makeElement(id)); return elements.get(id); },
  querySelectorAll: () => [], querySelector: () => null, createElement: (t) => makeElement(t),
  body: makeElement("body"), addEventListener() {},
  documentElement: makeElement("html"),
};

const store = { value: null, light: true, denies: false };
const context = vm.createContext({
  document: documentStub,
  localStorage: {
    getItem() { if (store.denies) throw new Error("storage denied"); return store.value; },
    setItem(_k, v) { if (store.denies) throw new Error("storage denied"); store.value = v; },
    removeItem() { store.value = null; },
  },
  sessionStorage: { getItem: () => "", setItem() {}, removeItem() {} },
  matchMedia: (query) => ({ matches: query.includes("light") ? store.light : !store.light, addEventListener() {}, removeEventListener() {} }),
  console, URL, setTimeout, clearTimeout,
  fetch: () => Promise.reject(new Error("no network in harness")),
});
context.window = context;

vm.runInContext(
  `${modalSrc}\n${appSrc}\nglobalThis.__ui = { state, renderConnections, openProviderGroup, renderStats };\nglobalThis.__host = document.getElementById("connectionsList");`,
  context,
  { filename: "dashboard-bundle.js" }
);

let pass = 0, fail = 0;
const check = (label, ok, detail = "") => {
  if (ok) { pass++; console.log(`PASS  ${label}${detail ? " -- " + detail : ""}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? " -- " + detail : ""}`); }
};

const ui = context.__ui;
const host = context.__host;
const html = () => documentStub.documentElement.dataset.theme;
const icon = () => documentStub.getElementById("themeToggle").textContent;

// -- Theme switching -------------------------------------------------------
check("an unset preference follows a light desktop", html() === "light", `${html()} ${icon()}`);
check("...and the button says it is on automatic", icon() === "◐", icon());

vm.runInContext("cycleTheme()", context);
check("first click pins light", store.value === "light" && html() === "light" && icon() === "☀", `${store.value} ${html()} ${icon()}`);

vm.runInContext("cycleTheme()", context);
check("second click pins dark", store.value === "dark" && html() === "dark" && icon() === "☾", `${store.value} ${html()} ${icon()}`);

vm.runInContext("cycleTheme()", context);
check("third click returns to automatic", store.value === "system" && html() === "light", `${store.value} ${html()}`);

store.value = "dark";
vm.runInContext("applyTheme(themePreference())", context);
check("a stored choice wins over the desktop on the next load", html() === "dark" && icon() === "☾", html());

store.value = "neon";
vm.runInContext("applyTheme(themePreference())", context);
check("a nonsense stored value falls back to automatic", html() === "light" && icon() === "◐", `${html()} ${icon()}`);

store.value = null;
store.light = false;
vm.runInContext("applyTheme(themePreference())", context);
check("automatic follows a dark desktop too", html() === "dark", html());

store.denies = true;
let threw = null;
try { vm.runInContext("cycleTheme()", context); } catch (error) { threw = error.message; }
check("storage that refuses to answer still switches the page", threw === null && html() === "light", threw || `${html()}`);
store.denies = false;
store.light = true;
vm.runInContext("applyTheme(themePreference())", context);

// -- Pages -----------------------------------------------------------------
ui.state.registry = registry;
ui.state.proxies = [];
ui.state.connections = connections;
ui.renderStats(stats);

const tiles = ui.renderConnections() ?? host.innerHTML;
const groups = vm.runInContext("connectionGroups()", context);
const thehiveIndex = groups.findIndex((g) => (g.head.baseUrl || "").includes("thehive"));

function page(body, out, theme, mode) {
  const document = shell
    .replace(/<script[\s\S]*?<\/script>\s*/g, "")
    .replace('href="/dashboard/style.css"', 'href="../public/dashboard/style.css"')
    .replace('<div id="login" class="login-screen">', '<div id="login" class="login-screen hidden">')
    .replace('<div id="app" class="app hidden">', '<div id="app" class="app">')
    .replace('id="themeToggle" onclick="cycleTheme()" title="Theme" aria-label="Theme">◐', `id="themeToggle" title="Theme">${mode === "system" ? "◐" : mode === "light" ? "☀" : "☾"}`)
    .replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`)
    .replace('<div id="connectionsList"></div>', `<div id="connectionsList">${body}</div>`);
  writeFileSync(out, document, "utf8");
}

const grid = host.innerHTML;
vm.runInContext(`openProviderGroup(${thehiveIndex})`, context);
const detail = host.innerHTML;

page(grid, `${root}/.tmp-ui/grid-light.html`, "light", "light");
page(detail, `${root}/.tmp-ui/detail-light.html`, "light", "light");
page(grid, `${root}/.tmp-ui/grid-dark.html`, "dark", "system");
page(detail, `${root}/.tmp-ui/detail-dark.html`, "dark", "system");

console.log(`\n${pass} passing, ${fail} failing`);
console.log("tiles:", [...grid.matchAll(/provider-tile-name">([^<]+)</g)].map((m) => m[1]).join(" | "));
process.exit(fail === 0 ? 0 : 1);