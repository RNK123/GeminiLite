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
  patchPreferencesObject,
} from "../preview/lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

test("patchPreferencesObject enforces anti-1211 prefs while preserving unrelated keys", () => {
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
});

test("buildProfilePatcherScripts purges tainted SW cache, preserves Cookies, and respects SingletonLock", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gl-patch-ut-"));
  try {
    const { nodeScript } = buildProfilePatcherScripts();
    const scriptFile = path.join(tmpRoot, "patch-prefs.mjs");
    fs.writeFileSync(scriptFile, nodeScript);

    const profileDir = path.join(tmpRoot, "profile");
    const defaultDir = path.join(profileDir, "Default");
    fs.mkdirSync(path.join(defaultDir, "Service Worker", "CacheStorage", "entry"), { recursive: true });
    fs.mkdirSync(path.join(defaultDir, "Service Worker", "ScriptCache", "entry"), { recursive: true });
    fs.writeFileSync(path.join(defaultDir, "Cookies"), "SQLite format 3");
    fs.writeFileSync(
      path.join(defaultDir, "Preferences"),
      JSON.stringify({
        helium: { noise: { enabled: true } },
        profile: { cookie_controls_mode: 1, name: "Eren" },
      }),
    );

    // 1. Dangling SingletonLock symlink prevents touching the profile while Helium is running
    const lockPath = path.join(profileDir, "SingletonLock");
    fs.symlinkSync("cachyos-99999", lockPath);
    execFileSync(process.execPath, [scriptFile], {
      env: { ...process.env, GL_PROFILE_DIR: profileDir },
    });
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(defaultDir, "Preferences"), "utf8")).helium.noise.enabled,
      true,
    );
    assert.equal(fs.existsSync(path.join(defaultDir, "Service Worker", "CacheStorage")), true);

    // 2. Unlocked profile is healed atomically while keeping Cookies intact
    fs.unlinkSync(lockPath);
    execFileSync(process.execPath, [scriptFile], {
      env: { ...process.env, GL_PROFILE_DIR: profileDir },
    });

    assert.equal(fs.existsSync(path.join(defaultDir, "Service Worker", "CacheStorage")), false);
    assert.equal(fs.existsSync(path.join(defaultDir, "Service Worker", "ScriptCache")), false);
    assert.equal(fs.existsSync(path.join(defaultDir, "Cookies")), true);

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
  ]) {
    assert.ok(payload.cmd.startsWith("bash -c '"), `${label} must start with bash -c '`);
    assert.ok(payload.cmd.endsWith("'"), `${label} must end with single quote`);
    const inner = payload.cmd.slice("bash -c '".length, -1);
    assert.equal(inner.includes("'"), false, `${label} must contain zero inner single quotes for fish/zsh/bash compatibility`);
  }

  assert.ok(cache.getQuickExtUpdateCmd().cmd.includes(ANTI_1211_DISABLE_FEATURES));
});

test("Rust launcher invariants: zero dependencies, all src/*.rs < 770 lines, anti-1211 flags & prefs present", () => {
  const cargoToml = fs.readFileSync(path.join(ROOT_DIR, "Cargo.toml"), "utf8");
  const depSection = cargoToml.split("[dependencies]")[1]?.split(/^\[/m)[0]?.trim() || "";
  assert.equal(depSection, "", "Cargo.toml [dependencies] must remain 100% empty");

  const srcDir = path.join(ROOT_DIR, "src");
  const rsFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith(".rs")).sort();
  assert.ok(rsFiles.length >= 7);
  for (const f of rsFiles) {
    const lines = fs.readFileSync(path.join(srcDir, f), "utf8").split("\n").length;
    assert.ok(lines < 770, `src/${f} has ${lines} lines (must be < 770 per GEMINI.md)`);
  }

  const heliumRs = fs.readFileSync(path.join(srcDir, "helium.rs"), "utf8");
  for (const feat of ANTI_1211_DISABLE_FEATURES.split(",")) {
    assert.ok(heliumRs.includes(`"${feat}"`), `src/helium.rs missing anti-1211 disabled feature ${feat}`);
  }

  const prefsRs = fs.readFileSync(path.join(srcDir, "prefs.rs"), "utf8");
  for (const needle of [
    "cookie_controls_mode",
    "helium_noise_enabled",
    "network_prediction_options",
    ".gl-anti1211-v2",
  ]) {
    assert.ok(prefsRs.includes(needle), `src/prefs.rs missing ${needle}`);
  }

  const kwinRs = fs.readFileSync(path.join(srcDir, "kwin.rs"), "utf8");
  assert.ok(kwinRs.includes('rcl==="gemini-lite"'), "src/kwin.rs must match --class=gemini-lite windows");
});
