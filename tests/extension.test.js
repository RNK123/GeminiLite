#!/usr/bin/env node
"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT_DIR = path.resolve(__dirname, "..");
const EXT_DIR = path.join(ROOT_DIR, "extension");
const readExt = (name) => fs.readFileSync(path.join(EXT_DIR, name), "utf8");
const readRoot = (name) => fs.readFileSync(path.join(ROOT_DIR, name), "utf8");

const testQueue = [];
function test(name, fn) {
  testQueue.push({ name, fn });
}

console.log("Running GeminiLite extension test suite...");

// ============================================================================
// 1. manifest.json & rules.json integrity
// ============================================================================
test("manifest.json: valid MV3, deterministic key, background worker, expected content scripts", () => {
  const m = JSON.parse(readExt("manifest.json"));
  assert.strictEqual(m.manifest_version, 3);
  assert.strictEqual(typeof m.key, "string", "must define static SPKI key");
  const der = Buffer.from(m.key, "base64");
  const hash = crypto.createHash("sha256").update(der).digest();
  const computedId = [...hash.subarray(0, 16)]
    .map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15)))
    .join("");
  const nativeHostRs = readRoot("src/native_host.rs");
  const idMatch = /pub const EXTENSION_ID:\s*&str\s*=\s*"([a-p]{32})"/.exec(nativeHostRs);
  assert(idMatch, "src/native_host.rs must define EXTENSION_ID");
  assert.strictEqual(computedId, idMatch[1], "manifest key must match EXTENSION_ID in src/native_host.rs");

  assert.strictEqual(m.version, "3.9.0");
  assert.deepStrictEqual(m.background, { service_worker: "background.js" });
  assert.deepStrictEqual(m.permissions, ["declarativeNetRequest", "nativeMessaging", "tabs"]);
  assert.strictEqual(m.declarative_net_request.rule_resources.length, 1);
  assert.strictEqual(m.declarative_net_request.rule_resources[0].path, "rules.json");
  assert.strictEqual(m.content_scripts.length, 1, "all content scripts must run in a single isolated-world entry (anti-1211)");
  assert.strictEqual(m.content_scripts.some((cs) => cs.world === "MAIN"), false, "MAIN world scripts are forbidden (anti-1211)");
  assert.deepStrictEqual(m.content_scripts[0].css, ["clean.css"]);
  assert.deepStrictEqual(m.content_scripts[0].js, ["perf.js", "clean-rules.js", "clean.js", "links.js"]);
  assert.strictEqual(m.content_scripts[0].run_at, "document_start");
});

// Per-file line budgets for extension/*.js. Each entry is the file's current size
// plus deliberate headroom, so a normal bugfix never trips the guard. The goal is to
// catch a file ballooning into an unmaintainable monolith, not to fail a fix that
// happens to land on a round number.
//
// When a file genuinely needs more room, raise its budget in the SAME commit that
// grows it, and say why in the commit message. Never raise it just to unblock CI.
const EXT_LINE_BUDGET = {
  "perf.js": 100,
  "links.js": 200,
  "background.js": 250,
  "clean-rules.js": 650,
  "clean.js": 900,
  "clean.css": 460,
};

test("extension modularity: every extension JS file stays within its line budget", () => {
  const jsFiles = fs.readdirSync(EXT_DIR).filter((f) => f.endsWith(".js"));
  assert(jsFiles.includes("clean-rules.js") && jsFiles.includes("clean.js"));
  for (const f of jsFiles) {
    const budget = EXT_LINE_BUDGET[f];
    assert(budget, `extension/${f} has no entry in EXT_LINE_BUDGET; add one with deliberate headroom`);
    // Count real lines: a trailing newline would otherwise add a phantom empty line.
    const lines = readExt(f).replace(/\n$/, "").split("\n").length;
    assert(
      lines <= budget,
      `extension/${f} has ${lines} lines, over its ${budget}-line budget. ` +
        `Split the file into a new module, or raise the budget in the same commit with a stated reason.`,
    );
  }
  const cssLines = readExt("clean.css").replace(/\n$/, "").split("\n").length;
  assert(
    cssLines <= EXT_LINE_BUDGET["clean.css"],
    `extension/clean.css has ${cssLines} lines, over its ${EXT_LINE_BUDGET["clean.css"]}-line budget. ` +
      `Split the file into a new module, or raise the budget in the same commit with a stated reason.`,
  );
  // Guard against a budget being quietly inflated to a meaningless number.
  for (const [f, budget] of Object.entries(EXT_LINE_BUDGET)) {
    assert(budget <= 1200, `extension/${f} budget ${budget} exceeds the 1200-line hard ceiling`);
  }
});

test("manifest.json & Makefile EXT_FILES: 100% synced with extension/ directory", () => {
  const m = JSON.parse(readExt("manifest.json"));
  const makefile = readRoot("Makefile");
  const match = /^EXT_FILES\s*=\s*(.+)$/m.exec(makefile);
  assert(match, "Makefile must define EXT_FILES");
  const makeFiles = match[1].trim().split(/\s+/);
  assert.strictEqual(new Set(makeFiles).size, makeFiles.length, "EXT_FILES must have no duplicates");

  // Every file referenced in manifest.json must exist on disk and be listed in Makefile EXT_FILES
  const manifestReferenced = new Set(["manifest.json"]);
  if (m.background && m.background.service_worker) manifestReferenced.add(m.background.service_worker);
  for (const res of m.declarative_net_request.rule_resources) manifestReferenced.add(res.path);
  for (const cs of m.content_scripts) {
    for (const f of cs.js || []) manifestReferenced.add(f);
    for (const f of cs.css || []) manifestReferenced.add(f);
  }

  for (const f of manifestReferenced) {
    assert(fs.existsSync(path.join(EXT_DIR, f)), `manifest file missing on disk: ${f}`);
    assert(makeFiles.includes(f), `Makefile EXT_FILES missing manifest file: ${f}`);
  }

  // Every file in EXT_FILES must exist on disk, and no orphan source files in extension/
  const diskFiles = fs
    .readdirSync(EXT_DIR)
    .filter((f) => /\.(json|js|css)$/.test(f))
    .sort();
  assert.deepStrictEqual([...makeFiles].sort(), diskFiles, "Makefile EXT_FILES must match extension/ files");
});

test("rules.json: valid DNR rules, unique IDs, third-party ad domains only, first-party Google RPCs never blocked", () => {
  const rules = JSON.parse(readExt("rules.json"));
  assert(Array.isArray(rules) && rules.length === 10, "expected 10 sequential DNR rules");

  const ids = new Set();
  rules.forEach((r, idx) => {
    assert.strictEqual(r.id, idx + 1, `expected sequential rule id ${idx + 1}, got ${r.id}`);
    ids.add(r.id);
    assert.strictEqual(r.action.type, "block");
    assert.deepStrictEqual(r.condition.initiatorDomains, ["gemini.google.com"]);
    assert.deepStrictEqual(r.condition.excludedResourceTypes, ["main_frame"]);
    assert(
      typeof r.condition.urlFilter === "string" || Array.isArray(r.condition.requestDomains),
      `rule ${r.id} missing urlFilter or requestDomains`
    );
  });

  const domainRule = rules.find((r) => Array.isArray(r.condition.requestDomains));
  assert(domainRule, "expected consolidated requestDomains rule");
  const expectedDomains = [
    "google-analytics.com",
    "analytics.google.com",
    "googletagmanager.com",
    "googletagservices.com",
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "adservice.google.com",
    "hats.google.com",
    "fundingchoicesmessages.google.com",
  ];
  assert.deepStrictEqual(domainRule.condition.requestDomains, expectedDomains);
  for (const neverBlock of [
    "www.gstatic.com",
    "gstatic.com",
    "fonts.gstatic.com",
    "waa-pa.clients6.google.com",
    "jnn-pa.googleapis.com",
    "signaler-pa.clients6.google.com",
    "scone-pa.clients6.google.com",
    "ogads-pa.clients6.google.com",
    "clientmetrics-pa.googleapis.com",
    "accounts.google.com",
    "ogs.google.com",
    "play.google.com",
    "play.googleapis.com",
  ]) {
    assert(!domainRule.condition.requestDomains.includes(neverBlock), `must never block ${neverBlock}`);
  }

  const urlFilters = rules.map((r) => r.condition.urlFilter).filter(Boolean);
  for (const required of [
    "||google.com/pagead/",
    "||google.com/ccm/collect",
    "||www.google.com/tools/feedback/",
    "||support.google.com/inapp/",
    "||www.google.com/insights/consumersurveys/",
  ]) {
    assert(urlFilters.includes(required), `missing urlFilter ${required}`);
  }
  for (const critical of [
    "gen_204",
    "generate_204",
    "waa-pa",
    "jnn-pa",
    "signaler-pa",
    "scone-pa",
    "BardChatUi",
    "StreamGenerate",
    "accounts.google.com",
    "play.google.com",
  ]) {
    assert(!urlFilters.some((u) => u.includes(critical)), `${critical} must never be blocked by DNR`);
  }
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
  assert(css.includes("zero-state-takeover-collage"));
  assert(css.includes("content-visibility: auto"));
  assert(css.includes(":not(.mcp-pseudo-fullscreen-active-turn)"));
  assert(!css.includes("will-change: opacity"));
  assert(css.includes("button.back-to-bottom-fab"), "clean.css must scope back-to-bottom-fab border to button, not host wrapper");
  assert(!/&\s+\.back-to-bottom-fab\b/.test(css), "bare .back-to-bottom-fab draws a square border on the opaque host wrapper");
  assert(css.includes(".initial-input-area-container"), "clean.css must flatten SSR .initial-input-area-container");
  assert(
    css.includes("&.gl-input-ready .initial-input-area"),
    "clean.css must collapse SSR .initial-input-area only once input is marked gl-input-ready"
  );
  assert(!css.includes(":has("), "clean.css must not use :has() (gl-input-ready class replaces it; avoids startup style-recalc cost)");
  assert(
    css.includes("input-area-v2:not(.gl-input-ready)"),
    "clean.css must hide unhydrated empty input-area-v2 to prevent startup border glitch"
  );
  assert(css.includes("input-area-v2.gl-input-ready"), "clean.css must style hydrated input-area-v2.gl-input-ready");
  assert(css.includes("scroll-behavior: auto !important;"), "clean.css must disable smooth scroll lag during streaming");
  const streamingIdx = css.indexOf("& model-response, & response-container, & message-content");
  assert(streamingIdx !== -1, "clean.css must target streaming response containers");
  const streamingEnd = css.indexOf("}", streamingIdx);
  assert(streamingEnd !== -1, "clean.css streaming container block must be well-formed");
  const streamingBlock = css.slice(streamingIdx, streamingEnd + 1);
  assert(streamingBlock.includes("& input-area-v2,"), "clean.css must disable transitions on input-area-v2 so gl-input-ready reveals synchronously");
  assert(streamingBlock.includes("& .top-section-container, & .greeting-container,"), "clean.css must disable greeting translate/entry animations to prevent initial vertical shift");
  assert(streamingBlock.includes("transition: none !important;"), "clean.css streaming containers must use transition: none !important (not 1ms)");
  assert(streamingBlock.includes("animation: none !important;"), "clean.css streaming containers must use animation: none !important (not 1ms)");
  assert(css.includes('[data-test-id="overflow-side-nav-entry-button"]'), "clean.css must hide empty Plus sidenav overflow button");
  assert(css.includes('[data-test-id="overflow-popover-menu"]') && css.includes("#p42-overflow-menu"), "clean.css must hide empty overflow popover menu");
  assert(css.includes("& model-thoughts .animated-content"), "clean.css must strip reveal masks on model thoughts");
  assert(css.includes("contain-intrinsic-size: auto 40px;"), "clean.css must virtualize offscreen sidebar items");
  assert(css.includes('bard-sidenav [data-test-id="conversation"]'), "clean.css must target explicit sidebar conversation selector");
  assert(css.includes("contain: layout style paint;"), "clean.css must apply paint containment to clipped containers");
  assert(css.includes(".mat-mdc-card") && css.includes(".ec-hover-card"), "clean.css must strip redundant card/tooltip shadows");
  assert(css.includes(".mat-mdc-menu-panel, & .cdk-overlay-pane, & bard-sidenav, & .chat-container, & infinite-scroller"), "clean.css must demote idle GPU layers");
});

// ============================================================================
// 3. perf.js: zero MAIN-world native API tampering (anti-1211) & gl-raw-ui boot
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
  const origBeacon = () => true;
  const origFetch = () => Promise.resolve({ status: 200 });
  const evalMedia = (q) => {
    const s = String(q).trim();
    if (s.startsWith("not ")) return !evalMedia(s.slice(4));
    if (s.includes(",")) return s.split(",").some((part) => evalMedia(part));
    if (s.includes(" and ")) return s.split(" and ").every((part) => evalMedia(part));
    if (s === "all") return true;
    if (s.includes("display-mode: standalone") || s.includes("display-mode: minimal-ui")) return true;
    if (s.includes("display-mode: browser")) return false;
    if (s.includes("min-width: 0px")) return true;
    if (s.includes("min-width: 1000000px")) return false;
    if (s.includes("prefers-color-scheme: dark")) return true;
    return false;
  };
  class FakeMQL {
    constructor(q) {
      this.media = String(q);
      this._matches = evalMedia(q);
      this.listeners = [];
    }
    get matches() { return this._matches; }
    addEventListener(ev, fn) { this.listeners.push({ ev, fn }); }
  }
  const origMatchMedia = (q) => new FakeMQL(q);
  const origOpen = () => ({ mockWindow: true });

  class FakeXHR {
    open() {}
    send() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    getAllResponseHeaders() { return ""; }
    abort() {}
  }
  const origXhrOpen = FakeXHR.prototype.open;
  const origXhrSend = FakeXHR.prototype.send;

  class FakeImg {}
  const origImgSet = function (v) { this._src = v; };
  Object.defineProperty(FakeImg.prototype, "src", {
    configurable: true,
    enumerable: true,
    get() { return this._src || ""; },
    set: origImgSet,
  });

  class FakePO { static get supportedEntryTypes() { return ["paint", "resource"]; } }
  class FakeRO {}
  class FakeBarProp {
    constructor(visible) { this._v = visible; }
    get visible() { return this._v; }
  }

  const perfObj = {
    bufferSizes: [],
    cleared: 0,
    setResourceTimingBufferSize(n) { this.bufferSizes.push(n); },
    clearResourceTimings() { this.cleared++; },
  };

  const sandbox = {
    location: { hostname: "gemini.google.com", href: "https://gemini.google.com/app" },
    localStorage: { getItem: (k) => (k === "gl_raw_ui" && rawAtBoot ? "1" : "0") },
    document: { documentElement: docEl },
    navigator: { sendBeacon: origBeacon },
    fetch: origFetch,
    matchMedia: origMatchMedia,
    open: origOpen,
    XMLHttpRequest: FakeXHR,
    HTMLImageElement: FakeImg,
    PerformanceObserver: FakePO,
    ReportingObserver: FakeRO,
    BarProp: FakeBarProp,
    locationbar: new FakeBarProp(false),
    menubar: new FakeBarProp(false),
    personalbar: new FakeBarProp(false),
    statusbar: new FakeBarProp(false),
    toolbar: new FakeBarProp(false),
    performance: perfObj,
    Set,
    Symbol,
    Object,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readExt("perf.js"), sandbox);

  return {
    sandbox,
    docEl,
    FakeMQL,
    FakeBarProp,
    originals: {
      origBeacon,
      origFetch,
      origMatchMedia,
      origOpen,
      origXhrOpen,
      origXhrSend,
      origImgSet,
      FakePO,
      FakeRO,
    },
  };
}

test("perf.js: preserves 100% of native APIs including matchMedia and BarProp (anti-1211)", () => {
  const origBarVisibleGet = Object.getOwnPropertyDescriptor(
    createPerfEnv(false).FakeBarProp.prototype,
    "visible"
  ).get;
  const env = createPerfEnv(false);
  const { sandbox, docEl, FakeBarProp, originals } = env;

  assert(!docEl.classList.contains("gl-raw-ui"));
  assert.strictEqual(sandbox.fetch, originals.origFetch, "window.fetch must stay native");
  assert.strictEqual(sandbox.navigator.sendBeacon, originals.origBeacon, "navigator.sendBeacon must stay native");
  assert.strictEqual(sandbox.matchMedia, originals.origMatchMedia, "window.matchMedia must stay 100% native (anti-1211)");
  assert.strictEqual(sandbox.XMLHttpRequest.prototype.open, originals.origXhrOpen, "XHR.open must stay native");
  assert.strictEqual(sandbox.XMLHttpRequest.prototype.send, originals.origXhrSend, "XHR.send must stay native");
  assert.strictEqual(
    Object.getOwnPropertyDescriptor(sandbox.HTMLImageElement.prototype, "src").set,
    originals.origImgSet,
    "HTMLImageElement.prototype.src must stay native"
  );
  assert.strictEqual(sandbox.PerformanceObserver, originals.FakePO, "PerformanceObserver must stay native");
  assert.strictEqual(sandbox.ReportingObserver, originals.FakeRO, "ReportingObserver must stay native");
  assert.strictEqual(sandbox.performance.bufferSizes.length, 0, "ResourceTiming buffer must not be wiped");
  assert.strictEqual(sandbox.performance.cleared, 0, "ResourceTimings must not be cleared");
  assert.strictEqual(sandbox.open, originals.origOpen, "window.open must stay native");
  assert.strictEqual(typeof origBarVisibleGet, "function");

  // BarProp instances and prototype must NOT be monkey-patched (anti-1211 BotGuard/WAA integrity)
  for (const name of ["locationbar", "menubar", "personalbar", "statusbar", "toolbar"]) {
    assert(sandbox[name] instanceof FakeBarProp, `${name} must remain a BarProp instance`);
    assert.strictEqual(sandbox[name].visible, false, `${name}.visible must not be spoofed in JS`);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(sandbox[name], "visible"), false);
  }

  const sym = Symbol.for("primes-tracing");
  const bridge = { ok: 1 };
  sandbox[sym] = bridge;
  assert.strictEqual(sandbox[sym], bridge, "primes-tracing symbol must not be hijacked");
});

test("perf.js: syncs gl-raw-ui at boot on gemini.google.com and is a no-op elsewhere", () => {
  const rawEnv = createPerfEnv(true);
  assert(rawEnv.docEl.classList.contains("gl-raw-ui"), "gl-raw-ui must be synced at document_start");

  let added = false;
  const origOtherMM = () => ({ matches: true });
  const otherBar = { visible: false };
  const otherSandbox = {
    location: { hostname: "example.com", href: "https://example.com/" },
    localStorage: { getItem: () => "1" },
    document: { documentElement: { classList: { add: () => { added = true; } } } },
    matchMedia: origOtherMM,
    locationbar: otherBar,
  };
  otherSandbox.window = otherSandbox;
  otherSandbox.globalThis = otherSandbox;
  vm.createContext(otherSandbox);
  vm.runInContext(readExt("perf.js"), otherSandbox);
  assert.strictEqual(added, false, "perf.js must be a complete no-op off gemini.google.com");
  assert.strictEqual(otherSandbox.matchMedia, origOtherMM, "matchMedia must stay untouched off gemini.google.com");
  assert.strictEqual(otherSandbox.locationbar.visible, false, "BarProp must stay untouched off gemini.google.com");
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
  removeChild(child) {
    if (child.previousSibling) child.previousSibling.nextSibling = child.nextSibling;
    else this.firstChild = child.nextSibling;
    if (child.nextSibling) child.nextSibling.previousSibling = child.previousSibling;
    else this.lastChild = child.previousSibling;
    child.parentElement = null;
    child.previousSibling = null;
    child.nextSibling = null;
    const markDisconnected = (n) => {
      if (n.nodeType === 1) n.isConnected = false;
      for (let c = n.firstChild; c; c = c.nextSibling) markDisconnected(c);
    };
    markDisconnected(child);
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

const CLEAN_SCRIPTS = JSON.parse(readExt("manifest.json")).content_scripts[0].js;

function createCleanEnv(html, opts = {}) {
  const {
    hostname = "gemini.google.com",
    rawAtBoot = false,
    readyState = "complete",
    initialNow = 1000,
    runIdleImmediately = true,
  } = opts;

  const observers = [];
  const listeners = {};
  const storage = new Map();
  if (rawAtBoot) storage.set("gl_raw_ui", "1");

  let clock = initialNow;
  let nextTimerId = 1;
  const timers = new Map();
  const idleCallbacks = [];

  class MockMO {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      observers.push(this);
    }
    observe(target, config) { this.observed.push({ target, config }); }
    disconnect() { this.disconnected = true; }
  }

  const sandbox = {
    location: { hostname },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    performance: { now: () => clock },
    Date,
    Math,
    Object,
    Set,
    Map,
    WeakMap,
    WeakSet,
    MutationObserver: MockMO,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    requestIdleCallback: (fn) => {
      if (runIdleImmediately) fn();
      else idleCallbacks.push(fn);
    },
    document: {
      documentElement: html,
      readyState,
      querySelector: (s) => html.querySelector(s),
      querySelectorAll: (s) => html.querySelectorAll(s),
      addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
    },
    addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const script of CLEAN_SCRIPTS) {
    vm.runInContext(readExt(script), sandbox);
  }

  const flushTimers = () => {
    const entries = Array.from(timers.entries());
    timers.clear();
    for (const [, t] of entries) t.fn();
  };

  return {
    sandbox,
    observers,
    listeners,
    storage,
    timers,
    idleCallbacks,
    setNow: (t) => { clock = t; },
    flushTimers,
  };
}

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

  const { sandbox, observers, listeners, storage } = createCleanEnv(html);

  // Ephemeral module bridge must be deleted after load (zero global leak)
  assert.strictEqual(sandbox.__glClean, undefined, "__glClean bridge must be removed after boot");
  assert.strictEqual(Object.prototype.hasOwnProperty.call(sandbox, "__glClean"), false);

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

test("clean.js: nav heuristics (always-hide tags, icons, external hrefs, meta, location climbing) & host guard", () => {
  // Non-Gemini hostname exits early without attaching observers or touching DOM
  const foreignHtml = el("html", {}, [], el("body", {}, [], el("bard-sidenav", {}, [], el("my-stuff-side-nav-entry-button"))));
  const foreign = createCleanEnv(foreignHtml, { hostname: "docs.google.com" });
  assert.strictEqual(foreign.observers.length, 0);
  assert.strictEqual(foreign.sandbox.__glClean, undefined);
  assert(!isHidden(foreignHtml.querySelector("my-stuff-side-nav-entry-button")));

  // Comprehensive nav item cases
  const html = el("html");
  const body = el("body");
  html.appendChild(body);

  const alwaysHideTag = el("my-stuff-side-nav-entry-button", {}, [], el("button", {}, [], "Anything"));
  const hideByIcon = el("gem-nav-list-item", {}, [],
    el("button", {}, [], el("mat-icon", {}, ["material-icons"], "science"), el("span", {}, [], "Preview"))
  );
  const protectByIcon = el("gem-nav-list-item", {}, [],
    el("button", {}, [], el("mat-icon", { fonticon: "search" }), el("span", {}, [], "Labs"))
  );
  const hideByExtHref = el("gem-nav-list-item", {}, [],
    el("a", { href: "https://myactivity.google.com/product/gemini" }, [], "History")
  );
  const hideByMeta = el("gem-nav-list-item", {}, [],
    el("button", { mattooltip: "Explore Google Labs" }, [], "Try")
  );
  const hideByTestId = el("gem-nav-list-item", {}, [],
    el("button", { "data-test-id": "help-and-support-button" }, [], "Info")
  );
  const protectByTestId = el("gem-nav-list-item", { "data-test-id": "projects-side-nav-entry-button" }, [],
    el("a", { href: "/labs" }, [], "Gems")
  );
  const protectNotebookRoute = el("gem-nav-list-item", {}, [],
    el("a", { href: "/notebook/nb_98765" }, [], "Images")
  );
  const protectGemRoute = el("gem-nav-list-item", {}, [],
    el("a", { href: "/gem/custom1234" }, [], "Code")
  );

  // Location button inside nested divs next to conversations-list must stop before swallowing conversations
  const convList = el("conversations-list", {}, [], el("a", { href: "/app/chat1234" }, [], "My Chat"));
  const locInnerBox = el("div", {}, [], el("span", {}, [], "Paris, France"), el("button", {}, [], "Update location"));
  const locOuterStop = el("div", {}, [], convList, locInnerBox);

  const sidenav = el("bard-sidenav", {}, [],
    alwaysHideTag, hideByIcon, protectByIcon, hideByExtHref, hideByMeta,
    hideByTestId, protectByTestId, protectNotebookRoute, protectGemRoute, locOuterStop
  );
  body.appendChild(sidenav);

  createCleanEnv(html);

  assert(isHidden(alwaysHideTag), "ALWAYS_HIDE_NAV_TAGS must be hidden");
  assert(isHidden(hideByIcon), "HIDE_ICONS (science) must hide row");
  assert(!isHidden(protectByIcon), "PROTECT_ICONS (search) must override hide label");
  assert(isHidden(hideByExtHref), "myactivity.google.com href must hide row");
  assert(isHidden(hideByMeta), "mattooltip matching HIDE_META_RE must hide row");
  assert(isHidden(hideByTestId), "HIDE_TESTID_RE must hide row");
  assert(!isHidden(protectByTestId), "PROTECT_TESTIDS must always be protected");
  assert(!isHidden(protectNotebookRoute), "/notebook/<id> route must be protected");
  assert(!isHidden(protectGemRoute), "/gem/<id> route must be protected");
  assert(isHidden(locInnerBox), "Location box div must be hidden");
  assert(!isHidden(locOuterStop), "Location climbing must stop before conversations-list");
  assert(!isHidden(convList), "conversations-list must never be hidden");
});

test("clean.js: header Google Apps host guard, submenu preservation & non-settings menus", () => {
  const html = el("html");
  const body = el("body");
  html.appendChild(body);

  // 1. #gbwa that unexpectedly wraps an account img must only hide the button, not #gbwa
  const appsBtnInSharedGbwa = el("a", { "aria-label": "Google Apps" });
  const sharedGbwa = el("div", { id: "gbwa" }, [], appsBtnInSharedGbwa, el("img", { src: "https://lh3.googleusercontent.com/avatar" }));

  // 2. Non-#gbwa structural wrapper next to account widget hides wrapper, leaves account untouched
  const appsBtnStructural = el("a", { "aria-label": "Google Apps" });
  const appsStructuralWrap = el("div", {}, [], el("div", {}, [], appsBtnStructural));
  const accountWidget = el("div", {}, [], el("a", { href: "https://accounts.google.com", "aria-label": "Google Account" }, [], "Upgrade"));
  const header = el("header", {}, [], sharedGbwa, el("div", {}, [], appsStructuralWrap, accountWidget));

  // 3. Settings menu with nested Theme submenu: submenu items must NOT be hidden!
  const subDark = el("button", { role: "menuitem" }, [], "Sombre");
  const subLight = el("button", { role: "menuitem" }, [], "Clair");
  const themeSubmenu = el("div", {}, ["submenu-container"], subDark, subLight);
  const themeItem = el("gem-menu-item", {}, [], "Thème", themeSubmenu);
  const limitsItem = el("gem-menu-item", {}, [], "Limites d'utilisation");
  const shortcutsItem = el("gem-menu-item", {}, [], "Raccourcis clavier");
  const settingsMenu = el("gem-menu", {}, [], themeItem, limitsItem, shortcutsItem);

  // 4. Non-settings conversation context menu: keep Pin/Rename/Delete + divider, hide only Activité
  const pinItem = el("button", { role: "menuitem" }, [], "Épingler");
  const delItem = el("button", { role: "menuitem" }, [], "Supprimer");
  const actItem = el("button", { role: "menuitem" }, [], "Activité");
  const ctxDivider = el("hr");
  const convMenu = el("div", { role: "menu" }, [], pinItem, delItem, ctxDivider, actItem);

  const overlay = el("div", {}, ["cdk-overlay-container"], settingsMenu, convMenu);
  body.appendChild(header);
  body.appendChild(overlay);

  createCleanEnv(html);

  assert(isHidden(appsBtnInSharedGbwa), "Apps button inside guarded #gbwa must be hidden");
  assert(!isHidden(sharedGbwa), "#gbwa containing account guard img must NOT be hidden");
  assert(isHidden(appsStructuralWrap), "Structural Apps wrapper sibling of account widget must be hidden");
  assert(!isHidden(accountWidget), "Account widget must remain visible");

  assert(!isHidden(themeItem), "Settings: Thème kept");
  assert(!isHidden(limitsItem), "Settings: Limites d'utilisation kept");
  assert(isHidden(shortcutsItem), "Settings: Raccourcis clavier hidden");
  assert(!isHidden(subDark) && !isHidden(subLight), "Nested submenu options must remain untouched");

  assert(!isHidden(pinItem) && !isHidden(delItem), "Non-settings menu actions must stay visible");
  assert(!isHidden(ctxDivider), "Non-settings menu dividers must stay visible");
  assert(isHidden(actItem), "Non-settings menu 'Activité' must be hidden");
});

test("clean.js & clean.css: narrow/mobile viewport sidebar clutter & mobile settings bottom sheet", () => {
  const css = readExt("clean.css");
  for (const sel of [
    "desktop-get-app-button",
    ".mavatar-signed-in-get-app-button-container",
    ".mavatar-get-app-button",
    ".mavatar-get-app-icon-button",
    ".mavatar-download-button",
    '[data-test-id="get-app-button"]',
    '[data-test-id="mobile-tool-upgrade-banner"]',
    '.mobile-controls > :not(sidenav-mavatar-footer)'
  ]) {
    assert(css.includes(sel), `clean.css must hide narrow/mobile clutter selector: ${sel}`);
  }

  const html = el("html");
  const body = el("body");
  html.appendChild(body);

  // Narrow/mobile sidebar footer (mavatar) with Settings gear (keep) + Télécharger l'appli (hide)
  const settingsGear = el("gem-icon-button", { "aria-label": "Paramètres" }, ["mavatar-settings-button"],
    el("button", {}, [], el("mat-icon", { fonticon: "settings" }))
  );
  const footerRow = el("div", {}, ["mavatar-footer-row"],
    el("div", {}, ["mavatar-user-info"], "Eren"),
    el("div", {}, ["mavatar-settings-button-wrapper"], settingsGear)
  );
  const getAppBtn = el("gem-button", {}, ["gds-body-m", "mavatar-get-app-button"],
    el("button", {}, [], el("mat-icon", { fonticon: "download" }), "Télécharger l'appli")
  );
  const getAppContainer = el("div", {}, ["mavatar-signed-in-get-app-button-container"], getAppBtn);
  const downloadIconBtn = el("gem-icon-button", { "aria-label": "Appli Gemini" }, ["mavatar-download-button"],
    el("button", {}, [], el("mat-icon", { fonticon: "download" }))
  );
  const desktopGetApp = el("desktop-get-app-button", { "data-test-id": "get-app-button" }, [],
    el("button", {}, [], "Get app")
  );

  // Narrow/mobile signed-out & overflow nav items
  const mobileAbout = el("gem-nav-list-item", { "data-test-id": "mobile-open-about-gemini" }, ["is-mobile"],
    el("button", {}, [], "À propos de Gemini")
  );
  const mobileBiz = el("gem-nav-list-item", { "data-test-id": "mobile-open-for-business" }, ["is-mobile"],
    el("button", {}, [], "Pour les entreprises")
  );
  const mobileSubs = el("gem-nav-list-item", { "data-test-id": "mobile-open-subscriptions" }, ["is-mobile"],
    el("button", {}, [], "Abonnements")
  );
  const mobileOpenApp = el("gem-nav-list-item", { "data-test-id": "mobile-open-gemini-app" }, ["is-mobile"],
    el("button", {}, [], "Télécharger l'appli Gemini")
  );
  const mobileSettings = el("gem-nav-list-item", { "data-test-id": "mobile-open-settings" }, ["is-mobile"],
    el("button", {}, [], "Paramètres")
  );

  const sidenav = el("side-navigation-v2", {}, ["enable-mweb-nav-improvements"],
    mobileAbout, mobileBiz, mobileSubs, mobileOpenApp, mobileSettings,
    footerRow, getAppContainer, downloadIconBtn, desktopGetApp
  );

  // Mobile settings bottom sheet (mat-bottom-sheet-container / .mobile-settings-and-help-menu)
  const mobCtx = el("mat-list-item", { "data-test-id": "mobile-personal-context-button" }, ["mat-mdc-list-item"], "Contexte personnel");
  const mobUsage = el("mat-list-item", { "data-test-id": "mobile-usage-metrics-button" }, ["mat-mdc-list-item"], "Limites d'utilisation");
  const mobSub = el("mat-list-item", { "data-test-id": "mobile-manage-subscription-button" }, ["mat-mdc-list-item"], "Gérer l'abonnement");
  const mobActivity = el("mat-list-item", { "data-test-id": "mobile-bard-activity-control" }, ["mat-mdc-list-item"], "Activité");
  const mobFeedback = el("mat-list-item", { "data-test-id": "mobile-send-feedback-button" }, ["mat-mdc-list-item"], "Envoyer des commentaires");
  const mobDivider = el("mat-divider");
  const themeDarkOpt = el("div", { role: "option", "data-test-id": "mobile-theme-dark" }, [], "Sombre");
  const themeListbox = el("div", { role: "listbox" }, ["mobile-settings-and-help-menu"], themeDarkOpt);
  const bottomSheet = el("mat-bottom-sheet-container", {}, [],
    el("div", {}, ["mobile-settings-and-help-menu"], mobCtx, mobUsage, mobSub, mobDivider, mobActivity, mobFeedback),
    themeListbox
  );

  const overlay = el("div", {}, ["cdk-overlay-container"], bottomSheet);
  body.appendChild(sidenav);
  body.appendChild(overlay);

  createCleanEnv(html);

  assert(isHidden(getAppContainer), "mavatar-signed-in-get-app-button-container ('Télécharger l'appli') must be hidden");
  assert(isHidden(downloadIconBtn), "mavatar-download-button must be hidden");
  assert(isHidden(desktopGetApp), "desktop-get-app-button must be hidden");
  assert(isHidden(mobileAbout), "mobile-open-about-gemini must be hidden");
  assert(isHidden(mobileBiz), "mobile-open-for-business must be hidden");
  assert(isHidden(mobileSubs), "mobile-open-subscriptions must be hidden");
  assert(isHidden(mobileOpenApp), "mobile-open-gemini-app must be hidden");
  assert(!isHidden(mobileSettings), "mobile-open-settings must stay visible");
  assert(!isHidden(footerRow), "mavatar-footer-row must stay visible");
  assert(!isHidden(settingsGear), "mavatar-settings-button gear must stay visible");

  assert(!isHidden(mobCtx), "Mobile settings: Contexte personnel kept");
  assert(!isHidden(mobUsage), "Mobile settings: Limites d'utilisation kept");
  assert(!isHidden(mobSub), "Mobile settings: Gérer l'abonnement kept");
  assert(!isHidden(themeDarkOpt), "Mobile settings: Theme listbox option kept");
  assert(isHidden(mobActivity), "Mobile settings: Activité hidden");
  assert(isHidden(mobFeedback), "Mobile settings: Envoyer des commentaires hidden");
  assert(isHidden(mobDivider), "Mobile settings: divider hidden");
});

test("clean.js: disclaimer guards, skip subtrees, sidebar transition deferral & live mutations", () => {
  const html = el("html");
  const body = el("body");
  html.appendChild(body);

  const toggleBtn = el("chat-app-side-nav-menu-button", {}, [], el("button", { "aria-label": "Menu principal" }));
  const sidenav = el("bard-sidenav", {}, [], toggleBtn);
  const header = el("header", {}, []);

  // Model response containing disclaimer text must NEVER be hidden
  const modelRespWrap = el("div", {}, [], el("model-response", {}, [], "Gemini can make mistakes."));
  const explicitDisclaimer = el("hallucination-disclaimer", {}, [], "Disclaimer");
  const inputArea = el("input-area-v2", {}, [], el("rich-textarea", { contenteditable: "true" }));
  const inputContainer = el("input-container", {}, [], modelRespWrap, inputArea, explicitDisclaimer);

  const overlay = el("div", {}, ["cdk-overlay-container"]);
  body.appendChild(el("chat-app", {}, [], sidenav, header, inputContainer));
  body.appendChild(overlay);

  const env = createCleanEnv(html, { initialNow: 1000, runIdleImmediately: false });
  const mainObs = env.observers[0];

  assert(isHidden(explicitDisclaimer), "Explicit <hallucination-disclaimer> must be hidden");
  assert(!isHidden(modelRespWrap), "Container holding <model-response> must never be hidden");

  // Auth/BotGuard <iframe> subtrees must be completely skipped by MutationObserver
  const botguardIframe = el("iframe", { src: "https://accounts.google.com/RotateCookiesPage" });
  body.appendChild(botguardIframe);
  mainObs.cb([{ type: "childList", target: body, addedNodes: [botguardIframe] }]);
  assert(!isHidden(botguardIframe), "Auth/BotGuard iframe must never be touched by clean.js");

  // 1. Late-added nav + header clutter is cleaned immediately (no 340ms deferral freeze)
  assert.strictEqual((env.listeners.pointerdown || []).length, 0);
  const lateGems = el("gem-nav-list-item", {}, [], el("a", { href: "/gems" }, [], "Gems"));
  sidenav.appendChild(lateGems);
  const lateUpsell = el("upsell-button", {}, [], el("button", {}, [], "Upgrade"));
  header.appendChild(lateUpsell);

  mainObs.cb([
    { type: "childList", target: sidenav, addedNodes: [lateGems] },
    { type: "childList", target: header, addedNodes: [lateUpsell] },
  ]);
  assert(isHidden(lateGems), "Late nav item must be hidden immediately");
  assert(isHidden(lateUpsell), "Late header upsell must be hidden immediately");

  // 2. Overlay tooltip noise is ignored; real menu triggers cleanSettingsMenus
  const tooltipPane = el("div", {}, ["cdk-overlay-pane"], el("mat-tooltip-component", {}, [], "Tip"));
  overlay.appendChild(tooltipPane);
  mainObs.cb([{ type: "childList", target: overlay, addedNodes: [tooltipPane] }]);
  assert(!isHidden(tooltipPane));

  // 3. Attribute mutation on existing nav link dynamically changing href to /labs hides row
  const dynamicLink = el("a", { href: "/app/init1234" }, [], "Dynamic");
  const dynamicRow = el("gem-nav-list-item", {}, [], dynamicLink);
  sidenav.appendChild(dynamicRow);
  mainObs.cb([{ type: "childList", target: sidenav, addedNodes: [dynamicRow] }]);
  assert(!isHidden(dynamicRow));
  dynamicLink.setAttribute("href", "/labs");
  mainObs.cb([{ type: "attributes", target: dynamicLink, attributeName: "href" }]);
  assert(isHidden(dynamicRow), "Dynamic href change to /labs must invalidate nav cache and hide row");

  // 4. SSR French placeholder mismatch ("Demandez à Gemini" -> "Demander à Gemini") is normalized
  // immediately when it arrives before input-area-v2 hydration. (In this env the hydrated
  // input-area-v2 already latched ssrPlaceholderDone via syncInputReady at boot, so a late
  // SSR box is intentionally left alone; verify the pre-hydration path in a fresh env below.)
  const ssrTa = el("textarea", { placeholder: "Demandez à Gemini" });
  const ssrBox = el("div", {}, ["initial-input-area", "lm-input-redesign-ssr"], el("div", {}, ["initial-input-area-container"], ssrTa));
  body.appendChild(ssrBox);
  mainObs.cb([{ type: "childList", target: body, addedNodes: [ssrBox] }]);
  assert.strictEqual(ssrTa.getAttribute("placeholder"), "Demandez à Gemini", "SSR placeholder sync must be skipped once hydrated input-area-v2 latched ssrPlaceholderDone");
  const ssrHtml = el("html");
  const ssrBody = el("body");
  ssrHtml.appendChild(ssrBody);
  const ssrEnv = createCleanEnv(ssrHtml, { runIdleImmediately: false });
  const earlyTa = el("textarea", { placeholder: "Demandez à Gemini" });
  const earlyBox = el("div", {}, ["initial-input-area", "lm-input-redesign-ssr"], el("div", {}, ["initial-input-area-container"], earlyTa));
  ssrBody.appendChild(earlyBox);
  ssrEnv.observers[0].cb([{ type: "childList", target: ssrBody, addedNodes: [earlyBox] }]);
  assert.strictEqual(earlyTa.getAttribute("placeholder"), "Demander à Gemini", "SSR placeholder must match hydrated Angular French string when it arrives before hydration");

  // 5. Raw UI at boot skips cleaning until Ctrl+Shift+U toggles back to clean UI
  const rawHtml = el("html");
  const rawBody = el("body");
  rawHtml.appendChild(rawBody);
  const rawGems = el("gem-nav-list-item", {}, [], el("a", { href: "/gems" }, [], "Gems"));
  rawBody.appendChild(el("bard-sidenav", {}, [], rawGems));

  const rawEnv = createCleanEnv(rawHtml, { rawAtBoot: true });
  assert(rawHtml.classList.contains("gl-raw-ui"));
  assert(!isHidden(rawGems), "Raw UI at boot must not hide elements");
  rawEnv.listeners.keydown[0]({ ctrlKey: true, shiftKey: true, altKey: false, key: "u", preventDefault: () => {} });
  assert(!rawHtml.classList.contains("gl-raw-ui"));
  assert.strictEqual(rawEnv.storage.get("gl_raw_ui"), "0");
  assert(isHidden(rawGems), "Toggling out of raw UI must immediately run fullPass()");
});

// ============================================================================
// 13. links.js: external link & postMessage interception
// ============================================================================
test("links.js: routes external links & postMessage while preserving internal/auth/download", () => {
  const docListeners = {};
  const winListeners = {};
  const sent = [];

  const win = {
    location: { hostname: "gemini.google.com", origin: "https://gemini.google.com", href: "https://gemini.google.com/app" },
    addEventListener: (t, fn) => {
      (winListeners[t] = winListeners[t] || []).push(fn);
    }
  };
  const doc = {
    addEventListener: (t, fn) => {
      (docListeners[t] = docListeners[t] || []).push(fn);
    }
  };

  vm.runInNewContext(readExt("links.js"), {
    window: win,
    document: doc,
    location: win.location,
    URL,
    chrome: {
      runtime: {
        sendMessage: (msg) => {
          sent.push(msg);
          return Promise.resolve({ ok: true });
        }
      }
    }
  });

  const makeAnchor = (href, attrs = {}) => ({
    nodeType: 1,
    tagName: "A",
    getAttribute: (k) => (k === "href" ? href : attrs[k] ?? null),
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k)
  });

  const fire = (type, button, anchor, extra = {}) => {
    let prevented = false;
    let stopped = false;
    docListeners[type][0]({
      type,
      button,
      defaultPrevented: false,
      altKey: false,
      composedPath: () => [{ nodeType: 1, tagName: "SPAN" }, anchor],
      target: anchor,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
      stopImmediatePropagation: () => { stopped = true; },
      ...extra
    });
    return { prevented, stopped };
  };

  // External left & middle clicks
  const ext1 = fire("click", 0, makeAnchor("https://github.com/openai"));
  assert(ext1.prevented && ext1.stopped);
  const ext2 = fire("auxclick", 1, makeAnchor("https://www.google.com/search?q=test"));
  assert(ext2.prevented && ext2.stopped);
  assert.deepStrictEqual(sent.map((m) => m.url), [
    "https://github.com/openai",
    "https://www.google.com/search?q=test"
  ]);

  // Internal Gemini, auth, download, Alt+click, right-click, fragment, javascript: must NOT be intercepted
  for (const [type, btn, anchor, extra] of [
    ["click", 0, makeAnchor("/app/12345")],
    ["click", 0, makeAnchor("https://accounts.google.com/ServiceLogin")],
    ["click", 0, makeAnchor("https://example.com/file.pdf", { download: "" })],
    ["click", 0, makeAnchor("https://example.com/alt"), { altKey: true }],
    ["click", 2, makeAnchor("https://example.com/right")],
    ["click", 0, makeAnchor("#section")],
    ["click", 0, makeAnchor("javascript:void(0)")]
  ]) {
    const res = fire(type, btn, anchor, extra);
    assert(!res.prevented, `must not intercept ${anchor.getAttribute("href")}`);
  }
  assert.strictEqual(sent.length, 2);

  // postMessage bridge: valid vs spoofed/internal
  winListeners.message[0]({
    source: win,
    origin: "https://gemini.google.com",
    data: { __glOpenExternal: 1, url: "https://docs.python.org/3/" }
  });
  winListeners.message[0]({
    source: {},
    origin: "https://gemini.google.com",
    data: { __glOpenExternal: 1, url: "https://evil.example/" }
  });
  winListeners.message[0]({
    source: win,
    origin: "https://gemini.google.com",
    data: { __glOpenExternal: 1, url: "https://accounts.google.com/Logout" }
  });
  assert.strictEqual(sent.length, 3);
  assert.strictEqual(sent[2].url, "https://docs.python.org/3/");
});

// ============================================================================
// 14. perf.js: leaves window.open untouched (external popups handled by background.js)
// ============================================================================
test("perf.js: leaves window.open native so background.js handles popups without MAIN-world tampering", () => {
  const origCalls = [];
  const origOpen = function (url, target) {
    origCalls.push({ url, target });
    return { mockWindow: true };
  };
  const win = {
    location: { hostname: "gemini.google.com", origin: "https://gemini.google.com", href: "https://gemini.google.com/app" },
    open: origOpen
  };
  win.window = win;

  vm.runInNewContext(readExt("perf.js"), {
    window: win,
    location: win.location,
    localStorage: { getItem: () => null },
    document: { documentElement: { classList: { add: () => {}, contains: () => false } } }
  });

  assert.strictEqual(win.open, origOpen, "window.open must stay native");
  assert.deepStrictEqual(win.open("https://example.org/docs", "_blank"), { mockWindow: true });
  assert.strictEqual(origCalls.length, 1);
});

// ============================================================================
// 15. background.js: native messaging, dedup & Gemini child-tab fallback
// ============================================================================
test("background.js: routes messages & Gemini child tabs to native host with dedup", async () => {
  const listeners = { onMessage: [], onCreated: [], onUpdated: [], onRemoved: [] };
  const nativeCalls = [];
  const removedTabs = [];
  const timers = new Map();
  let nextTimerId = 1;
  let nowMs = 1000;
  const tabsById = new Map([[10, { id: 10, url: "https://gemini.google.com/app" }], [20, { id: 20, url: "https://example.com/" }]]);

  class FakeDate {
    static now() { return nowMs; }
  }

  vm.runInNewContext(readExt("background.js"), {
    URL,
    Date: FakeDate,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    chrome: {
      runtime: {
        lastError: null,
        sendNativeMessage: (host, payload) => {
          nativeCalls.push({ host, payload });
          return Promise.resolve({ ok: true });
        },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) }
      },
      tabs: {
        get: (id, cb) => cb(tabsById.get(id)),
        remove: (id) => {
          removedTabs.push(id);
          return Promise.resolve();
        },
        onCreated: { addListener: (fn) => listeners.onCreated.push(fn) },
        onUpdated: {
          addListener: (fn) => listeners.onUpdated.push(fn),
          removeListener: (fn) => {
            const idx = listeners.onUpdated.indexOf(fn);
            if (idx !== -1) listeners.onUpdated.splice(idx, 1);
          }
        },
        onRemoved: {
          addListener: (fn) => listeners.onRemoved.push(fn),
          removeListener: (fn) => {
            const idx = listeners.onRemoved.indexOf(fn);
            if (idx !== -1) listeners.onRemoved.splice(idx, 1);
          }
        }
      }
    }
  });

  // 0. Boot: no onUpdated/onRemoved listeners attached (zero idle SW wakeups)
  assert.strictEqual(listeners.onUpdated.length, 0);
  assert.strictEqual(listeners.onRemoved.length, 0);

  // 1. onMessage from Gemini tab -> native host + dedup (listeners remain detached)
  const replies = [];
  listeners.onMessage[0](
    { type: "openExternal", url: "https://rust-lang.org/" },
    { tab: { url: "https://gemini.google.com/app" } },
    (r) => replies.push(r)
  );
  listeners.onMessage[0](
    { type: "openExternal", url: "https://rust-lang.org/" },
    { tab: { url: "https://gemini.google.com/app" } },
    (r) => replies.push(r)
  );
  // Non-Gemini sender rejected
  listeners.onMessage[0](
    { type: "openExternal", url: "https://evil.test/" },
    { tab: { url: "https://example.com/" } },
    (r) => replies.push(r)
  );
  assert.deepStrictEqual(replies.map((r) => r.ok), [true, true, false]);
  assert.strictEqual(nativeCalls.length, 1);
  assert.strictEqual(nativeCalls[0].host, "com.geminilite.opener");
  assert.strictEqual(nativeCalls[0].payload.url, "https://rust-lang.org/");
  assert.strictEqual(listeners.onUpdated.length, 0);
  assert.strictEqual(listeners.onRemoved.length, 0);

  // 2. Child tab opened from Gemini with about:blank -> attaches listeners, then detaches on route
  listeners.onCreated[0]({ id: 101, openerTabId: 10, url: "about:blank" });
  assert.strictEqual(listeners.onUpdated.length, 1);
  assert.strictEqual(listeners.onRemoved.length, 1);
  listeners.onUpdated[0](101, { url: "https://developer.mozilla.org/" }, { id: 101 });
  await Promise.resolve();
  assert.strictEqual(nativeCalls.length, 2);
  assert.strictEqual(nativeCalls[1].payload.url, "https://developer.mozilla.org/");
  assert.deepStrictEqual(removedTabs, [101]);
  assert.strictEqual(listeners.onUpdated.length, 0);
  assert.strictEqual(listeners.onRemoved.length, 0);

  // 3. Child tab opened from non-Gemini tab must be ignored
  listeners.onCreated[0]({ id: 102, openerTabId: 20, pendingUrl: "https://another.example/" });
  assert.strictEqual(nativeCalls.length, 2);
  assert.deepStrictEqual(removedTabs, [101]);
  assert.strictEqual(listeners.onUpdated.length, 0);

  // 4. Stale about:blank child tab detaches listeners via TTL prune timer
  listeners.onCreated[0]({ id: 103, openerTabId: 10, url: "about:blank" });
  assert.strictEqual(listeners.onUpdated.length, 1);
  assert.strictEqual(timers.size, 1);
  nowMs += 20000;
  for (const { fn } of [...timers.values()]) fn();
  assert.strictEqual(listeners.onUpdated.length, 0);
  assert.strictEqual(listeners.onRemoved.length, 0);

  // 5. recentUrls dedup map is capped at 64 entries within DEDUP_WINDOW_MS
  const beforeCapCalls = nativeCalls.length;
  for (let i = 0; i < 70; i++) {
    listeners.onMessage[0](
      { type: "openExternal", url: `https://cap-test.example/p/${i}` },
      { tab: { url: "https://gemini.google.com/app" } },
      () => {}
    );
  }
  assert.strictEqual(nativeCalls.length, beforeCapCalls + 70, "70 distinct URLs should each open once");
  // Most recent URL (index 69) is still inside the 64-entry window -> deduped
  listeners.onMessage[0](
    { type: "openExternal", url: "https://cap-test.example/p/69" },
    { tab: { url: "https://gemini.google.com/app" } },
    () => {}
  );
  assert.strictEqual(nativeCalls.length, beforeCapCalls + 70, "most recent URL must still be deduplicated");
  // Oldest URL (index 0) was evicted when size exceeded 64 -> opens again
  listeners.onMessage[0](
    { type: "openExternal", url: "https://cap-test.example/p/0" },
    { tab: { url: "https://gemini.google.com/app" } },
    () => {}
  );
  assert.strictEqual(nativeCalls.length, beforeCapCalls + 71, "oldest URL past 64-entry cap must be evicted");
});

test("background.js: standalone browser fallback opens tab & preserves child tabs when native host is absent", async () => {
  const listeners = { onMessage: [], onCreated: [], onUpdated: [], onRemoved: [] };
  const nativeCalls = [];
  const createdTabs = [];
  const removedTabs = [];
  let tabsGetCalls = 0;
  let nowMs = 1000;

  class FakeDate {
    static now() { return nowMs; }
  }

  vm.runInNewContext(readExt("background.js"), {
    URL,
    Date: FakeDate,
    setTimeout: () => 0,
    clearTimeout: () => {},
    chrome: {
      runtime: {
        lastError: null,
        sendNativeMessage: (host, payload) => {
          nativeCalls.push({ host, payload });
          return Promise.reject(new Error("Specified native messaging host not found."));
        },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) }
      },
      tabs: {
        get: (id, cb) => {
          tabsGetCalls++;
          if (cb) cb({ id, url: "https://gemini.google.com/app" });
        },
        create: (props) => {
          createdTabs.push({ url: props.url, active: props.active, openerTabId: props.openerTabId });
          return Promise.resolve({ id: 500 + createdTabs.length });
        },
        remove: (id) => {
          removedTabs.push(id);
          return Promise.resolve();
        },
        onCreated: { addListener: (fn) => listeners.onCreated.push(fn) },
        onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn), removeListener: () => {} },
        onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn), removeListener: () => {} }
      }
    }
  });

  // 1. Child tab opened before any click when native host is missing must NOT be closed
  listeners.onCreated[0]({ id: 301, openerTabId: 10, pendingUrl: "https://developer.mozilla.org/" });
  await Promise.resolve();
  assert.strictEqual(nativeCalls.length, 1);
  assert.strictEqual(removedTabs.length, 0, "child tab must stay open when native messaging host is absent");

  // 2. Subsequent child tabs fast-return without chrome.tabs.get
  const getsBefore = tabsGetCalls;
  listeners.onCreated[0]({ id: 302, openerTabId: 10, pendingUrl: "https://example.org/second" });
  assert.strictEqual(tabsGetCalls, getsBefore, "onCreated must skip tabs.get once native host is known missing");

  // 3. External click from links.js falls back directly to chrome.tabs.create without re-calling native host
  const replies = [];
  listeners.onMessage[0](
    { type: "openExternal", url: "https://github.com/RNK123" },
    { tab: { id: 10, url: "https://gemini.google.com/app" } },
    (r) => replies.push(r)
  );
  listeners.onMessage[0](
    { type: "openExternal", url: "https://docs.rs/", background: true },
    { tab: { id: 10, url: "https://gemini.google.com/app" } },
    (r) => replies.push(r)
  );
  assert.deepStrictEqual(replies.map((r) => r.ok), [true, true]);
  assert.strictEqual(nativeCalls.length, 1, "must not re-invoke missing native host after detection");
  assert.deepStrictEqual(createdTabs, [
    { url: "https://github.com/RNK123", active: true, openerTabId: 10 },
    { url: "https://docs.rs/", active: false, openerTabId: 10 }
  ]);
});

test("background.js: standalone fallback opens tab on first click when sendNativeMessage rejects", async () => {
  const listeners = { onMessage: [], onCreated: [] };
  const createdTabs = [];
  let nativeCalls = 0;

  vm.runInNewContext(readExt("background.js"), {
    URL,
    Date: class { static now() { return 1000; } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    chrome: {
      runtime: {
        lastError: null,
        sendNativeMessage: () => {
          nativeCalls++;
          return Promise.reject(new Error("Specified native messaging host not found."));
        },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) }
      },
      tabs: {
        get: () => {},
        create: (props) => {
          createdTabs.push({ url: props.url, active: props.active, openerTabId: props.openerTabId });
          return Promise.resolve({ id: 601 });
        },
        remove: () => Promise.resolve(),
        onCreated: { addListener: (fn) => listeners.onCreated.push(fn) },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      }
    }
  });

  listeners.onMessage[0](
    { type: "openExternal", url: "https://example.com/first" },
    { tab: { id: 42, url: "https://gemini.google.com/app" } },
    () => {}
  );
  await Promise.resolve();
  assert.strictEqual(nativeCalls, 1);
  assert.deepStrictEqual(createdTabs, [
    { url: "https://example.com/first", active: true, openerTabId: 42 }
  ]);
});

// ============================================================================
// 17. Regression checks: leaf mat-list-item & streaming ZONE_SKIP fast-path
// ============================================================================
test("regressions: leaf mat-list-item & streaming ZONE_SKIP fast-path", () => {
  const html = el("html");
  const body = el("body");
  html.appendChild(body);

  const leafGems = el("mat-list-item", {}, [], "Gems");
  const protectedWrap = el("mat-list-item", {}, [], el("button", { "data-test-id": "side-nav-sparkle-button" }, [], "Nouvelle discussion"));
  const sidenav = el("bard-sidenav", {}, [], leafGems, protectedWrap);
  const para = el("p", {}, [], "Stream");
  const turn = el("div", {}, ["conversation-turn"], el("model-response", {}, [], para));
  body.appendChild(el("chat-app", {}, [], sidenav, turn));

  const env = createCleanEnv(html, { runIdleImmediately: false });
  assert(isHidden(leafGems), "Leaf <mat-list-item>Gems</mat-list-item> must be hidden");
  assert(!isHidden(protectedWrap), "Wrapped protected <mat-list-item> must stay visible");

  // Streaming storm targeting <p> inside <model-response> must short-circuit before reading addedNodes
  let addedNodesReads = 0;
  const records = [];
  for (let i = 0; i < 20; i++) {
    records.push({
      type: "childList",
      target: para,
      get addedNodes() {
        addedNodesReads += 1;
        return [el("span", {}, [], "tok")];
      }
    });
  }
  env.observers[0].cb(records);
  assert.strictEqual(addedNodesReads, 0, "ZONE_SKIP streaming mutations must not read m.addedNodes");

  // Scoped shell observer must never attach subtree:true to html/body/chat-app or observe model-response/infinite-scroller
  const mainObserved = env.observers[0].observed;
  assert(
    !mainObserved.some((o) => o.target === html && o.config && o.config.subtree === true),
    "html must never be observed with subtree:true (causes Blink MutationRecord storm during AI streaming)"
  );
  assert(
    !mainObserved.some((o) => o.target === turn || o.target === para || o.target.tagName === "MODEL-RESPONSE"),
    "streaming chat turns and model-response subtrees must never be observed"
  );
  assert(
    mainObserved.some((o) => o.target === sidenav && o.config && o.config.subtree === true),
    "bard-sidenav zone must keep subtree observation"
  );
});

// ============================================================================
// 18. SMI integer hashing, topLevelNodes fast-path & disconnected ref cleanup
// ============================================================================
test("clean-rules.js & clean.js: 32-bit SMI hashing, topLevelNodes fast-path & disconnected DOM ref cleanup", () => {
  const html = el("html");
  const body = el("body");
  html.appendChild(body);

  const oldHeader = el("header", {}, [], el("a", { "aria-label": "Applications Google" }, [], "Apps"));
  const oldInput = el("input-area-v2", {}, []);
  const oldDisclaimer = el("div", {}, [], "Gemini can make mistakes");
  const oldWrap = el("input-container", {}, [], oldInput, oldDisclaimer);
  const oldOverlay = el("div", {}, ["cdk-overlay-container"]);
  body.appendChild(oldHeader);
  body.appendChild(oldWrap);
  body.appendChild(oldOverlay);

  const env = createCleanEnv(html, { runIdleImmediately: false });
  const R = env.sandbox.__glCleanRules;
  assert(R, "clean-rules.js must expose __glCleanRules in isolated world");

  // 1. SMI integer hashing (no heap string signatures)
  const emptyEl = el("div");
  const textEl = el("span", {}, [], "Nouvelle discussion");
  const multiEl = el("div", {}, [], el("span", {}, [], "Hello"), el("span", {}, [], "World"));
  assert.strictEqual(R.fastTextSig(emptyEl), 0);
  assert.strictEqual(typeof R.fastTextSig(textEl), "number");
  assert.strictEqual(R.fastTextSig(textEl) | 0, R.fastTextSig(textEl), "fastTextSig must return a 32-bit integer");
  assert.strictEqual(typeof R.fastTextSig(multiEl), "number");
  assert.notStrictEqual(R.fastTextSig(textEl), R.fastTextSig(multiEl));
  // Field-boundary separation: ("a", "") !== ("", "a")
  const h1 = R.hashStr(R.hashStr(0, "a"), "");
  const h2 = R.hashStr(R.hashStr(0, ""), "a");
  assert.strictEqual(typeof h1, "number");
  assert.notStrictEqual(h1, h2, "hashStr must distinguish field boundaries");

  // 2. topLevelNodes fast-path (len <= 4) and Set path (len > 4)
  const rootA = el("div");
  const childA = el("div");
  rootA.appendChild(childA);
  const rootB = el("div");
  const rootC = el("div");
  const rootD = el("div");
  const rootE = el("div");
  assert.deepStrictEqual(Array.from(R.topLevelNodes([rootA, childA, rootB])), [rootA, rootB]);
  assert.deepStrictEqual(Array.from(R.topLevelNodes([rootA, childA, rootB, rootC, rootD, rootE])), [rootA, rootB, rootC, rootD, rootE]);

  // 3. Disconnected cached DOM refs are pruned across SPA navigation and new nodes are cleaned
  assert(isHidden(oldHeader.firstElementChild), "old header apps button hidden initially");
  assert(isHidden(oldDisclaimer), "old disclaimer hidden initially");
  body.removeChild(oldHeader);
  body.removeChild(oldWrap);
  body.removeChild(oldOverlay);
  assert.strictEqual(oldHeader.isConnected, false);
  assert.strictEqual(oldInput.isConnected, false);
  assert.strictEqual(oldOverlay.isConnected, false);

  // Trigger idle pass with all old refs disconnected -> must re-run fullPass cleanly without throwing
  for (const cb of env.idleCallbacks) cb();

  // Mount fresh SPA header + input container + disclaimer and verify clean pass handles them
  const newHeader = el("header", {}, [], el("button", { "aria-label": "Google Apps" }, [], "Apps"));
  const newInput = el("input-area-v2", {}, []);
  const newDisclaimer = el("div", {}, [], "Gemini est une IA et peut se tromper");
  const newWrap = el("input-container", {}, [], newInput, newDisclaimer);
  body.appendChild(newHeader);
  body.appendChild(newWrap);
  env.observers[0].cb([{ type: "childList", target: body, addedNodes: [newHeader, newWrap] }]);
  assert(isHidden(newHeader.firstElementChild), "new SPA header apps button must be hidden");
  assert(isHidden(newDisclaimer), "new SPA disclaimer must be hidden");

  // 4. Regression: Plus sidenav overflow trigger & popover menu are matched and hidden
  assert(R.HIDE_TESTID_RE.test("overflow-side-nav-entry-button"), "HIDE_TESTID_RE must match overflow-side-nav-entry-button");
  assert(R.HIDE_TESTID_RE.test("overflow-popover-menu"), "HIDE_TESTID_RE must match overflow-popover-menu");
  const overflowBtn = el("button", { "data-test-id": "overflow-side-nav-entry-button" }, ["overflow-nav-item"], "Plus");
  const nav = el("side-navigation-v2", {}, [], overflowBtn);
  body.appendChild(nav);
  env.observers[0].cb([{ type: "childList", target: body, addedNodes: [nav] }]);
  assert(isHidden(overflowBtn), "overflow-side-nav-entry-button must be hidden");
});

// ============================================================================
// 19. links.js + background.js fast-path regressions
// ============================================================================
test("links.js: fast-skips clicks on TEXTAREA/INPUT/contenteditable without getRootNode()", () => {
  const docListeners = {};
  const sent = [];
  const win = {
    location: { hostname: "gemini.google.com", origin: "https://gemini.google.com", href: "https://gemini.google.com/app" },
    addEventListener: () => {}
  };
  vm.runInNewContext(readExt("links.js"), {
    window: win,
    document: { addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); } },
    location: win.location,
    URL,
    chrome: { runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); } } }
  });

  const anchor = {
    nodeType: 1,
    tagName: "A",
    getAttribute: (k) => (k === "href" ? "https://github.com/openai" : null),
    hasAttribute: () => false
  };
  const editableTargets = [
    { nodeType: 1, tagName: "TEXTAREA" },
    { nodeType: 1, tagName: "INPUT" },
    { nodeType: 1, tagName: "DIV", isContentEditable: true }
  ];
  for (const target of editableTargets) {
    let getRootNodeCalls = 0;
    target.getRootNode = () => { getRootNodeCalls++; return target; };
    let prevented = false;
    docListeners.click[0]({
      type: "click",
      button: 0,
      defaultPrevented: false,
      altKey: false,
      target,
      composedPath: () => [target, anchor],
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {},
      stopImmediatePropagation: () => {}
    });
    assert(!prevented, `links.js must not intercept clicks on ${target.tagName}`);
    assert.strictEqual(getRootNodeCalls, 0, `links.js must fast-skip ${target.tagName} without getRootNode()`);
  }
  assert.strictEqual(sent.length, 0, "links.js must not send openExternal for editable-origin clicks");
});

test("background.js: onCreated fast-returns without tabs.get for internal/Gemini URLs & rejects oversized URLs", () => {
  const listeners = { onMessage: [], onCreated: [] };
  const nativeCalls = [];
  let tabsGetCalls = 0;
  class FakeDate { static now() { return 1000; } }
  vm.runInNewContext(readExt("background.js"), {
    URL,
    Date: FakeDate,
    setTimeout: () => 0,
    clearTimeout: () => {},
    chrome: {
      runtime: {
        lastError: null,
        sendNativeMessage: (host, payload) => { nativeCalls.push({ host, payload }); return Promise.resolve({ ok: true }); },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) }
      },
      tabs: {
        get: (id, cb) => { tabsGetCalls++; if (cb) cb({ id, url: "https://gemini.google.com/app" }); },
        remove: () => Promise.resolve(),
        onCreated: { addListener: (fn) => listeners.onCreated.push(fn) },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      }
    }
  });

  // Already-resolved Gemini/internal pendingUrl/url: fast return before chrome.tabs.get
  listeners.onCreated[0]({ id: 201, openerTabId: 10, pendingUrl: "https://gemini.google.com/app/chat123" });
  listeners.onCreated[0]({ id: 202, openerTabId: 10, url: "https://gemini.google.com/app" });
  listeners.onCreated[0]({ id: 203, openerTabId: 10, pendingUrl: "chrome://newtab/" });
  assert.strictEqual(tabsGetCalls, 0, "background.js onCreated must fast-return without chrome.tabs.get for internal/Gemini URLs");
  assert.strictEqual(nativeCalls.length, 0);

  // Oversized URL (>4096 chars) rejected even from a Gemini sender tab
  const replies = [];
  listeners.onMessage[0](
    { type: "openExternal", url: "https://example.com/" + "a".repeat(4100) },
    { tab: { url: "https://gemini.google.com/app" } },
    (r) => replies.push(r)
  );
  assert.deepStrictEqual(replies.map((r) => r.ok), [false], "background.js must reject URLs over 4096 chars");
  assert.strictEqual(nativeCalls.length, 0, "oversized URL must never reach the native host");
});

test("clean.js: one-shot observer sets gl-input-ready on late-hydrated empty input-area-v2 and disconnects", () => {
  const html = el("html");
  const body = el("body");
  html.appendChild(body);
  const env = createCleanEnv(html, { runIdleImmediately: false });

  // Mount empty <input-area-v2> first (no <rich-textarea> or [contenteditable="true"] yet)
  const inp = el("input-area-v2", {}, []);
  body.appendChild(inp);
  env.observers[0].cb([{ type: "childList", target: body, addedNodes: [inp] }]);
  assert(!inp.classList.contains("gl-input-ready"), "empty input-area-v2 must not yet be marked ready");

  const oneShot = env.observers.find((o) => o.observed.some((e) => e.target === inp));
  assert(oneShot, "expected a one-shot MutationObserver attached to empty input-area-v2");
  assert(!oneShot.disconnected, "one-shot observer must stay active until editor mounts");

  // Angular later inserts <rich-textarea> inside <input-area-v2>
  inp.appendChild(el("rich-textarea", {}, []));
  oneShot.cb([{ type: "childList", target: inp, addedNodes: inp.children }]);
  assert(inp.classList.contains("gl-input-ready"), "input-area-v2 must get gl-input-ready once rich-textarea mounts");
  assert(html.classList.contains("gl-input-ready"), "documentElement must get gl-input-ready once editor mounts");
  assert.strictEqual(oneShot.disconnected, true, "one-shot observer must disconnect after marking ready");
});

test("clean.js: wrapper div containing input-area-v2 gets gl-input-ready on SPA swap even when old parent stays connected", () => {
  const html = el("html");
  const body = el("body");
  html.appendChild(body);
  const oldParent = el("input-container", {}, []);
  const oldInp = el("input-area-v2", {}, []); // intentionally empty / unready
  oldParent.appendChild(oldInp);
  body.appendChild(oldParent);
  const env = createCleanEnv(html, { runIdleImmediately: false });
  assert.strictEqual(oldParent.isConnected, true);
  assert(!oldInp.classList.contains("gl-input-ready"));

  // SPA swap inserts a wrapper <div><input-area-v2><rich-textarea></rich-textarea></input-area-v2></div>
  const newInp = el("input-area-v2", {}, [], el("rich-textarea", {}, []));
  const wrapper = el("div", {}, [], newInp);
  body.appendChild(wrapper);
  env.observers[0].cb([{ type: "childList", target: body, addedNodes: [wrapper] }]);
  assert(newInp.classList.contains("gl-input-ready"), "nested input-area-v2 inside SPA wrapper must get gl-input-ready");
  assert(html.classList.contains("gl-input-ready"), "documentElement must get gl-input-ready after SPA wrapper swap");
});

test("clean.js: cleanDisclaimer keeps cleaning when cachedInputEl is INPUT-CONTAINER without input-area-v2", () => {
  const html = el("html");
  const body = el("body");
  html.appendChild(body);
  const inpContainer = el("input-container", {}, []);
  const firstDisclaimer = el("div", {}, [], "Gemini can make mistakes.");
  const outer = el("div", {}, [], inpContainer, firstDisclaimer);
  body.appendChild(outer);
  const env = createCleanEnv(html, { runIdleImmediately: false });
  assert(isHidden(firstDisclaimer), "initial disclaimer next to INPUT-CONTAINER must be hidden");

  const lateDisclaimer = el("div", {}, [], "Gemini est une IA et peut se tromper.");
  outer.appendChild(lateDisclaimer);
  env.observers[0].cb([{ type: "childList", target: outer, addedNodes: [lateDisclaimer] }]);
  assert(isHidden(lateDisclaimer), "subsequent disclaimer next to INPUT-CONTAINER must still be hidden without input-area-v2");
});

(async () => {
  let passed = 0;
  for (const t of testQueue) {
    await t.fn();
    passed++;
    console.log(`  ok  ${t.name}`);
  }
  console.log(`All ${passed} extension tests passed.`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
