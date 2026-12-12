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

  assert.deepStrictEqual(m.background, { service_worker: "background.js" });
  assert.deepStrictEqual(m.permissions, ["declarativeNetRequest", "nativeMessaging", "tabs"]);
  assert.strictEqual(m.declarative_net_request.rule_resources.length, 1);
  assert.strictEqual(m.declarative_net_request.rule_resources[0].path, "rules.json");
  assert.strictEqual(m.content_scripts.length, 2);
  assert.deepStrictEqual(m.content_scripts[0].js, ["perf.js"]);
  assert.strictEqual(m.content_scripts[0].world, "MAIN");
  assert.strictEqual(m.content_scripts[0].run_at, "document_start");
  assert.deepStrictEqual(m.content_scripts[1].css, ["clean.css"]);
  assert.deepStrictEqual(m.content_scripts[1].js, ["clean.js", "links.js"]);
  assert.strictEqual(m.content_scripts[1].run_at, "document_start");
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
  assert(css.includes("zero-state-takeover-collage"));
  assert(css.includes("content-visibility: auto"));
  assert(css.includes(":not(.mcp-pseudo-fullscreen-active-turn)"));
  assert(!css.includes("will-change: opacity"));
  assert(css.includes("button.back-to-bottom-fab"), "clean.css must scope back-to-bottom-fab border to button, not host wrapper");
  assert(!/&\s+\.back-to-bottom-fab\b/.test(css), "bare .back-to-bottom-fab draws a square border on the opaque host wrapper");
  assert(css.includes(".initial-input-area-container"), "clean.css must flatten SSR .initial-input-area-container to match input-area-v2");
  assert(css.includes("body:has(input-area-v2) .initial-input-area"), "clean.css must hide SSR .initial-input-area as soon as input-area-v2 mounts");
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
    performance: {
      bufferSizes: [],
      cleared: 0,
      setResourceTimingBufferSize(n) { this.bufferSizes.push(n); },
      clearResourceTimings() { this.cleared++; },
    },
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
  assert.deepStrictEqual(env.sandbox.performance.bufferSizes, [0]);
  assert.strictEqual(env.sandbox.performance.cleared, 1);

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
  assert.deepStrictEqual(env.sandbox.performance.bufferSizes, [0]);
  assert.strictEqual(env.sandbox.performance.cleared, 1);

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

test("perf.js: matchMedia, primes-tracing, PerformanceObserver & no preconnect/pointerdown hacks", () => {
  const env = createPerfEnv(false);
  assert.deepStrictEqual(env.sandbox.performance.bufferSizes, [0]);
  assert.strictEqual(env.sandbox.performance.cleared, 1);

  // No speculative preconnect links or pointerdown early-click hijacking
  assert.strictEqual(env.headLinks.length, 0);
  assert.strictEqual((env.listeners.pointerdown || []).length, 0);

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
});

test("perf.js: raw UI boot, fetch Request/URL inputs, XHR json/blob, ReportingObserver & host guard", () => {
  // Raw UI at boot: matchMedia reduction disabled & primes-tracing exposed
  const rawEnv = createPerfEnv(true);
  assert(rawEnv.docEl.classList.contains("gl-raw-ui"));
  assert.strictEqual(rawEnv.sandbox.performance.bufferSizes.length, 0);
  assert.strictEqual(rawEnv.sandbox.performance.cleared, 0);
  assert.strictEqual(rawEnv.sandbox.matchMedia("(prefers-reduced-motion: reduce)").passthrough, true);
  const sym = Symbol.for("primes-tracing");
  const bridge = { id: 1 };
  rawEnv.sandbox[sym] = bridge;
  assert.strictEqual(rawEnv.sandbox[sym], bridge);

  // fetch with Request-like object, URL instance, and malformed URL
  const env = createPerfEnv(false);
  assert.deepStrictEqual(env.sandbox.performance.bufferSizes, [0]);
  assert.strictEqual(env.sandbox.performance.cleared, 1);
  let clearcutRes = null;
  let blocked204Res = null;
  env.sandbox.fetch({ url: "https://play.google.com/log?format=json" }).then((r) => { clearcutRes = r; });
  env.sandbox.fetch(new URL("https://firebaselogging-pa.googleapis.com/v1/firelog")).then((r) => { blocked204Res = r; });
  assert.strictEqual(env.fetchPassed.length, 0);

  // XHR json and blob response types for blocked Clearcut vs 204
  const xJson = new env.sandbox.XMLHttpRequest();
  xJson.responseType = "json";
  xJson.open("POST", "https://play.google.com/log?format=json", false);
  xJson.send();
  assert.strictEqual(xJson.status, 200);
  assert.strictEqual(xJson.response, null, "Clearcut XSSI prefix is not raw JSON, returns null safely");

  const xBlob = new env.sandbox.XMLHttpRequest();
  xBlob.responseType = "blob";
  xBlob.open("GET", "https://clienttracing-pa.googleapis.com/v1/traces", false);
  xBlob.send();
  assert.strictEqual(xBlob.status, 204);
  assert.deepStrictEqual(Array.from(xBlob.response.parts), []);

  // ReportingObserver neutralized safely
  const ro = new env.sandbox.ReportingObserver(() => {});
  assert.strictEqual(ro.observe(), undefined);
  assert.strictEqual(ro.disconnect(), undefined);
  assert.deepStrictEqual(Array.from(ro.takeRecords()), []);

  // Non-gemini hostname early return leaves globals untouched
  const otherBeacon = [];
  const otherSandbox = {
    location: { hostname: "example.com", href: "https://example.com/" },
    navigator: { sendBeacon: (u) => { otherBeacon.push(u); return true; } },
  };
  otherSandbox.window = otherSandbox;
  otherSandbox.globalThis = otherSandbox;
  vm.createContext(otherSandbox);
  vm.runInContext(readExt("perf.js"), otherSandbox);
  otherSandbox.navigator.sendBeacon("https://play.google.com/log");
  assert.strictEqual(otherBeacon.length, 1, "perf.js must be a complete no-op off gemini.google.com");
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

const CLEAN_SCRIPTS = JSON.parse(readExt("manifest.json")).content_scripts[1].js;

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

  // 4. SSR French placeholder mismatch ("Demandez à Gemini" -> "Demander à Gemini") is normalized immediately
  const ssrTa = el("textarea", { placeholder: "Demandez à Gemini" });
  const ssrBox = el("div", {}, ["initial-input-area", "lm-input-redesign-ssr"], el("div", {}, ["initial-input-area-container"], ssrTa));
  body.appendChild(ssrBox);
  mainObs.cb([{ type: "childList", target: body, addedNodes: [ssrBox] }]);
  assert.strictEqual(ssrTa.getAttribute("placeholder"), "Demander à Gemini", "SSR placeholder must match hydrated Angular French string");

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
// 14. perf.js: window.open external routing
// ============================================================================
test("perf.js: window.open routes active external calls via postMessage", () => {
  const posted = [];
  const origCalls = [];
  const win = {
    location: { hostname: "gemini.google.com", origin: "https://gemini.google.com", href: "https://gemini.google.com/app" },
    navigator: { userActivation: { isActive: true } },
    postMessage: (msg, origin) => posted.push({ msg, origin }),
    open: function (url, target) {
      origCalls.push({ url, target });
      return { mockWindow: true };
    }
  };
  win.window = win;

  vm.runInNewContext(readExt("perf.js"), {
    window: win,
    location: win.location,
    navigator: win.navigator,
    URL,
    localStorage: { getItem: () => null },
    document: { documentElement: { classList: { add: () => {}, contains: () => false } } }
  });

  // External with active userActivation -> postMessage + null
  const r1 = win.open("https://example.org/docs", "_blank");
  assert.strictEqual(r1, null);
  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].origin, "https://gemini.google.com");
  assert.strictEqual(posted[0].msg.__glOpenExternal, 1);
  assert.strictEqual(posted[0].msg.url, "https://example.org/docs");
  assert.strictEqual(origCalls.length, 0);

  // Internal, blank, and inactive userActivation -> fall through to origWindowOpen
  assert.deepStrictEqual(win.open("https://accounts.google.com/o/oauth2", "_blank"), { mockWindow: true });
  assert.deepStrictEqual(win.open("", "_blank"), { mockWindow: true });
  win.navigator.userActivation.isActive = false;
  assert.deepStrictEqual(win.open("https://example.org/blocked", "_blank"), { mockWindow: true });
  assert.strictEqual(origCalls.length, 3);
  assert.strictEqual(posted.length, 1);
});

// ============================================================================
// 15. background.js: native messaging, dedup & Gemini child-tab fallback
// ============================================================================
test("background.js: routes messages & Gemini child tabs to native host with dedup", () => {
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
});

// ============================================================================
// 17. Regression checks: leaf mat-list-item, ZONE_SKIP fast-path, uppercase Clearcut
// ============================================================================
test("regressions: leaf mat-list-item, streaming ZONE_SKIP fast-path & uppercase Clearcut", () => {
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

  // Uppercase Clearcut URL must still return synthetic 200 sleep response; gstatic probe stays allowed
  const perfEnv = createPerfEnv(false);
  const xhr = new perfEnv.sandbox.XMLHttpRequest();
  xhr.open("POST", "HTTPS://PLAY.GOOGLE.COM/LOG?format=json", false);
  xhr.send();
  assert.strictEqual(xhr.status, 200, "Uppercase Clearcut URL must get 200 sleep response");
  assert(xhr.responseText.includes("86400000"), "Uppercase Clearcut URL must receive 24h sleep payload");
  perfEnv.sandbox.fetch("https://www.gstatic.com/generate_204");
  assert(perfEnv.fetchPassed.includes("https://www.gstatic.com/generate_204"), "gstatic generate_204 probe must pass through");
});

console.log(`All ${passed} extension tests passed.`);
