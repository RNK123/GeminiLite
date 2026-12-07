#!/usr/bin/env node
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const EXT_DIR = path.resolve(__dirname, "..", "extension");
const readExt = (name) => fs.readFileSync(path.join(EXT_DIR, name), "utf8");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
}

console.log("Running GeminiLite extension test suite...");

// ============================================================================
// 1. manifest.json & rules.json integrity
// ============================================================================
test("manifest.json: valid MV3, zero service worker, expected content scripts", () => {
  const m = JSON.parse(readExt("manifest.json"));
  assert.strictEqual(m.manifest_version, 3);
  assert.strictEqual(m.background, undefined, "must have zero service worker");
  assert.deepStrictEqual(m.permissions, ["declarativeNetRequest"]);
  assert.strictEqual(m.declarative_net_request.rule_resources.length, 1);
  assert.strictEqual(m.declarative_net_request.rule_resources[0].path, "rules.json");
  assert.strictEqual(m.content_scripts.length, 2);
  assert.deepStrictEqual(m.content_scripts[0].js, ["perf.js"]);
  assert.strictEqual(m.content_scripts[0].world, "MAIN");
  assert.strictEqual(m.content_scripts[0].run_at, "document_start");
  assert.deepStrictEqual(m.content_scripts[1].css, ["clean.css"]);
  assert.deepStrictEqual(m.content_scripts[1].js, ["clean.js"]);
  assert.strictEqual(m.content_scripts[1].run_at, "document_start");
});

test("rules.json: valid DNR rules, unique IDs, full domain coverage, connectivity probe allowed", () => {
  const rules = JSON.parse(readExt("rules.json"));
  assert(Array.isArray(rules) && rules.length >= 15 && rules.length <= 25);

  const ids = new Set();
  for (const r of rules) {
    assert(Number.isInteger(r.id) && r.id > 0, `invalid rule id ${r.id}`);
    assert(!ids.has(r.id), `duplicate rule id ${r.id}`);
    ids.add(r.id);
    assert.strictEqual(r.action.type, "block");
    assert.deepStrictEqual(r.condition.initiatorDomains, ["gemini.google.com"]);
    assert(
      typeof r.condition.urlFilter === "string" || Array.isArray(r.condition.requestDomains),
      `rule ${r.id} missing urlFilter or requestDomains`
    );
  }

  const domainRule = rules.find((r) => Array.isArray(r.condition.requestDomains));
  assert(domainRule, "expected consolidated requestDomains rule");
  const expectedDomains = [
    "firebaselogging-pa.googleapis.com",
    "firebaselogging.googleapis.com",
    "csp.withgoogle.com",
    "google-analytics.com",
    "analytics.google.com",
    "googletagmanager.com",
    "googletagservices.com",
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "ogads-pa.clients6.google.com",
    "clientmetrics-pa.googleapis.com",
    "feedback-pa.clients6.google.com",
    "adservice.google.com",
    "clienttracing-pa.clients6.google.com",
    "clienttracing-pa.googleapis.com",
    "scone-pa.clients6.google.com",
    "feedback.googleusercontent.com",
  ];
  for (const d of expectedDomains) {
    assert(domainRule.condition.requestDomains.includes(d), `missing domain ${d}`);
  }
  assert(!domainRule.condition.requestDomains.includes("www.gstatic.com"));
  assert(!domainRule.condition.requestDomains.includes("gstatic.com"));

  const urlFilters = rules.map((r) => r.condition.urlFilter).filter(Boolean);
  for (const required of [
    "||play.google.com/log^",
    "||play.googleapis.com/log^",
    "||www.google.com/log^",
    "||gemini.google.com/_/BardChatUi/jserror^",
    "||gemini.google.com/u/*/_/BardChatUi/jserror^",
    "||support.google.com/inapp/",
  ]) {
    assert(urlFilters.includes(required), `missing urlFilter ${required}`);
  }
  assert(!urlFilters.some((u) => u.includes("gstatic.com/generate_204")));
});

// ============================================================================
// 2. clean.css invariants
// ============================================================================
test("clean.css: balanced braces, strictly gl-raw-ui scoped, Dark/Light tokens & 1ms hooks", () => {
  const css = readExt("clean.css");
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");

  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === "{") depth++;
    else if (stripped[i] === "}") depth--;
    assert(depth >= 0, "unbalanced closing brace in clean.css");
  }
  assert.strictEqual(depth, 0, "unclosed brace in clean.css");

  // Every top-level rule selector must start with html:not(.gl-raw-ui)
  let topDepth = 0;
  let buf = "";
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === "{") {
      if (topDepth === 0) {
        const header = buf.trim();
        assert(header.length > 0);
        // Split top-level commas (outside parens)
        let p = 0;
        let part = "";
        const sels = [];
        for (let j = 0; j < header.length; j++) {
          const c = header[j];
          if (c === "(") p++;
          else if (c === ")") p--;
          else if (c === "," && p === 0) { sels.push(part.trim()); part = ""; continue; }
          part += c;
        }
        if (part.trim()) sels.push(part.trim());
        for (const s of sels) {
          assert(s.startsWith("html:not(.gl-raw-ui)"), `unscoped selector: ${s}`);
          assert(!/\*\s*$/.test(s), `universal rightmost selector forbidden: ${s}`);
        }
      }
      topDepth++;
      buf = "";
    } else if (ch === "}") {
      topDepth--;
      buf = "";
    } else if (topDepth === 0) {
      buf += ch;
    }
  }

  assert(css.includes(".dark-theme .glass-menu"));
  assert(css.includes(".light-theme .glass-menu"));
  assert(css.includes("transition-duration: 1ms !important;"));
  assert(css.includes("animation-duration: 1ms !important;"));
});

// ============================================================================
// 3. perf.js comprehensive behavioral verification
// ============================================================================
function createPerfEnv(rawAtBoot = false) {
  const classSet = new Set();
  const docEl = {
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      contains: (c) => classSet.has(c),
    },
  };
  const headLinks = [];
  const head = {
    querySelector: (sel) => headLinks.find((l) => sel.includes(l.href)) || null,
    appendChild: (l) => headLinks.push(l),
  };
  const listeners = {};
  const beaconPassed = [];
  const fetchPassed = [];
  const xhrPassed = [];
  const imgPassed = [];
  const matchMediaPassed = [];
  const microtasks = [];

  class FakeXHR {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.responseType = "";
      this.events = [];
    }
    open(m, u) { xhrPassed.push({ m, u }); this.readyState = 1; }
    send() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    getAllResponseHeaders() { return ""; }
    abort() { this.abortedOrig = true; }
    dispatchEvent(e) { this.events.push(e.type); }
  }

  class FakeImg {
    constructor() { this.events = []; }
    dispatchEvent(e) { this.events.push(e.type); }
  }
  Object.defineProperty(FakeImg.prototype, "src", {
    configurable: true,
    enumerable: true,
    get() { return this._src || ""; },
    set(v) { imgPassed.push(v); this._src = v; },
  });

  const sandbox = {
    location: { hostname: "gemini.google.com", href: "https://gemini.google.com/app" },
    localStorage: { getItem: (k) => (k === "gl_raw_ui" && rawAtBoot ? "1" : "0") },
    document: {
      documentElement: docEl,
      head,
      createElement: (tag) => ({ tagName: tag.toUpperCase() }),
    },
    navigator: {
      sendBeacon: (u) => { beaconPassed.push(u); return true; },
    },
    fetch: (u) => { fetchPassed.push(u); return Promise.resolve({ status: 200, passthrough: true }); },
    matchMedia: (q) => { matchMediaPassed.push(q); return { matches: false, media: q, passthrough: true }; },
    addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
    setTimeout,
    clearTimeout,
    queueMicrotask: (fn) => microtasks.push(fn),
    URL,
    Event: class Event { constructor(t) { this.type = t; } },
    Response: class Response {
      constructor(body, init) { this.body = body; this.status = init.status; this.statusText = init.statusText; this.headers = init.headers; }
    },
    Blob: class Blob { constructor(p, o) { this.parts = p; this.opts = o; } },
    TextEncoder,
    XMLHttpRequest: FakeXHR,
    HTMLImageElement: FakeImg,
    PerformanceObserver: class PO { static get supportedEntryTypes() { return ["paint"]; } },
    ReportingObserver: class RO {},
    Symbol,
    Object,
    Set,
    WeakMap,
    Promise,
    ArrayBuffer,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readExt("perf.js"), sandbox);

  const flushMicrotasks = () => {
    while (microtasks.length > 0) microtasks.shift()();
  };

  return {
    sandbox,
    docEl,
    headLinks,
    listeners,
    beaconPassed,
    fetchPassed,
    xhrPassed,
    imgPassed,
    matchMediaPassed,
    flushMicrotasks,
  };
}

test("perf.js: URL classification (allow vs 204 vs Clearcut 200 sleep)", () => {
  const env = createPerfEnv(false);

  const allowed = [
    "https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=abc",
    "https://gemini.google.com/u/0/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate",
    "/_/BardChatUi/data/batchexecute?rpcids=xyz",
    "/u/2/_/BardChatUi/data/batchexecute",
    "https://gemini.gstatic.com/_/boq-bard-web/_/js/k=boq",
    "https://www.gstatic.com/_/mss/boq-bard-web/_/js/k=island.js",
    "https://www.gstatic.com/generate_204",
    "https://fonts.gstatic.com/s/googlesans/v58/font.woff2",
    "https://fonts.googleapis.com/css2?family=Google+Sans",
    "https://lh3.googleusercontent.com/a/ACg8ocK123=s64-c",
    "https://accounts.google.com/ListAccounts",
    "https://gemini.google.com/app?ref=play.google.com/log",
    "data:image/png;base64,AAAA",
    "blob:https://gemini.google.com/1234",
  ];
  for (const u of allowed) {
    env.beaconPassed.length = 0;
    env.sandbox.navigator.sendBeacon(u);
    assert.strictEqual(env.beaconPassed.length, 1, `should ALLOW: ${u}`);
  }

  const clearcut = [
    "https://play.google.com/log?format=json&hasfast=true",
    "https://play.googleapis.com/log?format=json",
    "https://www.google.com/log?format=json",
    "https://google.com/log",
    "//PLAY.GOOGLE.COM/LOG?x=1",
  ];
  for (const u of clearcut) {
    env.fetchPassed.length = 0;
    let res;
    env.sandbox.fetch(u).then((r) => { res = r; });
    assert.strictEqual(env.fetchPassed.length, 0, `should BLOCK clearcut: ${u}`);
    // Verify via sync XHR for deterministic inspection
    const xhr = new env.sandbox.XMLHttpRequest();
    xhr.open("POST", u, false);
    xhr.send();
    assert.strictEqual(xhr.status, 200, `clearcut status 200 for ${u}`);
    assert.strictEqual(xhr.responseText, ")]}'\n[\"86400000\"]");
    assert.strictEqual(xhr.getResponseHeader("Content-Type"), "application/json; charset=utf-8");
  }

  const blocked204 = [
    "https://firebaselogging-pa.googleapis.com/v1/firelog/legacy/batchlog",
    "https://clienttracing-pa.clients6.google.com/v1/traces",
    "https://clienttracing-pa.googleapis.com/v1/traces",
    "https://scone-pa.clients6.google.com/v1/trigger",
    "https://feedback-pa.clients6.google.com/v1/send",
    "https://gemini.google.com/_/BardChatUi/jserror?script=foo",
    "https://gemini.google.com/u/1/_/BardChatUi/cspreport",
    "/_/BardChatUi/jserror?foo=1",
    "/u/0/_/BardChatUi/cspreport",
    "/gen_204?atyp=csi",
    "/generate_204",
    "https://www.google-analytics.com/g/collect",
    "https://sub.doubleclick.net/pixel",
    "https://www.gstatic.com/feedback/api.js",
    "https://gemini.gstatic.com/uservoice/x.js",
    "https://fonts.gstatic.com/uservoice/x.js",
    "https://ogs.google.com/widget/app",
    "https://ogs.google.com/u/0/widget/app?origin=https://gemini.google.com",
    "https://support.google.com/inapp/help",
    "https://support.google.com/inproduct_help/x",
  ];
  for (const u of blocked204) {
    const xhr = new env.sandbox.XMLHttpRequest();
    xhr.open("GET", u, false);
    xhr.send();
    assert.strictEqual(xhr.status, 204, `should BLOCK 204: ${u}`);
    assert.strictEqual(xhr.responseText, "");
  }
});

test("perf.js: XHR typed responses, abort(), reuse blocked->allowed & Image pixel short-circuit", () => {
  const env = createPerfEnv(false);

  // ArrayBuffer response for Clearcut
  const x1 = new env.sandbox.XMLHttpRequest();
  x1.responseType = "arraybuffer";
  x1.open("POST", "https://play.google.com/log?format=json", true);
  x1.send();
  env.flushMicrotasks();
  assert.strictEqual(x1.status, 200);
  assert(x1.response instanceof ArrayBuffer && x1.response.byteLength === ")]}'\n[\"86400000\"]".length);
  assert.deepStrictEqual(x1.events, ["readystatechange", "load", "loadend"]);

  // Abort cancels queued microtask
  const x2 = new env.sandbox.XMLHttpRequest();
  x2.open("POST", "https://play.google.com/log", true);
  x2.send();
  x2.abort();
  env.flushMicrotasks();
  assert.deepStrictEqual(x2.events, []);

  // Reuse XHR from blocked -> allowed clears shadowed properties
  x1.open("GET", "https://gemini.google.com/_/BardChatUi/data/batchexecute", true);
  assert.strictEqual(env.xhrPassed.length, 1);

  // Image telemetry pixel short-circuit vs real image
  const img = new env.sandbox.HTMLImageElement();
  img.src = "/gen_204?csi=1";
  env.flushMicrotasks();
  assert.strictEqual(env.imgPassed.length, 0);
  assert.deepStrictEqual(img.events, ["load"]);
  img.src = "https://lh3.googleusercontent.com/a/avatar";
  assert.strictEqual(env.imgPassed.length, 1);
});

test("perf.js: matchMedia, primes-tracing, PerformanceObserver, preconnect & instant sidebar toggle", () => {
  const env = createPerfEnv(false);

  // Preconnect links match exact CORS modes
  assert.strictEqual(env.headLinks.length, 3);
  assert.strictEqual(env.headLinks[0].href, "https://gemini.gstatic.com");
  assert.strictEqual(env.headLinks[0].crossOrigin, undefined);
  assert.strictEqual(env.headLinks[1].href, "https://www.gstatic.com");
  assert.strictEqual(env.headLinks[1].crossOrigin, "anonymous");
  assert.strictEqual(env.headLinks[2].href, "https://fonts.gstatic.com");
  assert.strictEqual(env.headLinks[2].crossOrigin, "anonymous");

  // PerformanceObserver neutralized
  assert.deepStrictEqual(Array.from(env.sandbox.PerformanceObserver.supportedEntryTypes), []);

  // primes-tracing hidden in clean UI, restored live in raw UI
  const sym = Symbol.for("primes-tracing");
  const fakeBridge = { trace: () => {} };
  env.sandbox[sym] = fakeBridge;
  assert.strictEqual(env.sandbox[sym], undefined);
  env.docEl.classList.add("gl-raw-ui");
  assert.strictEqual(env.sandbox[sym], fakeBridge);
  env.docEl.classList.remove("gl-raw-ui");
  assert.strictEqual(env.sandbox[sym], undefined);

  // matchMedia fast-path vs bare query passthrough
  assert.strictEqual(env.sandbox.matchMedia("(prefers-reduced-motion: reduce)").matches, true);
  assert.strictEqual(env.sandbox.matchMedia("(prefers-reduced-motion: no-preference)").matches, false);
  const bare = env.sandbox.matchMedia("(prefers-reduced-motion)");
  assert.strictEqual(bare.passthrough, true, "bare (prefers-reduced-motion) must pass through");

  // Instant sidebar toggle on pointerdown + single click suppression
  let clicks = 0;
  const toggleBtn = {
    nodeType: 1,
    tagName: "BUTTON",
    disabled: false,
    getAttribute: (k) => (k === "aria-label" ? "Menu principal" : null),
    click: () => { clicks++; },
  };
  env.listeners.pointerdown[0]({ isTrusted: true, button: 0, pointerType: "mouse", target: toggleBtn });
  assert.strictEqual(clicks, 1);

  let prevented = false, stopped = false;
  env.listeners.click[0]({
    isTrusted: true,
    detail: 1,
    preventDefault: () => { prevented = true; },
    stopImmediatePropagation: () => { stopped = true; },
  });
  assert(prevented && stopped, "trailing trusted mouse click must be swallowed");

  // Logo <a href="/"> must NOT trigger instant toggle
  let logoClicks = 0;
  const logoLink = {
    nodeType: 1,
    tagName: "A",
    getAttribute: () => null,
    click: () => { logoClicks++; },
  };
  env.listeners.pointerdown[0]({ isTrusted: true, button: 0, pointerType: "mouse", target: logoLink });
  assert.strictEqual(logoClicks, 0);
});

// ============================================================================
// 4. clean.js DOM decluttering, protection & MutationObserver verification
// ============================================================================
class MockClassList {
  constructor(initial = []) { this._set = new Set(initial); }
  get length() { return this._set.size; }
  add(...cs) { for (const c of cs) this._set.add(c); }
  remove(...cs) { for (const c of cs) this._set.delete(c); }
  contains(c) { return this._set.has(c); }
  toggle(c) { if (this._set.has(c)) { this._set.delete(c); return false; } this._set.add(c); return true; }
}

class MockNode {
  constructor(nodeType, nodeValue = "") {
    this.nodeType = nodeType;
    this.nodeValue = nodeValue;
    this.parentElement = null;
    this.nextSibling = null;
    this.previousSibling = null;
    this.firstChild = null;
    this.lastChild = null;
  }
}

class MockElement extends MockNode {
  constructor(tag, attrs = {}, classes = []) {
    super(1, "");
    this.tagName = tag.toUpperCase();
    this._attrs = new Map(Object.entries(attrs));
    this.classList = new MockClassList(classes);
    this.isConnected = true;
    this.id = attrs.id || "";
  }
  get childElementCount() {
    let n = 0;
    for (let c = this.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) n++;
    return n;
  }
  get firstElementChild() {
    for (let c = this.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) return c;
    return null;
  }
  get lastElementChild() {
    for (let c = this.lastChild; c; c = c.previousSibling) if (c.nodeType === 1) return c;
    return null;
  }
  get nextElementSibling() {
    for (let s = this.nextSibling; s; s = s.nextSibling) if (s.nodeType === 1) return s;
    return null;
  }
  get previousElementSibling() {
    for (let s = this.previousSibling; s; s = s.previousSibling) if (s.nodeType === 1) return s;
    return null;
  }
  appendChild(child) {
    child.parentElement = this;
    child.previousSibling = this.lastChild;
    child.nextSibling = null;
    if (this.lastChild) this.lastChild.nextSibling = child;
    else this.firstChild = child;
    this.lastChild = child;
    return child;
  }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  hasAttributes() { return this._attrs.size > 0 || this.classList.length > 0; }
  setAttribute(k, v) { this._attrs.set(k, String(v)); }
  contains(other) {
    for (let c = other; c; c = c.parentElement) if (c === this) return true;
    return false;
  }
  matchesSimple(sel) {
    sel = sel.trim();
    if (sel.startsWith("#")) return this.id === sel.slice(1);
    if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
    if (sel.startsWith("[")) {
      const m = /^\[([^\]=*~|^$]+)(?:([*^]?)=["']?([^"'\]]*)["']?(?:\s+i)?)?\]$/.exec(sel);
      if (!m) return false;
      const val = this.getAttribute(m[1]);
      if (val === null) return false;
      if (!m[2]) return m[3] === undefined ? true : val === m[3];
      if (m[2] === "*") return val.toLowerCase().includes(m[3].toLowerCase());
      return val === m[3];
    }
    if (sel.includes("[")) {
      const idx = sel.indexOf("[");
      return this.tagName === sel.slice(0, idx).toUpperCase() && this.matchesSimple(sel.slice(idx));
    }
    return this.tagName === sel.toUpperCase();
  }
  querySelectorAll(selStr) {
    const sels = selStr.split(",").map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (node) => {
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType !== 1) continue;
        for (let i = 0; i < sels.length; i++) {
          if (c.matchesSimple(sels[i])) { out.push(c); break; }
        }
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selStr) {
    const res = this.querySelectorAll(selStr);
    return res.length ? res[0] : null;
  }
  closest(selStr) {
    const sels = selStr.split(",").map((s) => s.trim()).filter(Boolean);
    for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentElement) {
      for (let i = 0; i < sels.length; i++) {
        if (cur.matchesSimple(sels[i])) return cur;
      }
    }
    return null;
  }
}

function el(tag, attrs, classes, ...children) {
  const e = new MockElement(tag, attrs, classes);
  for (const ch of children) {
    if (typeof ch === "string") e.appendChild(new MockNode(3, ch));
    else if (ch) e.appendChild(ch);
  }
  return e;
}

const isHidden = (n) => n.getAttribute("data-gl-hidden") === "1";

test("clean.js: nav declutter, protected routes/projects, header, disclaimer, menus & Ctrl+Shift+U", () => {
  const html = el("html");
  const body = el("body");
  html.appendChild(body);

  const newChatRow = el("side-nav-action-button", { "data-test-id": "new-chat-button" }, [],
    el("button", { "aria-label": "Nouvelle discussion" }, [], el("mat-icon", { fonticon: "edit_square" }), el("span", {}, [], "Nouvelle discussion"))
  );
  const myStuffRow = el("gem-nav-list-item", {}, [],
    el("a", { href: "/mystuff" }, [], el("span", {}, [], "Mes contenus"))
  );
  const gemsRow = el("gem-nav-list-item", {}, [],
    el("a", { href: "/gems" }, [], el("span", {}, [], "Gems"))
  );
  const convNamedCode = el("gem-nav-list-item", {}, [],
    el("a", { href: "/app/abcd1234efgh" }, [], el("span", {}, [], "Code"))
  );
  const projectNamedActivity = el("gem-nav-list-item", {}, [],
    el("a", { href: "/project/proj9999", "data-test-id": "project-item-button-gem" }, [], el("span", {}, [], "Activité"))
  );
  const settingsRow = el("side-nav-action-button", { "data-test-id": "settings-button" }, [],
    el("button", { "aria-label": "Paramètres et aide" }, [], el("mat-icon", { fonticon: "settings" }), el("span", {}, [], "Paramètres"))
  );
  const locFooter = el("location-footer", {}, [], el("button", {}, [], "Mettre à jour la position"));

  const sidenav = el("bard-sidenav", {}, [],
    newChatRow, myStuffRow, gemsRow, convNamedCode, projectNamedActivity, settingsRow, locFooter
  );

  const upsellHost = el("upsell-button", {}, [], el("a", { href: "https://one.google.com/explore-plan" }, [], "Passer à Gemini Advanced"));
  const appsWrap = el("div", { id: "gbwa" }, [], el("a", { "aria-label": "Applications Google" }));
  const accountLink = el("a", { href: "https://accounts.google.com", "aria-label": "Compte Google" }, [], el("img", { src: "https://lh3.googleusercontent.com/a/me" }));
  const header = el("header", {}, [], upsellHost, el("div", {}, [], appsWrap, el("div", {}, [], accountLink)));

  const disclaimerDiv = el("div", {}, [], "Gemini est une IA et peut se tromper.");
  const inputGradient = el("input-gradient", {}, [],
    el("input-area-v2", {}, [], el("rich-textarea", { contenteditable: "true" })),
    disclaimerDiv
  );

  const overlay = el("div", {}, ["cdk-overlay-container"]);
  body.appendChild(el("chat-app", {}, [], sidenav, header, inputGradient));
  body.appendChild(overlay);

  const observers = [];
  const listeners = {};
  const storage = new Map();

  class MockMO {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe() {}
    disconnect() {}
  }

  const sandbox = {
    location: { hostname: "gemini.google.com" },
    localStorage: { getItem: (k) => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
    performance: { now: () => 1000 },
    Date,
    Math,
    Set,
    Map,
    WeakMap,
    WeakSet,
    MutationObserver: MockMO,
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestIdleCallback: (fn) => fn(),
    document: {
      documentElement: html,
      readyState: "complete",
      querySelector: (s) => html.querySelector(s),
      querySelectorAll: (s) => html.querySelectorAll(s),
      addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
    },
    addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readExt("clean.js"), sandbox);

  // Nav assertions
  assert(!isHidden(newChatRow), "New Chat must be protected");
  assert(!isHidden(settingsRow), "Settings must be protected");
  assert(!isHidden(convNamedCode), "Conversation named 'Code' (/app/...) must be protected");
  assert(!isHidden(projectNamedActivity), "Project named 'Activité' (/project/...) must be protected");
  assert(isHidden(myStuffRow), "Mes contenus must be hidden");
  assert(isHidden(gemsRow), "Gems must be hidden");
  assert(isHidden(locFooter), "Location footer must be hidden");

  // Header & disclaimer assertions
  assert(isHidden(upsellHost), "Header upsell must be hidden");
  assert(isHidden(appsWrap), "Google Apps 9-dots (#gbwa) must be hidden");
  assert(!isHidden(accountLink), "Google Account avatar/link must be protected");
  assert(isHidden(disclaimerDiv), "Disclaimer sibling must be hidden");

  // Settings menu whitelist via live MutationObserver delivery
  const keepTheme = el("gem-menu-item", { "data-test-id": "desktop-theme-menu-button" }, [], "Thème");
  const keepCtx = el("gem-menu-item", { "data-test-id": "personal-context-button" }, [], "Contexte personnel");
  const dropHelp = el("gem-menu-item", {}, [], "Aide");
  const dropFeedback = el("gem-menu-item", {}, [], "Envoyer des commentaires");
  const divider = el("mat-divider");
  const settingsPanel = el("gem-menu", {}, [], keepTheme, keepCtx, divider, dropHelp, dropFeedback);
  overlay.appendChild(settingsPanel);

  observers[0].cb([{ type: "childList", target: overlay, addedNodes: [settingsPanel] }]);
  assert(!isHidden(keepTheme), "Settings: Thème must stay visible");
  assert(!isHidden(keepCtx), "Settings: Contexte personnel must stay visible");
  assert(isHidden(dropHelp), "Settings: Aide must be hidden");
  assert(isHidden(dropFeedback), "Settings: Envoyer des commentaires must be hidden");
  assert(isHidden(divider), "Settings: mat-divider must be hidden");

  // Ctrl+Shift+U toggles raw UI
  let prevented = false;
  listeners.keydown[0]({ ctrlKey: true, shiftKey: true, altKey: false, key: "U", preventDefault: () => { prevented = true; } });
  assert(prevented);
  assert(html.classList.contains("gl-raw-ui"));
  assert.strictEqual(storage.get("gl_raw_ui"), "1");
});

console.log(`All ${passed} extension tests passed.`);
