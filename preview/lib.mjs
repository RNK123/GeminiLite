import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const BUNDLE_ROOT_FILES = ["Cargo.toml", "Makefile", "install.sh", "README.md"];
export const BUNDLE_DIRS = ["src", "extension", "assets", "tests", "scripts"];
export const ANTI_1211_DISABLE_FEATURES =
  "HeliumNoise,HeliumNoiseCanvas,HeliumNoiseAudio,HeliumNoiseCpuCores,ForceThirdPartyCookieBlocking,InfiniteTabsFreezing,CalculateNativeWinOcclusion,EnableBoundSessionCredentials,DeviceBoundSessions,BlockV8OptimizerOnUnfamiliarSites";
export const DISABLED_EXT_IDS = [
  "blockjmkbacgjkknlgpkjjiijinjdanf",
  "jfnekidfgkhnfagaabpddmioknbjglgp",
];

const PROFILE_PATCH_RULES = {
  markerFile: ".gl-anti1211-v3",
  markerContent: "v3.9.0\n",
  lockFiles: ["SingletonLock", "SingletonCookie", "SingletonSocket"],
  cacheDirs: [
    ["Service Worker", "CacheStorage"],
    ["Service Worker", "ScriptCache"],
    ["Code Cache", "js"],
    ["GPUCache"],
  ],
  disabledExtPatch: { state: 0, disable_reasons: [1], preferences: {} },
  localStateSet: [["performance_tuning", "high_efficiency_mode", "state", 0]],
  prefsSet: [
    ["helium", "noise", "enabled", false],
    ["profile", "cookie_controls_mode", 0],
    ["net", "network_prediction_options", 0],
  ],
};

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function applyPathSet(root, entries) {
  for (const entry of entries) {
    let cur = root;
    for (let i = 0; i < entry.length - 2; i++) {
      const key = entry[i];
      if (!isPlainObject(cur[key])) cur[key] = {};
      cur = cur[key];
    }
    cur[entry[entry.length - 2]] = entry[entry.length - 1];
  }
}

/**
 * Pure anti-1211 + zero-bloat Preferences object patcher.
 * Preserves all unrelated keys while enforcing:
 *   - helium.noise.enabled = false (prevents BotGuard/WAA canvas/audio/CPU noise -> error 1211)
 *   - profile.cookie_controls_mode = 0 (allows Google cross-domain auth/WAA cookies)
 *   - net.network_prediction_options = 0 (restores DNS/TLS preconnect)
 *   - built-in uBlock & extstore_fixups disabled in isolated profile
 */
export function patchPreferencesObject(input) {
  if (!isPlainObject(input)) {
    throw new TypeError("Preferences root must be a JSON object");
  }
  const out = structuredClone(input);

  if (!isPlainObject(out.extensions)) out.extensions = {};
  if (!isPlainObject(out.extensions.settings)) out.extensions.settings = {};
  for (const id of DISABLED_EXT_IDS) {
    const cur = isPlainObject(out.extensions.settings[id]) ? out.extensions.settings[id] : {};
    out.extensions.settings[id] = {
      ...cur,
      ...structuredClone(PROFILE_PATCH_RULES.disabledExtPatch),
    };
  }

  applyPathSet(out, PROFILE_PATCH_RULES.prefsSet);
  return out;
}

/**
 * Pure Local State patcher disabling Helium's default Memory Saver tab freezing
 * (`performance_tuning.high_efficiency_mode.state = 0`) so hidden/minimized Gemini tabs
 * keep `accounts.google.com/RotateCookies` and BotGuard WAA renewal alive.
 */
export function patchLocalStateObject(input) {
  if (!isPlainObject(input)) {
    throw new TypeError("Local State root must be a JSON object");
  }
  const out = structuredClone(input);
  applyPathSet(out, PROFILE_PATCH_RULES.localStateSet);
  return out;
}

export function buildProfilePatcherScripts() {
  const rulesJson = JSON.stringify(PROFILE_PATCH_RULES);
  const extIdsJson = JSON.stringify(DISABLED_EXT_IDS);
  const nodeScript = `import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DISABLED_EXT_IDS = ${extIdsJson};
const PROFILE_PATCH_RULES = ${rulesJson};
${isPlainObject}
${applyPathSet}
${patchPreferencesObject.toString().replace(/^export /, "")}
${patchLocalStateObject.toString().replace(/^export /, "")}

const profileDir = process.env.GL_PROFILE_DIR || path.join(os.homedir(), ".local", "share", "gemini-lite", "profile");
const lockPath = path.join(profileDir, "SingletonLock");
let lockExists = false;
try {
  fs.lstatSync(lockPath);
  lockExists = true;
} catch {}

if (lockExists) {
  let staleDeadPid = false;
  try {
    const target = fs.readlinkSync(lockPath);
    const dash = target.lastIndexOf("-");
    if (dash > 0) {
      const host = target.slice(0, dash);
      const pid = Number(target.slice(dash + 1));
      const localHost = os.hostname().trim();
      if (localHost && host === localHost && Number.isInteger(pid) && pid > 0) {
        if (fs.existsSync("/proc")) {
          staleDeadPid = !fs.existsSync("/proc/" + pid);
        } else {
          try { process.kill(pid, 0); } catch (e) { if (e && e.code === "ESRCH") staleDeadPid = true; }
        }
      }
    }
  } catch {}
  if (!staleDeadPid) process.exit(0);
  for (const name of PROFILE_PATCH_RULES.lockFiles) {
    fs.rmSync(path.join(profileDir, name), { force: true });
  }
}

const defaultDir = path.join(profileDir, "Default");
fs.mkdirSync(defaultDir, { recursive: true });
for (const parts of PROFILE_PATCH_RULES.cacheDirs) {
  fs.rmSync(path.join(defaultDir, ...parts), { recursive: true, force: true });
}
fs.writeFileSync(path.join(profileDir, PROFILE_PATCH_RULES.markerFile), PROFILE_PATCH_RULES.markerContent);

const writeAtomicJson = (targetPath, obj) => {
  const tmp = targetPath + ".gl." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, targetPath);
};

const readJsonObject = (targetPath) => {
  if (!fs.existsSync(targetPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const localStatePath = path.join(profileDir, "Local State");
const ls = readJsonObject(localStatePath);
if (ls) writeAtomicJson(localStatePath, patchLocalStateObject(ls));

const prefsPath = path.join(defaultDir, "Preferences");
const prefs = readJsonObject(prefsPath);
if (!prefs) process.exit(0);
writeAtomicJson(prefsPath, patchPreferencesObject(prefs));
`;

  const pythonScript = `import json, os, shutil, socket, sys
from pathlib import Path

DISABLED_EXT_IDS = json.loads(${JSON.stringify(extIdsJson)})
RULES = json.loads(${JSON.stringify(rulesJson)})

profile = Path(os.environ.get("GL_PROFILE_DIR") or (Path.home() / ".local/share/gemini-lite/profile"))
lock = profile / "SingletonLock"
if lock.is_symlink() or lock.exists():
    stale_dead_pid = False
    try:
        host, pid_s = os.readlink(lock).rsplit("-", 1)
        pid = int(pid_s)
        if host == socket.gethostname().strip() and pid > 0 and Path("/proc").is_dir():
            stale_dead_pid = not Path(f"/proc/{pid}").exists()
    except Exception:
        pass
    if not stale_dead_pid:
        sys.exit(0)
    for name in RULES["lockFiles"]:
        try:
            (profile / name).unlink()
        except FileNotFoundError:
            pass

default_dir = profile / "Default"
default_dir.mkdir(parents=True, exist_ok=True)
for parts in RULES["cacheDirs"]:
    shutil.rmtree(default_dir.joinpath(*parts), ignore_errors=True)
(profile / RULES["markerFile"]).write_text(RULES["markerContent"], encoding="utf-8")

def write_atomic(path_obj, payload):
    tmp = path_obj.with_name(f"{path_obj.name}.gl.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path_obj)

def read_json_obj(path_obj):
    if not path_obj.exists():
        return {}
    try:
        parsed = json.loads(path_obj.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None

def apply_path_set(root, entries):
    for entry in entries:
        cur = root
        for key in entry[:-2]:
            nxt = cur.setdefault(key, {})
            if not isinstance(nxt, dict):
                return False
            cur = nxt
        cur[entry[-2]] = entry[-1]
    return True

ls_path = profile / "Local State"
ls_obj = read_json_obj(ls_path)
if ls_obj is not None and apply_path_set(ls_obj, RULES["localStateSet"]):
    write_atomic(ls_path, ls_obj)

prefs_path = default_dir / "Preferences"
obj = read_json_obj(prefs_path)
if obj is None:
    sys.exit(0)

ext = obj.setdefault("extensions", {})
if not isinstance(ext, dict): sys.exit(0)
settings = ext.setdefault("settings", {})
if not isinstance(settings, dict): sys.exit(0)
for eid in DISABLED_EXT_IDS:
    cur = settings.get(eid) if isinstance(settings.get(eid), dict) else {}
    cur.update(RULES["disabledExtPatch"])
    settings[eid] = cur

if not apply_path_set(obj, RULES["prefsSet"]):
    sys.exit(0)
write_atomic(prefs_path, obj)
`;

  return { nodeScript, pythonScript };
}

export function collectBundleFiles(rootDir, onlyDirs = null) {
  const files = [];
  if (!onlyDirs) {
    for (const name of BUNDLE_ROOT_FILES) {
      const abs = path.join(rootDir, name);
      if (!fs.existsSync(abs)) continue;
      const st = fs.statSync(abs);
      if (st.isFile()) {
        files.push({
          rel: name,
          abs,
          size: st.size,
          mtimeMs: Math.trunc(st.mtimeMs),
          mode: name.endsWith(".sh") ? 0o755 : 0o644,
        });
      }
    }
  }
  for (const dir of onlyDirs || BUNDLE_DIRS) {
    const absDir = path.join(rootDir, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir).sort()) {
      const abs = path.join(absDir, entry);
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      files.push({
        rel: `${dir}/${entry}`,
        abs,
        size: st.size,
        mtimeMs: Math.trunc(st.mtimeMs),
        mode: st.mode & 0o111 ? 0o755 : 0o644,
      });
    }
  }
  return files;
}

export function computeFilesSignature(files) {
  let maxMtime = 0;
  let totalBytes = 0;
  for (const f of files) {
    if (f.mtimeMs > maxMtime) maxMtime = f.mtimeMs;
    totalBytes += f.size;
  }
  return `${files.length}:${totalBytes}:${maxMtime}`;
}

export function buildTarGzEntries(entries, mtimeSec = Math.floor(Date.now() / 1000)) {
  const blocks = [];

  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content)
      ? entry.content
      : typeof entry.content === "string"
        ? Buffer.from(entry.content, "utf8")
        : fs.readFileSync(entry.abs);
    const mode = entry.mode ?? 0o644;

    const header = Buffer.alloc(512, 0);
    const nameBuf = Buffer.from(entry.rel, "utf8");
    if (nameBuf.length > 100) {
      throw new RangeError(`Tar entry path exceeds 100 bytes: ${entry.rel}`);
    }
    nameBuf.copy(header, 0, 0, nameBuf.length);

    header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write(`${mtimeSec.toString(8).padStart(11, "0")}\0`, 136, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");

    blocks.push(header);
    if (content.length > 0) {
      blocks.push(content);
      const rem = content.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }

  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks), { level: 9 });
}

export function readVersions(rootDir) {
  let version = "3.0.0";
  let extVersion = "3.9.0";
  try {
    const cargo = fs.readFileSync(path.join(rootDir, "Cargo.toml"), "utf8");
    const pkgMatch = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(cargo);
    const m = pkgMatch ? /^version\s*=\s*"([^"]+)"/m.exec(pkgMatch[1]) : null;
    if (m) version = m[1];
  } catch {}
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(rootDir, "extension", "manifest.json"), "utf8"),
    );
    if (manifest.version) extVersion = manifest.version;
  } catch {}
  return { version, extVersion };
}

export function createBundleCache(rootDir) {
  let fullCache = { sig: "", tarGz: null, installerSh: "", fullCmd: "", files: [] };
  let quickCache = { sig: "", cmd: "", extVersion: "" };
  let debugCache = { mtimeMs: -1, cmd: "" };
  let profileCache = { mtimeMs: -1, cmd: "" };

  function ensureFull() {
    const files = collectBundleFiles(rootDir);
    const sig = computeFilesSignature(files);
    if (sig === fullCache.sig && fullCache.tarGz) {
      return fullCache;
    }
    const { version, extVersion } = readVersions(rootDir);
    const tarGz = buildTarGzEntries(files);
    const b64 = tarGz.toString("base64");
    const wrappedB64 = b64.replace(/.{1,76}/g, "$&\n");
    const installerSh = `#!/usr/bin/env bash
set -euo pipefail

TMP_DIR="$(mktemp -d -t geminilite-XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Extraction de GeminiLite v${version} (ext v${extVersion})..."
awk '/^__GEMINILITE_ARCHIVE__$/{flag=1; next} flag' "$0" | base64 -d | tar -xzf - -C "$TMP_DIR"

chmod +x "$TMP_DIR/install.sh"
"$TMP_DIR/install.sh" "$@"
exit 0
__GEMINILITE_ARCHIVE__
${wrappedB64}`;

    // Single-quoted bash -c payload (zero inner single quotes) for fish, zsh, and bash.
    const fullCmd = `bash -c 'set -e; T=$(mktemp -d); trap "rm -rf \\"$T\\"" EXIT; printf "%s" "${b64}" | base64 -d | tar -xzf - -C "$T"; chmod +x "$T/install.sh"; "$T/install.sh" --launch'`;

    fullCache = { sig, tarGz, installerSh, fullCmd, files };
    return fullCache;
  }

  function getQuickExtUpdateCmd() {
    const extFiles = collectBundleFiles(rootDir, ["extension"]);
    const sig = computeFilesSignature(extFiles);
    const { extVersion } = readVersions(rootDir);
    if (sig === quickCache.sig && extVersion === quickCache.extVersion && quickCache.cmd) {
      return { extVersion, cmd: quickCache.cmd };
    }
    const { nodeScript, pythonScript } = buildProfilePatcherScripts();
    const entries = [
      ...extFiles,
      { rel: "patch-prefs.mjs", content: nodeScript, mode: 0o644 },
      { rel: "patch-prefs.py", content: pythonScript, mode: 0o644 },
    ];
    const b64 = buildTarGzEntries(entries).toString("base64");

    // Single-quoted bash -c payload (zero inner single quotes) for fish, zsh, and bash.
    const cmd =
      `bash -c 'set -e; T=$(mktemp -d); trap "rm -rf \\"$T\\"" EXIT; ` +
      `P="$HOME/.local/share/gemini-lite/profile"; ` +
      `printf "%s" "${b64}" | base64 -d | tar -xzf - -C "$T"; ` +
      `"$HOME/.local/bin/gemini-lite" --close 2>/dev/null || true; ` +
      `pkill -TERM -f "$P" 2>/dev/null || true; ` +
      `for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do pgrep -f "$P" >/dev/null 2>&1 || break; sleep 0.2; done; ` +
      `mkdir -p "$HOME/.local/share/gemini-lite"; ` +
      `rm -rf "$HOME/.local/share/gemini-lite/extension"; ` +
      `mv "$T/extension" "$HOME/.local/share/gemini-lite/extension"; ` +
      `if command -v node >/dev/null 2>&1; then node "$T/patch-prefs.mjs"; ` +
      `elif command -v python3 >/dev/null 2>&1; then python3 "$T/patch-prefs.py"; fi; ` +
      `echo "==> Correctif anti-1211 applique + Extension GeminiLite v${extVersion}"; ` +
      `HELIUM_USER_FLAGS="--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=${ANTI_1211_DISABLE_FEATURES}" nohup "$HOME/.local/bin/gemini-lite" >/dev/null 2>&1 &'`;

    quickCache = { sig, cmd, extVersion };
    return { extVersion, cmd };
  }

  function getDebug1211Cmd() {
    const scriptPath = path.join(rootDir, "scripts", "debug-1211.mjs");
    let st;
    try {
      st = fs.statSync(scriptPath);
    } catch (e) {
      if (e && e.code === "ENOENT") return "echo 'debug-1211.mjs introuvable' >&2; exit 1";
      throw e;
    }
    const mtimeMs = Math.trunc(st.mtimeMs);
    if (mtimeMs === debugCache.mtimeMs && debugCache.cmd) {
      return debugCache.cmd;
    }
    const gzB64 = zlib.gzipSync(fs.readFileSync(scriptPath), { level: 9 }).toString("base64");
    const cmd = `bash -c 'set -e; T=$(mktemp -d); trap "rm -rf \\"$T\\"" EXIT; printf "%s" "${gzB64}" | base64 -d | gzip -dc > "$T/debug-1211.mjs"; node "$T/debug-1211.mjs"'`;
    debugCache = { mtimeMs, cmd };
    return cmd;
  }

  function getProfileRamCmd() {
    const scriptPath = path.join(rootDir, "scripts", "profile-ram-startup.mjs");
    let st;
    try {
      st = fs.statSync(scriptPath);
    } catch (e) {
      if (e && e.code === "ENOENT") return "echo 'profile-ram-startup.mjs introuvable' >&2; exit 1";
      throw e;
    }
    const mtimeMs = Math.trunc(st.mtimeMs);
    if (mtimeMs === profileCache.mtimeMs && profileCache.cmd) {
      return profileCache.cmd;
    }
    const gzB64 = zlib.gzipSync(fs.readFileSync(scriptPath), { level: 9 }).toString("base64");
    const cmd = `bash -c 'set -e; T=$(mktemp -d); trap "rm -rf \\"$T\\"" EXIT; printf "%s" "${gzB64}" | base64 -d | gzip -dc > "$T/profile-ram-startup.mjs"; node "$T/profile-ram-startup.mjs"'`;
    profileCache = { mtimeMs, cmd };
    return cmd;
  }

  return {
    getVersions: () => readVersions(rootDir),
    getBundleFiles: () => ensureFull().files,
    getFullTarGz: () => ensureFull().tarGz,
    getSelfExtractingInstaller: () => ensureFull().installerSh,
    getFullUpdateCmd: () => ({ ...readVersions(rootDir), cmd: ensureFull().fullCmd }),
    getQuickExtUpdateCmd,
    getDebug1211Cmd: () => ({ ...readVersions(rootDir), cmd: getDebug1211Cmd() }),
    getProfileRamCmd: () => ({ ...readVersions(rootDir), cmd: getProfileRamCmd() }),
  };
}
