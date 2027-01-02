import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ANTI_1211_DISABLE_FEATURES,
  DISABLED_EXT_IDS,
  buildProfilePatcherScripts,
  buildTarGzEntries,
  createBundleCache,
  patchLocalStateObject,
  patchPreferencesObject,
} from "../preview/lib.mjs";
import {
  buildProfileLaunchArgs,
  classifyChromiumProcess,
  formatComparisonReport,
  parseSmapsRollup,
  summarizeBackendRuns,
} from "../scripts/profile-ram-startup.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

test("patchPreferencesObject & patchLocalStateObject enforce anti-1211 and anti-freeze settings", () => {
  const input = {
    account_info: [{ email: "user@example.com" }],
    extensions: {
      settings: {
        hgnhmoommlnhfljgoijnplbefookaepa: { state: 1, path: "/ext" },
        blockjmkbacgjkknlgpkjjiijinjdanf: { state: 1, disable_reasons: [], preferences: { a: 1 } },
      },
    },
    helium: { noise: { enabled: true, canvas: true }, services: { enabled: false } },
    profile: { name: "GeminiLite", cookie_controls_mode: 1 },
    net: { http_server_properties: { ok: 1 }, network_prediction_options: 2 },
  };

  const patched = patchPreferencesObject(input);
  assert.equal(patched.helium.noise.enabled, false);
  assert.equal(patched.helium.noise.canvas, true);
  assert.equal(patched.helium.services.enabled, false);
  assert.equal(patched.profile.cookie_controls_mode, 0);
  assert.equal(patched.profile.name, "GeminiLite");
  assert.equal(patched.net.network_prediction_options, 0);
  assert.deepEqual(patched.net.http_server_properties, { ok: 1 });
  assert.deepEqual(patched.account_info, [{ email: "user@example.com" }]);
  assert.equal(patched.extensions.settings.hgnhmoommlnhfljgoijnplbefookaepa.state, 1);

  for (const id of DISABLED_EXT_IDS) {
    assert.deepEqual(patched.extensions.settings[id], {
      state: 0,
      disable_reasons: [1],
      preferences: {},
    });
  }

  // Input immutability
  assert.equal(input.helium.noise.enabled, true);
  assert.equal(input.profile.cookie_controls_mode, 1);
  assert.throws(() => patchPreferencesObject(null), TypeError);
  assert.throws(() => patchPreferencesObject([]), TypeError);

  const lsInput = {
    os_crypt: { encrypted_key: "secret" },
    performance_tuning: { high_efficiency_mode: { state: 2 }, battery_saver_mode: { state: 1 } },
  };
  const lsPatched = patchLocalStateObject(lsInput);
  assert.equal(lsPatched.performance_tuning.high_efficiency_mode.state, 0);
  assert.equal(lsPatched.performance_tuning.battery_saver_mode.state, 1);
  assert.deepEqual(lsPatched.os_crypt, { encrypted_key: "secret" });
  assert.equal(lsInput.performance_tuning.high_efficiency_mode.state, 2);
  assert.throws(() => patchLocalStateObject(null), TypeError);
});

test("buildProfilePatcherScripts respects live SingletonLock, purges stale dead-PID lock, heals Local State & Prefs, and preserves Cookies", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gl-patch-ut-"));
  try {
    const { nodeScript } = buildProfilePatcherScripts();
    const scriptFile = path.join(tmpRoot, "patch-prefs.mjs");
    fs.writeFileSync(scriptFile, nodeScript);

    const profileDir = path.join(tmpRoot, "profile");
    const defaultDir = path.join(profileDir, "Default");
    fs.mkdirSync(path.join(defaultDir, "Service Worker", "CacheStorage", "entry"), { recursive: true });
    fs.mkdirSync(path.join(defaultDir, "Service Worker", "ScriptCache", "entry"), { recursive: true });
    fs.mkdirSync(path.join(defaultDir, "Code Cache", "js", "entry"), { recursive: true });
    fs.mkdirSync(path.join(defaultDir, "GPUCache", "entry"), { recursive: true });
    fs.writeFileSync(path.join(defaultDir, "Cookies"), "SQLite format 3");
    fs.writeFileSync(
      path.join(profileDir, "Local State"),
      JSON.stringify({ performance_tuning: { high_efficiency_mode: { state: 2 } } }),
    );
    fs.writeFileSync(
      path.join(defaultDir, "Preferences"),
      JSON.stringify({
        helium: { noise: { enabled: true } },
        profile: { cookie_controls_mode: 1, name: "Eren" },
      }),
    );

    // 1. Live-PID SingletonLock (pointing to current running process) prevents touching profile
    const lockPath = path.join(profileDir, "SingletonLock");
    const localHost = os.hostname().trim();
    fs.symlinkSync(`${localHost}-${process.pid}`, lockPath);
    execFileSync(process.execPath, [scriptFile], {
      env: { ...process.env, GL_PROFILE_DIR: profileDir },
    });
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(defaultDir, "Preferences"), "utf8")).helium.noise.enabled,
      true,
    );
    assert.equal(fs.existsSync(path.join(defaultDir, "Service Worker", "CacheStorage")), true);

    // 2. Stale dead-PID SingletonLock on local host is purged automatically and profile is healed!
    fs.unlinkSync(lockPath);
    fs.symlinkSync(`${localHost}-2147483646`, lockPath);
    fs.writeFileSync(path.join(profileDir, "SingletonCookie"), "stale");
    execFileSync(process.execPath, [scriptFile], {
      env: { ...process.env, GL_PROFILE_DIR: profileDir },
    });

    assert.equal(fs.existsSync(lockPath), false, "stale dead-PID SingletonLock must be removed");
    assert.equal(fs.existsSync(path.join(profileDir, "SingletonCookie")), false);
    assert.equal(fs.existsSync(path.join(defaultDir, "Service Worker", "CacheStorage")), false);
    assert.equal(fs.existsSync(path.join(defaultDir, "Service Worker", "ScriptCache")), false);
    assert.equal(fs.existsSync(path.join(defaultDir, "Code Cache", "js")), false);
    assert.equal(fs.existsSync(path.join(defaultDir, "GPUCache")), false);
    assert.equal(fs.existsSync(path.join(defaultDir, "Cookies")), true, "Cookies must never be deleted");

    const updatedLs = JSON.parse(fs.readFileSync(path.join(profileDir, "Local State"), "utf8"));
    assert.equal(updatedLs.performance_tuning.high_efficiency_mode.state, 0);

    const updated = JSON.parse(fs.readFileSync(path.join(defaultDir, "Preferences"), "utf8"));
    assert.equal(updated.helium.noise.enabled, false);
    assert.equal(updated.profile.cookie_controls_mode, 0);
    assert.equal(updated.profile.name, "Eren");
    assert.equal(updated.net.network_prediction_options, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("createBundleCache produces valid ustar tar.gz, memoizes buffers, and emits shell-safe commands", () => {
  const gz = buildTarGzEntries([
    { rel: "hello.txt", content: "bonjour", mode: 0o644 },
    { rel: "run.sh", content: "#!/bin/sh\necho ok\n", mode: 0o755 },
  ], 1700000000);
  const tar = zlib.gunzipSync(gz);
  assert.equal(tar.length % 512, 0);
  assert.equal(tar.subarray(257, 262).toString("ascii"), "ustar");
  assert.equal(tar.subarray(512, 519).toString("utf8"), "bonjour");

  const cache = createBundleCache(ROOT_DIR);
  const tar1 = cache.getFullTarGz();
  const tar2 = cache.getFullTarGz();
  assert.equal(tar1, tar2, "expected mtime-memoized tar.gz Buffer reference");

  for (const [label, payload] of [
    ["fullUpdate", cache.getFullUpdateCmd()],
    ["quickExtUpdate", cache.getQuickExtUpdateCmd()],
    ["debug1211", cache.getDebug1211Cmd()],
    ["profileRam", cache.getProfileRamCmd()],
  ]) {
    assert.ok(payload.cmd.startsWith("bash -c '"), `${label} must start with bash -c '`);
    assert.ok(payload.cmd.endsWith("'"), `${label} must end with single quote`);
    const inner = payload.cmd.slice("bash -c '".length, -1);
    assert.equal(inner.includes("'"), false, `${label} must contain zero inner single quotes for fish/zsh/bash compatibility`);
  }

  const quickCmd = cache.getQuickExtUpdateCmd().cmd;
  assert.ok(quickCmd.includes(ANTI_1211_DISABLE_FEATURES));
  assert.ok(quickCmd.includes("--disable-background-timer-throttling"));
});

// Per-file line budgets for src/*.rs. Each entry is the file's current size plus a
// deliberate headroom, so ordinary bugfixes never trip the guard. The point is to
// catch a file silently ballooning into an unmaintainable monolith -- not to fail a
// legitimate 4-line fix because it landed on a round number.
//
// When a file genuinely needs more room, raise its budget in the SAME commit that
// grows it, and say why in the commit message. Never raise it just to unblock CI.
const SRC_LINE_BUDGET = {
  "diag.rs": 150,
  "json.rs": 300,
  "kwin.rs": 300,
  "main.rs": 400,
  "native_host.rs": 550,
  "prefs.rs": 850,
  "dbus.rs": 750,
  "dbus_tests.rs": 350,
  "helium.rs": 850,
  "helium_tests.rs": 400,
};

test("Rust launcher invariants: zero dependencies, src/*.rs within per-file line budgets, anti-1211 & anti-freeze flags enforced", () => {
  const cargoToml = fs.readFileSync(path.join(ROOT_DIR, "Cargo.toml"), "utf8");
  const depSection = cargoToml.split("[dependencies]")[1]?.split(/^\[/m)[0]?.trim() || "";
  assert.equal(depSection, "", "Cargo.toml [dependencies] must remain 100% empty");

  const srcDir = path.join(ROOT_DIR, "src");
  const rsFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith(".rs")).sort();
  assert.ok(rsFiles.length >= 7);
  for (const f of rsFiles) {
    const budget = SRC_LINE_BUDGET[f];
    assert.ok(budget, `src/${f} has no entry in SRC_LINE_BUDGET; add one with deliberate headroom`);
    // Count real lines: a trailing newline would otherwise add a phantom empty line.
    const lines = fs.readFileSync(path.join(srcDir, f), "utf8").replace(/\n$/, "").split("\n").length;
    assert.ok(
      lines <= budget,
      `src/${f} has ${lines} lines, over its ${budget}-line budget. ` +
        `Split the file into a new module, or raise the budget in the same commit with a stated reason.`,
    );
  }
  // Guard against a budget being quietly inflated to a meaningless number.
  for (const [f, budget] of Object.entries(SRC_LINE_BUDGET)) {
    assert.ok(budget <= 1000, `src/${f} budget ${budget} exceeds the 1000-line hard ceiling`);
  }

  const heliumRs = fs.readFileSync(path.join(srcDir, "helium.rs"), "utf8");
  const heliumTestsRs = fs.readFileSync(path.join(srcDir, "helium_tests.rs"), "utf8");
  const heliumAllRs = heliumRs + "\\n" + heliumTestsRs;
  for (const feat of ANTI_1211_DISABLE_FEATURES.split(",")) {
    assert.ok(heliumRs.includes(`"${feat}"`), `src/helium.rs missing anti-1211 disabled feature ${feat}`);
  }
  for (const requiredFlag of [
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-client-side-phishing-detection",
    "--disable-domain-reliability",
    "--use-angle=gl-egl",
  ]) {
    assert.ok(heliumRs.includes(`"${requiredFlag}"`), `src/helium.rs missing ${requiredFlag}`);
  }
  for (const ramFeat of ["OptimizationGuideOnDeviceModel", "OnDeviceTranslation", "SafetyHub", "TabSearchFuzzySearch"]) {
    assert.ok(heliumAllRs.includes(`"${ramFeat}"`), `src/helium.rs missing RAM feature ${ramFeat}`);
  }
  const mainRs = fs.readFileSync(path.join(srcDir, "main.rs"), "utf8");
  assert.ok(mainRs.includes('"--gpu-backend=vulkan"'), "src/main.rs must support --gpu-backend=vulkan");
  assert.ok(mainRs.includes('"--gpu-backend=gl"'), "src/main.rs must support --gpu-backend=gl");

  const heliumProdRs = heliumRs.split("#[cfg(test)]")[0];
  for (const forbidden of [
    "--flush-bytecode",
    "--flush-baseline-code",
    '"Canvas2DHibernation"',
    '"IntensiveWakeUpThrottling"',
    '"MemoryPurgeOnFreeze"',
  ]) {
    assert.equal(heliumProdRs.includes(forbidden), false, `src/helium.rs must not enable ${forbidden} (causes 1211)`);
  }

  const prefsRs = fs.readFileSync(path.join(srcDir, "prefs.rs"), "utf8");
  for (const needle of [
    "has_active_singleton_lock",
    "patch_local_state_bytes",
    "high_efficiency_mode",
    "cookie_controls_mode",
    "helium_noise_enabled",
    "network_prediction_options",
    ".gl-sw-reset-v4",
  ]) {
    assert.ok(prefsRs.includes(needle), `src/prefs.rs missing ${needle}`);
  }

  const kwinRs = fs.readFileSync(path.join(srcDir, "kwin.rs"), "utf8");
  assert.ok(kwinRs.includes('rcl==="gemini-lite"'), "src/kwin.rs must match --class=gemini-lite windows");
});

test("profile-ram-startup pure helpers parse smaps_rollup, classify Chromium processes, build flags, and format A/B deltas", () => {
  const smaps = parseSmapsRollup([
    "55e0-7fff ---p 00000000 00:00 0 [rollup]",
    "Rss:              184320 kB",
    "Pss:              122880 kB",
    "Shared_Clean:      40960 kB",
    "Private_Dirty:     98304 kB",
    "Swap:                  0 kB",
  ].join("\n"));
  assert.deepEqual(smaps, {
    pssKb: 122880,
    rssKb: 184320,
    privateDirtyKb: 98304,
    sharedCleanKb: 40960,
    swapKb: 0,
  });

  assert.equal(classifyChromiumProcess("/opt/helium-browser-bin/helium --app=https://gemini.google.com/app"), "browser");
  assert.equal(classifyChromiumProcess("/opt/helium-browser-bin/helium --type=gpu-process --use-angle=gl-egl"), "gpu-process");
  assert.equal(classifyChromiumProcess("/opt/helium-browser-bin/helium --type=utility --utility-sub-type=network.mojom.NetworkService"), "network-service");
  assert.equal(classifyChromiumProcess("/opt/helium-browser-bin/helium --type=utility --utility-sub-type=storage.mojom.StorageService"), "storage-service");
  assert.equal(classifyChromiumProcess("/opt/helium-browser-bin/helium --type=renderer --extension-process"), "renderer-extension");
  assert.equal(classifyChromiumProcess("/opt/helium-browser-bin/helium --type=renderer --lang=fr"), "renderer");

  const glArgs = buildProfileLaunchArgs({ backend: "gl-egl", wayland: true, darkTheme: true, extDir: "" });
  assert.ok(glArgs.includes("--use-gl=angle"));
  assert.ok(glArgs.includes("--use-angle=gl-egl"));
  assert.ok(glArgs.includes("--disable-client-side-phishing-detection"));
  assert.ok(glArgs.includes("--ui-toolkit=fallback"));
  assert.equal(glArgs.at(-1), "--app=https://gemini.google.com/app");

  const mkRun = (gpuKb, totalKb, readyMs, glRenderer) => ({
    glRenderer,
    processCount: 6,
    totalPssKb: totalKb,
    totalPrivateDirtyKb: Math.round(totalKb * 0.8),
    totalRssKb: Math.round(totalKb * 1.3),
    byRoleKb: {
      browser: { pssKb: 90 * 1024 },
      "gpu-process": { pssKb: gpuKb },
      renderer: { pssKb: totalKb - gpuKb - 90 * 1024 },
    },
    jsHeapUsedMb: 42.5,
    domNodes: 3100,
    timingsMs: { cdpReady: 210, domContentLoaded: 650, fcp: 720, inputReady: readyMs, load: readyMs + 250 },
  });

  const glSummary = summarizeBackendRuns("gl-egl", [
    mkRun(55 * 1024, 310 * 1024, 1080, "ANGLE (AMD Radeon, OpenGL ES)"),
    mkRun(50 * 1024, 300 * 1024, 1020, "ANGLE (AMD Radeon, OpenGL ES)"),
    mkRun(60 * 1024, 320 * 1024, 1140, "ANGLE (AMD Radeon, OpenGL ES)"),
  ]);
  const vkSummary = summarizeBackendRuns("vulkan", [
    mkRun(120 * 1024, 380 * 1024, 1210, "ANGLE (AMD Radeon, Vulkan)"),
    mkRun(115 * 1024, 375 * 1024, 1190, "ANGLE (AMD Radeon, Vulkan)"),
    mkRun(130 * 1024, 390 * 1024, 1250, "ANGLE (AMD Radeon, Vulkan)"),
  ]);

  assert.equal(glSummary.totalPssMb, 310);
  assert.equal(vkSummary.totalPssMb, 380);
  assert.equal(glSummary.byRolePssMb["gpu-process"], 55);
  assert.equal(vkSummary.byRolePssMb["gpu-process"], 120);

  const report = formatComparisonReport([glSummary, vkSummary]);
  assert.ok(report.includes("Delta gl-egl vs vulkan : -70 Mo PSS total (-65 Mo gpu-process) | -130 ms prompt pret"));
});
