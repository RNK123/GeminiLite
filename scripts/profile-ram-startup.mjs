#!/usr/bin/env node
/**
 * GeminiLite real-world RAM (kernel PSS / Private Dirty / RSS) & cold-start A/B profiler.
 * Compares ANGLE backends (default: gl-egl vs vulkan) on your actual Helium isolated profile
 * with zero preloading, zero mocks, and zero external npm dependencies (Node 22+ WebSocket).
 *
 * Usage:
 *   node scripts/profile-ram-startup.mjs [--runs=3] [--backends=gl-egl,vulkan] [--settle-ms=2500] [--json]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const HOME = os.homedir();
const DATA_DIR = path.join(HOME, ".local", "share", "gemini-lite");
const DEFAULT_PROFILE_DIR = path.join(DATA_DIR, "profile");
const DEFAULT_EXT_DIR = path.join(DATA_DIR, "extension");
const HELIUM_DIR = "/opt/helium-browser-bin";
const HELIUM_BIN = path.join(HELIUM_DIR, "helium");
const GEMINI_URL = "https://gemini.google.com/app";

const ISOLATED_DISABLE_FEATURES = [
  "HeliumNoise", "HeliumNoiseCanvas", "HeliumNoiseAudio", "HeliumNoiseCpuCores",
  "ForceThirdPartyCookieBlocking", "InfiniteTabsFreezing", "CalculateNativeWinOcclusion",
  "EnableBoundSessionCredentials", "DeviceBoundSessions", "BlockV8OptimizerOnUnfamiliarSites",
  "SpareRendererForSitePerProcess", "Prerender2", "BackForwardCache",
  "MediaRouter", "OptimizationHints", "OptimizationTargetPrediction", "OptimizationGuideOnDeviceModel",
  "Translate", "OnDeviceTranslation", "AutofillServerCommunication", "ReadingList", "LiveCaption",
  "HeavyAdIntervention", "PreloadMediaEngagementData", "LensOverlay", "GlobalMediaControls",
  "TabHoverCardImages", "TabSearchFuzzySearch", "SafetyHub", "ShoppingList", "HistoryEmbeddings",
  "Compose", "WallpaperSearch", "Glic", "HistoryClusters", "SegmentationPlatform",
  "PartitionAllocLargeThreadCacheSize", "PartitionAllocLargeEmptySlotSpanRing",
  "AttributionReporting", "BrowsingTopics", "Fledge", "InterestGroupStorage",
].join(",");

const ISOLATED_ENABLE_FEATURES = [
  "UseZstdForParkableStrings", "ANGLETrimMemory",
  "ReclaimOldPrepaintTiles", "ReclaimPrepaintTilesWhenIdle", "EvictionUnlocksResources",
  "ThrottleRepeatedNoDamageFrames", "MemoryCacheIntelligentPruning",
  "PartitionAllocMemoryReclaimer", "PartitionAllocUseDenserDistribution",
  "PartitionAllocSortSmallerSlotSpanFreeLists",
].join(",");

export function parseSmapsRollup(text) {
  const out = { pssKb: 0, rssKb: 0, privateDirtyKb: 0, sharedCleanKb: 0, swapKb: 0 };
  if (typeof text !== "string" || !text) return out;
  for (const line of text.split("\n")) {
    const m = /^(Pss|Rss|Private_Dirty|Shared_Clean|Swap):\s+(\d+)\s+kB/.exec(line);
    if (!m) continue;
    const val = Number(m[2]);
    if (!Number.isFinite(val)) continue;
    if (m[1] === "Pss") out.pssKb = val;
    else if (m[1] === "Rss") out.rssKb = val;
    else if (m[1] === "Private_Dirty") out.privateDirtyKb = val;
    else if (m[1] === "Shared_Clean") out.sharedCleanKb = val;
    else if (m[1] === "Swap") out.swapKb = val;
  }
  return out;
}

export function classifyChromiumProcess(cmdline) {
  const s = String(cmdline || "");
  const typeMatch = /--type=([^\s\0]+)/.exec(s);
  if (!typeMatch) return "browser";
  const t = typeMatch[1];
  if (t === "gpu-process") return "gpu-process";
  if (t === "zygote") return "zygote";
  if (t === "renderer") {
    if (s.includes("--extension-process")) return "renderer-extension";
    return "renderer";
  }
  if (t === "utility") {
    const subMatch = /--utility-sub-type=([^\s\0]+)/.exec(s);
    const sub = subMatch ? subMatch[1] : "";
    if (sub.includes("NetworkService")) return "network-service";
    if (sub.includes("StorageService")) return "storage-service";
    if (sub.includes("AudioService")) return "audio-service";
    return "utility";
  }
  return "other";
}

export function buildProfileLaunchArgs({
  backend = "gl-egl",
  profileDir = DEFAULT_PROFILE_DIR,
  extDir = DEFAULT_EXT_DIR,
  wayland = Boolean(process.env.WAYLAND_DISPLAY),
  darkTheme = true,
  appMode = true,
} = {}) {
  const args = [
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    wayland ? "--ozone-platform=wayland" : "--ozone-platform-hint=auto",
    "--use-gl=angle",
    `--use-angle=${backend}`,
    "--enable-gpu-rasterization",
    "--enable-zero-copy",
    `--user-data-dir=${profileDir}`,
    "--disk-cache-size=268435456",
    "--force-gpu-mem-available-mb=128",
    "--gpu-rasterization-msaa-sample-count=0",
    "--num-raster-threads=2",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-default-apps",
    "--disable-component-update",
    "--disable-sync",
    "--no-pings",
    "--disable-breakpad",
    "--disable-client-side-phishing-detection",
    "--disable-domain-reliability",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    `--enable-features=${ISOLATED_ENABLE_FEATURES}`,
    `--disable-features=${ISOLATED_DISABLE_FEATURES}`,
  ];
  if (extDir && fs.existsSync(extDir)) {
    args.push(`--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`);
  }
  if (wayland) {
    args.push("--ui-toolkit=fallback", "--enable-wayland-ime");
    if (darkTheme) args.push("--force-dark-mode");
  }
  args.push(appMode ? `--app=${GEMINI_URL}` : GEMINI_URL);
  return args;
}

export function median(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return null;
  nums.sort((a, b) => a - b);
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function summarizeBackendRuns(backend, runs) {
  const roles = new Set();
  for (const r of runs) {
    for (const k of Object.keys(r.byRoleKb || {})) roles.add(k);
  }
  const byRolePssMb = {};
  for (const role of [...roles].sort()) {
    const vals = runs.map((r) => (r.byRoleKb?.[role]?.pssKb || 0) / 1024);
    byRolePssMb[role] = Number((median(vals) ?? 0).toFixed(1));
  }
  const glRenderer = runs.map((r) => r.glRenderer).find(Boolean) || "unknown";
  const round1 = (v) => (v == null ? null : Number(v.toFixed(1)));
  const round0 = (v) => (v == null ? null : Math.round(v));

  return {
    backend,
    runs: runs.length,
    glRenderer,
    processCount: round0(median(runs.map((r) => r.processCount))),
    totalPssMb: round1(median(runs.map((r) => r.totalPssKb / 1024))),
    totalPrivateDirtyMb: round1(median(runs.map((r) => r.totalPrivateDirtyKb / 1024))),
    totalRssMb: round1(median(runs.map((r) => r.totalRssKb / 1024))),
    byRolePssMb,
    jsHeapUsedMb: round1(median(runs.map((r) => r.jsHeapUsedMb))),
    domNodes: round0(median(runs.map((r) => r.domNodes))),
    timingsMs: {
      cdpReady: round0(median(runs.map((r) => r.timingsMs.cdpReady))),
      domContentLoaded: round0(median(runs.map((r) => r.timingsMs.domContentLoaded))),
      fcp: round0(median(runs.map((r) => r.timingsMs.fcp))),
      inputReady: round0(median(runs.map((r) => r.timingsMs.inputReady))),
      load: round0(median(runs.map((r) => r.timingsMs.load))),
    },
  };
}

export function formatComparisonReport(summaries) {
  const lines = [];
  lines.push("");
  lines.push("=== GEMINILITE PROFILER RAM (PSS KERNEL) & LANCEMENT A FROID ===");
  for (const s of summaries) {
    lines.push("");
    lines.push(`[${s.backend}] (${s.runs} runs · ${s.processCount} processus · GL: ${s.glRenderer})`);
    lines.push(
      `  RAM totale : ${s.totalPssMb} Mo PSS | ${s.totalPrivateDirtyMb} Mo Private Dirty | ${s.totalRssMb} Mo RSS`
    );
    const roleParts = Object.entries(s.byRolePssMb)
      .sort((a, b) => b[1] - a[1])
      .map(([role, mb]) => `${role}=${mb} Mo`);
    lines.push(`  Par process: ${roleParts.join(" · ")}`);
    if (s.jsHeapUsedMb != null || s.domNodes != null) {
      lines.push(`  Renderer   : JS Heap ${s.jsHeapUsedMb ?? "?"} Mo · DOM ${s.domNodes ?? "?"} noeuds`);
    }
    const t = s.timingsMs;
    lines.push(
      `  Lancement  : CDP ${t.cdpReady ?? "?"} ms · DCL ${t.domContentLoaded ?? "?"} ms · FCP ${t.fcp ?? "?"} ms · Prompt pret ${t.inputReady ?? "?"} ms · Load ${t.load ?? "?"} ms`
    );
  }

  const gl = summaries.find((s) => s.backend === "gl-egl");
  const vk = summaries.find((s) => s.backend === "vulkan");
  if (gl && vk) {
    const dPss = Number((gl.totalPssMb - vk.totalPssMb).toFixed(1));
    const dGpu = Number(((gl.byRolePssMb["gpu-process"] || 0) - (vk.byRolePssMb["gpu-process"] || 0)).toFixed(1));
    const dReady =
      gl.timingsMs.inputReady != null && vk.timingsMs.inputReady != null
        ? gl.timingsMs.inputReady - vk.timingsMs.inputReady
        : null;
    const sign = (n) => (n > 0 ? `+${n}` : `${n}`);
    lines.push("");
    lines.push(
      `Delta gl-egl vs vulkan : ${sign(dPss)} Mo PSS total (${sign(dGpu)} Mo gpu-process)` +
        (dReady != null ? ` | ${sign(dReady)} ms prompt pret` : "")
    );
  }
  lines.push("================================================================");
  return lines.join("\n");
}

function collectProfileMemorySnapshot(rootPid, profileDir) {
  const procEntries = fs.readdirSync("/proc");
  const ppidMap = new Map();
  const cmdMap = new Map();

  for (const name of procEntries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen === -1) continue;
      const fields = stat.slice(rparen + 2).split(" ");
      const ppid = Number(fields[1]);
      if (Number.isFinite(ppid)) ppidMap.set(pid, ppid);
      const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      cmdMap.set(pid, rawCmd.replace(/\0+/g, " ").trim());
    } catch {}
  }

  const matched = new Set();
  if (cmdMap.has(rootPid)) matched.add(rootPid);
  // BFS down PPID tree from spawned Helium rootPid
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, ppid] of ppidMap.entries()) {
      if (matched.has(ppid) && !matched.has(pid)) {
        matched.add(pid);
        grew = true;
      }
    }
  }
  // Also include any Helium worker referencing the exact isolated profileDir
  const needle = `--user-data-dir=${profileDir}`;
  for (const [pid, cmd] of cmdMap.entries()) {
    if (cmd.includes(needle)) matched.add(pid);
  }

  let totalPssKb = 0;
  let totalRssKb = 0;
  let totalPrivateDirtyKb = 0;
  const byRoleKb = {};

  for (const pid of matched) {
    const cmd = cmdMap.get(pid) || "";
    const role = classifyChromiumProcess(cmd);
    let mem = null;
    try {
      mem = parseSmapsRollup(fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    } catch {
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
        const rssKb = m ? Number(m[1]) : 0;
        mem = { pssKb: rssKb, rssKb, privateDirtyKb: 0, sharedCleanKb: 0, swapKb: 0 };
      } catch {
        continue;
      }
    }
    totalPssKb += mem.pssKb;
    totalRssKb += mem.rssKb;
    totalPrivateDirtyKb += mem.privateDirtyKb;
    if (!byRoleKb[role]) byRoleKb[role] = { pssKb: 0, rssKb: 0, privateDirtyKb: 0, count: 0 };
    byRoleKb[role].pssKb += mem.pssKb;
    byRoleKb[role].rssKb += mem.rssKb;
    byRoleKb[role].privateDirtyKb += mem.privateDirtyKb;
    byRoleKb[role].count += 1;
  }

  return {
    processCount: matched.size,
    totalPssKb,
    totalRssKb,
    totalPrivateDirtyKb,
    byRoleKb,
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = this.events.get(msg.method);
        if (list) for (const fn of list) fn(msg.params, msg.sessionId);
      }
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = ++this.id;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function stopExistingProfile(profileDir) {
  try {
    execFileSync(path.join(HOME, ".local", "bin", "gemini-lite"), ["--close"], { stdio: "ignore", timeout: 2500 });
  } catch {}
  try {
    execFileSync("pkill", ["-TERM", "-f", `--user-data-dir=${profileDir}`], { stdio: "ignore", timeout: 2000 });
  } catch {}
  for (let i = 0; i < 25; i++) {
    try {
      execFileSync("pgrep", ["-f", `--user-data-dir=${profileDir}`], { stdio: "ignore", timeout: 1000 });
      await new Promise((r) => setTimeout(r, 150));
    } catch {
      break;
    }
  }
}

async function runSingleMeasurement(backend, { profileDir, extDir, settleMs }) {
  await stopExistingProfile(profileDir);

  const launchArgs = buildProfileLaunchArgs({ backend, profileDir, extDir });
  const ldPath = [HELIUM_DIR, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  const t0 = performance.now();
  const proc = spawn(HELIUM_BIN, launchArgs, {
    env: { ...process.env, LD_LIBRARY_PATH: ldPath },
    stdio: ["ignore", "ignore", "pipe"],
  });

  let cdp = null;
  try {
    let stderr = "";
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout lancement Helium (${backend})`)), 25000);
      proc.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Helium ferme prematurement (${backend}, code ${code}): ${stderr.slice(-400)}`));
      });
    });

    const cdpReady = performance.now() - t0;
    cdp = new CdpClient(wsUrl);
    await cdp.ready;

    let pageTarget = null;
    for (let attempt = 0; attempt < 40 && !pageTarget; attempt++) {
      const { targetInfos } = await cdp.send("Target.getTargets");
      pageTarget = targetInfos.find((t) => t.type === "page" && t.url.includes("gemini.google.com"))
        || targetInfos.find((t) => t.type === "page");
      if (!pageTarget) await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageTarget) throw new Error("Aucun onglet Gemini trouve via CDP");

    const { sessionId: sid } = await cdp.send("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    await cdp.send("Performance.enable", {}, sid);
    await cdp.send("Runtime.enable", {}, sid);

    let inputReady = null;
    let navStats = {};
    const deadline = performance.now() + 25000;
    while (performance.now() < deadline) {
      const { result } = await cdp.send(
        "Runtime.evaluate",
        {
          returnByValue: true,
          expression: `(() => {
            const inp = document.querySelector('input-area-v2 rich-textarea, input-area-v2 [contenteditable="true"], textarea[aria-label]');
            const fcpEntry = performance.getEntriesByName('first-contentful-paint')[0];
            const nav = performance.getEntriesByType('navigation')[0];
            let glRenderer = null;
            try {
              const c = document.createElement('canvas');
              const gl = c.getContext('webgl2') || c.getContext('webgl');
              if (gl) {
                const dbg = gl.getExtension('WEBGL_debug_renderer_info');
                glRenderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
              }
            } catch {}
            return {
              readyState: document.readyState,
              hasInput: Boolean(inp),
              dcl: nav && nav.domContentLoadedEventEnd > 0 ? nav.domContentLoadedEventEnd : null,
              load: nav && nav.loadEventEnd > 0 ? nav.loadEventEnd : null,
              fcp: fcpEntry ? fcpEntry.startTime : null,
              glRenderer,
            };
          })()`,
        },
        sid,
      );
      navStats = result?.value || {};
      if (navStats.hasInput && inputReady == null) {
        inputReady = performance.now() - t0;
      }
      if (inputReady != null && navStats.readyState === "complete") break;
      await new Promise((r) => setTimeout(r, 120));
    }

    await new Promise((r) => setTimeout(r, settleMs));

    const { metrics } = await cdp.send("Performance.getMetrics", {}, sid);
    const metricMap = Object.fromEntries((metrics || []).map((m) => [m.name, m.value]));
    const mem = collectProfileMemorySnapshot(proc.pid, profileDir);

    const navBase = Math.max(0, cdpReady);
    return {
      backend,
      glRenderer: navStats.glRenderer || "unknown",
      ...mem,
      jsHeapUsedMb: metricMap.JSHeapUsedSize ? metricMap.JSHeapUsedSize / (1024 * 1024) : null,
      domNodes: metricMap.Nodes ?? null,
      timingsMs: {
        cdpReady,
        domContentLoaded: navStats.dcl != null ? navBase + navStats.dcl : null,
        fcp: navStats.fcp != null ? navBase + navStats.fcp : null,
        inputReady,
        load: navStats.load != null ? navBase + navStats.load : null,
      },
    };
  } finally {
    if (cdp) cdp.close();
    try {
      proc.kill("SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try {
      proc.kill("SIGKILL");
    } catch {}
  }
}

function parseCli(argv) {
  let runs = 3;
  let backends = ["gl-egl", "vulkan"];
  let settleMs = 2500;
  let json = false;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("--runs=")) {
      const n = Number(arg.slice("--runs=".length));
      if (!Number.isInteger(n) || n < 1 || n > 9) throw new Error(`Invalid --runs: ${arg}`);
      runs = n;
    } else if (arg.startsWith("--backends=")) {
      backends = arg.slice("--backends=".length).split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith("--settle-ms=")) {
      const n = Number(arg.slice("--settle-ms=".length));
      if (!Number.isFinite(n) || n < 200 || n > 15000) throw new Error(`Invalid --settle-ms: ${arg}`);
      settleMs = n;
    }
  }
  return { runs, backends, settleMs, json };
}

async function main() {
  if (typeof WebSocket !== "function") {
    console.error("Erreur: Node.js 22+ requis (WebSocket natif absent).");
    process.exit(1);
  }
  if (!fs.existsSync(HELIUM_BIN)) {
    console.error(`Erreur: binaire Helium introuvable (${HELIUM_BIN}).`);
    process.exit(1);
  }
  const { runs, backends, settleMs, json } = parseCli(process.argv.slice(2));
  const summaries = [];

  for (const backend of backends) {
    const samples = [];
    for (let i = 1; i <= runs; i++) {
      console.log(`==> [${backend}] Mesure ${i}/${runs} (lancement a froid reel, sans prechargement)...`);
      const sample = await runSingleMeasurement(backend, {
        profileDir: DEFAULT_PROFILE_DIR,
        extDir: DEFAULT_EXT_DIR,
        settleMs,
      });
      console.log(
        `    PSS=${(sample.totalPssKb / 1024).toFixed(1)} Mo (${sample.processCount} proc) | Prompt pret=${
          sample.timingsMs.inputReady != null ? Math.round(sample.timingsMs.inputReady) + " ms" : "?"
        }`
      );
      samples.push(sample);
    }
    summaries.push(summarizeBackendRuns(backend, samples));
  }

  console.log(formatComparisonReport(summaries));
  if (json) {
    console.log(JSON.stringify({ summaries }, null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("Profiler echoue:", err.message || err);
    process.exit(1);
  });
}
