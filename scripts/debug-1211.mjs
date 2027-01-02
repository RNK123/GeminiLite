#!/usr/bin/env node
/**
 * Standalone CDP diagnostic collector for Gemini error (1211) in --app= mode.
 * Zero external deps (Node 22+ WebSocket). Redacts cookies, tokens, and PII.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

const HOME = os.homedir();
const DATA_DIR = path.join(HOME, ".local", "share", "gemini-lite");
const PROFILE_DIR = path.join(DATA_DIR, "profile");
const EXT_DIR = path.join(DATA_DIR, "extension");
const HELIUM_DIR = "/opt/helium-browser-bin";
const HELIUM_BIN = path.join(HELIUM_DIR, "helium");
const GEMINI_URL = "https://gemini.google.com/app";

const args = new Set(process.argv.slice(2));
const useNormalWindow = args.has("--normal") || args.has("--window");
const disableExt = args.has("--no-ext");
const rawHelium = args.has("--raw-helium");
const ANTI_1211_DISABLE_FEATURES =
  "HeliumNoise,HeliumNoiseCanvas,HeliumNoiseAudio,HeliumNoiseCpuCores,ForceThirdPartyCookieBlocking,InfiniteTabsFreezing,CalculateNativeWinOcclusion,EnableBoundSessionCredentials,DeviceBoundSessions,BlockV8OptimizerOnUnfamiliarSites";

const INTERESTING_URL_RE = /StreamGenerate|batchexecute|RotateCookies|ListAccounts|CheckConnection|waa-pa|jnn-pa|scone-pa|gen_204|accounts\.google\.com|BardChatUi/i;
const SAFE_REQ_HEADERS = new Set([
  "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-ch-ua", "sec-ch-ua-mobile",
  "sec-ch-ua-platform", "origin", "referer", "x-same-domain", "content-type",
]);
const SECRET_QUERY_KEYS = new Set(["at", "f.sid", "token", "auth", "key", "sid", "cookie"]);

function sanitizeUrl(raw) {
  try {
    const u = new URL(raw);
    const q = [...u.searchParams.entries()].map(([k, v]) =>
      SECRET_QUERY_KEYS.has(k.toLowerCase()) || v.length > 48 ? `${k}=<redacted>` : `${k}=${v}`,
    );
    return `${u.origin}${u.pathname}${q.length ? "?" + q.join("&") : ""}`;
  } catch {
    return String(raw || "").slice(0, 120);
  }
}

function sanitizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === "cookie") {
      out.cookieNames = String(v).split(";").map((p) => p.trim().split("=")[0]).filter(Boolean);
    } else if (SAFE_REQ_HEADERS.has(lk) || lk.startsWith("x-goog-ext-")) {
      out[lk] = lk === "referer" ? sanitizeUrl(String(v)) : String(v).slice(0, 160);
    }
  }
  return out;
}

function sanitizeStreamBody(raw) {
  if (typeof raw !== "string" || !raw) return "";
  const cleaned = raw
    .replace(/^\)\]\}'\s*/, "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "<key>")
    .replace(/ya29\.[0-9A-Za-z._-]+/g, "<oauth>");
  const idx = cleaned.indexOf("1211");
  return idx !== -1 ? cleaned.slice(Math.max(0, idx - 260), Math.min(cleaned.length, idx + 400)) : cleaned.slice(0, 600);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(`${msg.error.code}: ${msg.error.message}`)) : resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.events.get(msg.method) || []) fn(msg.params, msg.sessionId);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
      this.pending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, fn) {
    const list = this.events.get(method) || [];
    list.push(fn);
    this.events.set(method, list);
  }
  close() { try { this.ws.close(); } catch {} }
}

const readJsonSafe = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };

function readSafeProfilePrefs() {
  const ls = readJsonSafe(path.join(PROFILE_DIR, "Local State"));
  const highEfficiencyModeState = ls?.performance_tuning?.high_efficiency_mode?.state ?? (ls ? "default(2=MemorySaverOn)" : "missing");
  const p = readJsonSafe(path.join(PROFILE_DIR, "Default", "Preferences"));
  if (!p) return { status: "missing-or-unreadable", highEfficiencyModeState };
  const ub = p?.extensions?.settings?.blockjmkbacgjkknlgpkjjiijinjdanf?.disable_reasons;
  return {
    heliumNoiseEnabled: p?.helium?.noise?.enabled ?? "default(true)",
    cookieControlsMode: p?.profile?.cookie_controls_mode ?? "default(1=BlockThirdParty)",
    networkPredictionOptions: p?.net?.network_prediction_options ?? "default(2=Disabled)",
    highEfficiencyModeState,
    ublockDisabled: Array.isArray(ub) && ub.includes(1),
  };
}

async function main() {
  if (typeof WebSocket !== "function") { console.error("Erreur: Node.js 22+ requis (WebSocket natif absent)."); process.exit(1); }
  if (!fs.existsSync(HELIUM_BIN)) { console.error(`Erreur: binaire Helium introuvable (${HELIUM_BIN}).`); process.exit(1); }

  console.log("==> Fermeture de l'instance GeminiLite existante...");
  try { execFileSync(path.join(HOME, ".local", "bin", "gemini-lite"), ["--close"], { stdio: "ignore", timeout: 3000 }); } catch {}
  try { execFileSync("pkill", ["-TERM", "-f", PROFILE_DIR], { stdio: "ignore", timeout: 2000 }); } catch {}
  await new Promise((r) => setTimeout(r, 1200));

  const launchArgs = ["--remote-debugging-port=0", "--remote-allow-origins=*", `--user-data-dir=${PROFILE_DIR}`];
  if (!rawHelium) {
    launchArgs.push(
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows", `--disable-features=${ANTI_1211_DISABLE_FEATURES}`,
    );
  }
  if (disableExt) launchArgs.push("--disable-extensions");
  else if (fs.existsSync(EXT_DIR)) launchArgs.push(`--load-extension=${EXT_DIR}`, `--disable-extensions-except=${EXT_DIR}`);
  launchArgs.push(useNormalWindow ? GEMINI_URL : `--app=${GEMINI_URL}`);

  const proc = spawn(HELIUM_BIN, launchArgs, {
    env: { ...process.env, LD_LIBRARY_PATH: [HELIUM_DIR, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") },
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderr = "";
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout lancement Helium.\n${stderr.slice(-600)}`)), 20000);
    proc.stderr.on("data", (c) => {
      stderr += c.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Helium fermé avant attachement CDP (code ${code}).\n${stderr.slice(-600)}`)); });
  });

  const cdp = new CdpClient(wsUrl);
  await cdp.ready;

  const manifest = readJsonSafe(path.join(EXT_DIR, "manifest.json"));
  const report = {
    mode: useNormalWindow ? "normal-window" : "app-mode (--app=)",
    anti1211Flags: !rawHelium,
    extEnabled: !disableExt,
    extVersion: manifest ? manifest.version || "unknown" : "missing",
    profilePrefs: readSafeProfilePrefs(),
    jsSignals: null, blockedCookies: [], failedRequests: [], keyRpcs: [], consoleErrors: [],
  };
  const reqMap = new Map();
  const attached = new Set();
  const pushErr = (s) => { if (report.consoleErrors.length < 25) report.consoleErrors.push(s); };

  async function attachTarget(targetId) {
    try {
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      if (attached.has(sessionId)) return;
      attached.add(sessionId);
      await cdp.send("Network.enable", {}, sessionId);
      await cdp.send("Runtime.enable", {}, sessionId);
      await cdp.send("Log.enable", {}, sessionId).catch(() => {});
    } catch {}
  }

  async function captureJsSignals(sid) {
    if (cdp.ws.readyState !== WebSocket.OPEN) return;
    try {
      const { result } = await cdp.send("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => ({
          href: location.origin + location.pathname,
          displayMode: {
            browser: matchMedia("(display-mode: browser)").matches,
            standalone: matchMedia("(display-mode: standalone)").matches,
            minimalUi: matchMedia("(display-mode: minimal-ui)").matches,
          },
          bars: { locationbar: window.locationbar?.visible, toolbar: window.toolbar?.visible, menubar: window.menubar?.visible },
          viewport: { inner: [window.innerWidth, window.innerHeight], outer: [window.outerWidth, window.outerHeight] },
          ua: navigator.userAgent, hardwareConcurrency: navigator.hardwareConcurrency, webdriver: navigator.webdriver,
          nativeBuiltins: {
            fetch: Function.prototype.toString.call(window.fetch).includes("[native code]"),
            matchMedia: Function.prototype.toString.call(window.matchMedia).includes("[native code]"),
            sendBeacon: Function.prototype.toString.call(navigator.sendBeacon).includes("[native code]"),
          },
          cookieNames: document.cookie ? document.cookie.split(";").map(s => s.trim().split("=")[0]).filter(Boolean) : [],
        }))()`,
      }, sid);
      if (result?.value) report.jsSignals = result.value;
    } catch {}
  }

  cdp.on("Target.targetCreated", (p) => {
    if (p.targetInfo && (p.targetInfo.type === "page" || p.targetInfo.type === "iframe")) attachTarget(p.targetInfo.targetId);
  });
  cdp.on("Network.requestWillBeSent", (p, sid) => {
    const url = p.request?.url || "";
    reqMap.set(`${sid}:${p.requestId}`, {
      url, safeUrl: sanitizeUrl(url), method: p.request?.method || "GET",
      headers: sanitizeHeaders(p.request?.headers), isInteresting: INTERESTING_URL_RE.test(url),
      status: null, mimeType: null, blockedCookies: [], cookieNamesSent: [],
    });
  });
  cdp.on("Network.requestWillBeSentExtraInfo", (p, sid) => {
    const rec = reqMap.get(`${sid}:${p.requestId}`);
    if (!rec) return;
    for (const c of p.associatedCookies || []) {
      const name = c.cookie?.name || "?";
      if (c.blockedReasons?.length) {
        rec.blockedCookies.push({ name, reasons: c.blockedReasons });
        if (report.blockedCookies.length < 40) report.blockedCookies.push({ url: rec.safeUrl, cookie: name, reasons: c.blockedReasons });
      } else rec.cookieNamesSent.push(name);
    }
    if (p.headers) Object.assign(rec.headers, sanitizeHeaders(p.headers));
  });
  cdp.on("Network.responseReceived", (p, sid) => {
    const rec = reqMap.get(`${sid}:${p.requestId}`);
    if (!rec) return;
    rec.status = p.response?.status ?? null;
    rec.mimeType = p.response?.mimeType ?? null;
  });
  cdp.on("Network.loadingFailed", (p, sid) => {
    const rec = reqMap.get(`${sid}:${p.requestId}`);
    if (report.failedRequests.length < 40) {
      report.failedRequests.push({
        url: rec ? rec.safeUrl : "(unknown)",
        errorText: p.errorText || "", blockedReason: p.blockedReason || "", canceled: !!p.canceled,
      });
    }
  });
  cdp.on("Network.loadingFinished", async (p, sid) => {
    const rec = reqMap.get(`${sid}:${p.requestId}`);
    if (!rec?.isInteresting) return;
    let bodySnippet = "";
    if (/StreamGenerate|BardChatUi/i.test(rec.url) || rec.status >= 400) {
      try {
        const res = await cdp.send("Network.getResponseBody", { requestId: p.requestId }, sid);
        bodySnippet = sanitizeStreamBody(res.base64Encoded ? "<base64>" : res.body || "");
      } catch {}
    }
    if (report.keyRpcs.length < 25) {
      report.keyRpcs.push({
        method: rec.method, url: rec.safeUrl, status: rec.status, headers: rec.headers,
        cookieNamesSent: [...new Set(rec.cookieNamesSent)].slice(0, 25),
        blockedCookies: rec.blockedCookies.slice(0, 15),
        bodySnippet: bodySnippet || undefined,
      });
    }
    if (/StreamGenerate/i.test(rec.url)) {
      console.log(`==> StreamGenerate capturé (HTTP ${rec.status}) ! Ferme la fenêtre GeminiLite pour afficher le rapport.`);
      await captureJsSignals(sid);
    }
  });
  cdp.on("Runtime.exceptionThrown", (p) => pushErr(`[exception] ${p.exceptionDetails?.text || ""}`));
  cdp.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error") pushErr(`[console.error] ${(p.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ").slice(0, 220)}`);
  });
  cdp.on("Log.entryAdded", (p) => {
    if (p.entry?.level === "error") pushErr(`[log.error] ${p.entry.source}: ${String(p.entry.text || "").slice(0, 220)}`);
  });

  await cdp.send("Target.setDiscoverTargets", { discover: true });
  const { targetInfos } = await cdp.send("Target.getTargets");
  for (const t of targetInfos) if (t.type === "page" || t.type === "iframe") await attachTarget(t.targetId);
  setTimeout(() => { for (const sid of attached) captureJsSignals(sid); }, 2500).unref();

  console.log(`\n==> GeminiLite ouvert en mode diagnostic (${report.mode}, ext ${report.extVersion}).`);
  console.log('==> Envoie un message court (ex: "test") dans Gemini, puis ferme la fenêtre (ou fais Ctrl+C ici).\n');

  let printed = false;
  const finish = async () => {
    if (printed) return;
    printed = true;
    if (!report.jsSignals && cdp.ws.readyState === WebSocket.OPEN) {
      for (const sid of attached) { await captureJsSignals(sid); if (report.jsSignals) break; }
    }
    cdp.close();
    try { proc.kill("SIGTERM"); } catch {}
    console.log(`\n=== DEBUT RAPPORT 1211 ===\n${JSON.stringify(report, null, 2)}\n=== FIN RAPPORT 1211 ===\n`);
    process.exit(0);
  };
  process.on("SIGINT", finish);
  proc.on("exit", finish);
}

main().catch((err) => { console.error("Diagnostic 1211 échoué:", err.message || err); process.exit(1); });
