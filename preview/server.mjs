import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";

const BUNDLE_ROOT_FILES = ["Cargo.toml", "Makefile", "install.sh", "README.md"];
const BUNDLE_DIRS = ["src", "extension", "assets", "tests", "scripts"];

function collectBundleFiles(onlyDirs = null) {
  const files = [];
  if (!onlyDirs) {
    for (const name of BUNDLE_ROOT_FILES) {
      const abs = path.join(ROOT_DIR, name);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        files.push({ rel: name, abs, mode: name.endsWith(".sh") ? 0o755 : 0o644 });
      }
    }
  }
  for (const dir of onlyDirs || BUNDLE_DIRS) {
    const absDir = path.join(ROOT_DIR, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir).sort()) {
      const abs = path.join(absDir, entry);
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      files.push({
        rel: `${dir}/${entry}`,
        abs,
        mode: st.mode & 0o111 ? 0o755 : 0o644,
      });
    }
  }
  return files;
}

function buildTarGz(files) {
  const blocks = [];
  const mtime = Math.floor(Date.now() / 1000);

  for (const file of files) {
    const content = fs.readFileSync(file.abs);
    const header = Buffer.alloc(512, 0);
    const nameBuf = Buffer.from(file.rel, "utf8");
    nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100));

    header.write(`${file.mode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write(`${mtime.toString(8).padStart(11, "0")}\0`, 136, "ascii");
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

function buildSelfExtractingInstaller() {
  const files = collectBundleFiles();
  const payloadB64 = buildTarGz(files).toString("base64").replace(/.{1,76}/g, "$&\n");
  return `#!/usr/bin/env bash
set -euo pipefail

TMP_DIR="$(mktemp -d -t geminilite-XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Extraction de GeminiLite..."
awk '/^__GEMINILITE_ARCHIVE__$/{flag=1; next} flag' "$0" | base64 -d | tar -xzf - -C "$TMP_DIR"

chmod +x "$TMP_DIR/install.sh"
"$TMP_DIR/install.sh" "$@"
exit 0
__GEMINILITE_ARCHIVE__
${payloadB64}`;
}

function buildQuickExtUpdateCmd() {
  const extFiles = collectBundleFiles(["extension"]);
  const b64 = buildTarGz(extFiles).toString("base64");
  const ver = readExtVersion();
  // Single-quoted bash -c payload (zero inner single quotes) so it works identically in fish, zsh, and bash.
  return `bash -c 'set -e; T=$(mktemp -d); trap "rm -rf \\"$T\\"" EXIT; printf "%s" "${b64}" | base64 -d | tar -xzf - -C "$T"; "$HOME/.local/bin/gemini-lite" --close 2>/dev/null || true; pkill -TERM -f "$HOME/.local/share/gemini-lite/profile" 2>/dev/null || true; sleep 0.5; rm -rf "$HOME/.local/share/gemini-lite/extension"; mv "$T/extension" "$HOME/.local/share/gemini-lite/extension"; echo "==> Extension GeminiLite mise a jour -> v${ver}"; nohup "$HOME/.local/bin/gemini-lite" >/dev/null 2>&1 &'`;
}

function buildDebug1211Cmd() {
  const scriptPath = path.join(ROOT_DIR, "scripts", "debug-1211.mjs");
  const gzB64 = zlib.gzipSync(fs.readFileSync(scriptPath), { level: 9 }).toString("base64");
  // Single-quoted bash -c payload (zero inner single quotes) so it works identically in fish, zsh, and bash.
  return `bash -c 'set -e; T=$(mktemp -d); trap "rm -rf \\"$T\\"" EXIT; printf "%s" "${gzB64}" | base64 -d | gzip -dc > "$T/debug-1211.mjs"; node "$T/debug-1211.mjs"'`;
}

function readVersion() {
  try {
    const cargo = fs.readFileSync(path.join(ROOT_DIR, "Cargo.toml"), "utf8");
    const m = /^version\s*=\s*"([^"]+)"/m.exec(cargo);
    return m ? m[1] : "3.0.0";
  } catch {
    return "3.0.0";
  }
}

function readExtVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "extension", "manifest.json"), "utf8"));
    return manifest.version || "3.7.3";
  } catch {
    return "3.7.3";
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderHtml() {
  const version = readVersion();
  const extVersion = readExtVersion();
  const files = collectBundleFiles();
  const extCount = files.filter((f) => f.rel.startsWith("extension/")).length;
  const srcCount = files.filter((f) => f.rel.startsWith("src/")).length;
  const runCmd =
    `bash -c 'bash "$(ls -t ~/Downloads/geminilite-install*.sh ~/Téléchargements/geminilite-install*.sh 2>/dev/null | head -n1)"'`;

  const fileListHtml = files
    .map(
      (f) =>
        `<li><span class="fname">${escapeHtml(f.rel)}</span><span class="tag">${escapeHtml(f.rel.split("/")[0])}</span></li>`,
    )
    .join("");

  return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GeminiLite ${escapeHtml(version)} — Installateur CachyOS</title>
  <meta name="description" content="Installateur et mise à jour 1-clic pour GeminiLite (Rust + Helium) sur CachyOS." />
  <style>
    :root {
      --bg: #0d0f12;
      --surface: #151920;
      --surface-2: #1c222b;
      --border: #27303d;
      --text: #edf1f7;
      --muted: #9aa5b5;
      --accent: #6ea8fe;
      --accent-strong: #3b82f6;
      --ok: #34d399;
      --err: #f87171;
    }
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      max-width: 100%;
      overflow-x: hidden;
      min-height: 100vh;
      font-family: Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap {
      width: 100%;
      max-width: 780px;
      margin: 0 auto;
      padding: 28px 16px 48px;
      min-width: 0;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 20px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .logo {
      width: 42px;
      height: 42px;
      flex-shrink: 0;
      border-radius: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: grid;
      place-items: center;
    }
    .logo img { width: 26px; height: 26px; display: block; }
    h1 { font-size: 1.4rem; margin: 0; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 0.88rem; margin: 2px 0 0; }
    .ver {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
      color: var(--accent);
      background: rgba(110, 168, 254, 0.1);
      border: 1px solid rgba(110, 168, 254, 0.25);
      padding: 4px 10px;
      border-radius: 6px;
      white-space: nowrap;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 14px;
      min-width: 0;
      max-width: 100%;
    }
    .card h2 {
      font-size: 1rem;
      margin: 0 0 6px;
      font-weight: 600;
    }
    .card p {
      margin: 0 0 14px;
      color: var(--muted);
      font-size: 0.88rem;
    }
    .steps {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 12px;
      min-width: 0;
    }
    .step {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
      min-width: 0;
      max-width: 100%;
    }
    .step-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .step-head:last-child { margin-bottom: 0; }
    .step-title {
      font-weight: 600;
      font-size: 0.9rem;
    }
    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 0.86rem;
      font-weight: 500;
      padding: 8px 14px;
      border-radius: 8px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      white-space: nowrap;
      transition: background 120ms ease, border-color 120ms ease;
    }
    .btn:hover { background: #232a35; border-color: #3a4658; }
    .btn:disabled { opacity: 0.6; cursor: wait; }
    .btn-primary {
      background: var(--accent-strong);
      border-color: var(--accent-strong);
      color: #fff;
    }
    .btn-primary:hover { background: #2563eb; border-color: #2563eb; }
    .btn-ok {
      border-color: rgba(52, 211, 153, 0.5);
      color: var(--ok);
    }
    .cmd-row {
      display: flex;
      gap: 8px;
      align-items: center;
      min-width: 0;
      max-width: 100%;
    }
    code.cmd {
      flex: 1 1 auto;
      min-width: 0;
      max-width: 100%;
      display: block;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.78rem;
      background: #0a0c0f;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 11px;
      color: #dbeafe;
      overflow-x: auto;
      white-space: nowrap;
    }
    .hint {
      font-size: 0.8rem;
      color: var(--muted);
      margin-top: 8px;
    }
    .hint.ok { color: var(--ok); }
    .hint.err { color: var(--err); }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 10px;
      margin-top: 14px;
    }
    .metric {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      min-width: 0;
    }
    .metric .k { color: var(--muted); font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .metric .v { font-size: 1rem; font-weight: 600; margin-top: 2px; }
    pre.log {
      margin: 12px 0 0;
      padding: 12px;
      background: #0a0c0f;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.78rem;
      max-height: 240px;
      overflow: auto;
      color: #cbd5e1;
      display: none;
      white-space: pre-wrap;
      word-break: break-word;
    }
    pre.log.visible { display: block; }
    pre.log.ok { border-color: rgba(52, 211, 153, 0.4); }
    pre.log.err { border-color: rgba(248, 113, 113, 0.4); }
    details summary {
      cursor: pointer;
      color: var(--muted);
      font-size: 0.88rem;
      user-select: none;
    }
    details[open] summary { margin-bottom: 12px; }
    ul.files {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
      gap: 6px 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.76rem;
    }
    ul.files li {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      min-width: 0;
      padding: 5px 8px;
      background: var(--surface-2);
      border-radius: 6px;
      border: 1px solid var(--border);
    }
    .fname {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .tag { color: var(--muted); font-size: 0.7rem; flex-shrink: 0; }
  </style>
</head>
<body>
  <main class="wrap">
    <header>
      <div class="brand">
        <div class="logo"><img src="/icon.svg" alt="GeminiLite" /></div>
        <div>
          <h1>GeminiLite</h1>
          <p class="sub">Mise à jour &amp; installateur CachyOS (Rust + Helium)</p>
        </div>
      </div>
      <span class="ver">v${escapeHtml(version)} · ext ${escapeHtml(extVersion)}</span>
    </header>

    <section class="card">
      <h2>Mise à jour rapide de l'extension (sans téléchargement)</h2>
      <p>
        Pour les correctifs de l'extension (<strong>ext ${escapeHtml(extVersion)}</strong>), pas besoin de retélécharger de fichier ni de recompiler Rust :
        clique ci-dessous puis colle dans ton terminal (compatible fish, zsh et bash).
      </p>
      <div class="step">
        <div class="step-head">
          <span class="step-title">Copier la commande de mise à jour ext ${escapeHtml(extVersion)}</span>
          <button class="btn btn-primary" id="quick-ext-btn" type="button">Copier la mise à jour</button>
        </div>
        <div class="hint" id="quick-ext-status">Ferme GeminiLite, met à jour l'extension sans toucher à ton compte, puis relance l'app.</div>
      </div>
    </section>

    <section class="card">
      <h2>Diagnostic réseau (1211) en 1 clic</h2>
      <p>
        Si l'erreur <code>(1211)</code> apparaît encore après la mise à jour <strong>ext ${escapeHtml(extVersion)}</strong>,
        lance ce diagnostic dans ton terminal, envoie <code>test</code> dans Gemini puis ferme la fenêtre pour obtenir un rapport anonymisé.
      </p>
      <div class="step">
        <div class="step-head">
          <span class="step-title">Capturer les cookies bloqués et la réponse StreamGenerate</span>
          <button class="btn" id="debug-1211-btn" type="button">Copier le diagnostic (1211)</button>
        </div>
        <div class="hint" id="debug-1211-status">Compatible fish, zsh et bash. Aucune valeur de cookie ni donnée personnelle n'est affichée.</div>
      </div>
    </section>

    <section class="card">
      <details>
        <summary>Installation complète / mise à jour du binaire Rust (geminilite-install.sh)</summary>
        <p>À utiliser seulement lors d'une première installation ou quand le lanceur Rust a été modifié.</p>
        <div class="steps">
          <div class="step">
            <div class="step-head">
              <span class="step-title">1. Télécharger le script tout-en-un</span>
              <a class="btn" href="/download/geminilite-install.sh" download="geminilite-install.sh">
                Télécharger geminilite-install.sh
              </a>
            </div>
          </div>
          <div class="step">
            <div class="step-head">
              <span class="step-title">2. Lancer dans un terminal CachyOS</span>
              <button class="btn" id="copy-btn" type="button">Copier</button>
            </div>
            <div class="cmd-row">
              <code class="cmd" id="run-cmd">${escapeHtml(runCmd)}</code>
            </div>
          </div>
        </div>
      </details>

      <div class="meta-grid">
        <div class="metric"><div class="k">Lanceur Rust</div><div class="v">${srcCount} fichiers</div></div>
        <div class="metric"><div class="k">Extension MV3</div><div class="v">${extCount} fichiers</div></div>
        <div class="metric"><div class="k">Cible</div><div class="v">CachyOS / Wayland</div></div>
      </div>
    </section>

    <section class="card">
      <div class="step-head" style="margin-bottom: 6px;">
        <h2 style="margin: 0;">Vérification de l'extension</h2>
        <button class="btn" id="test-btn" type="button">Lancer les tests</button>
      </div>
      <p style="margin-bottom: 0;">Exécute <code>node tests/extension.test.js</code> sur les fichiers actuels du projet.</p>
      <pre class="log" id="test-log"></pre>
    </section>

    <section class="card">
      <details>
        <summary>Contenu embarqué (${files.length} fichiers)</summary>
        <ul class="files">${fileListHtml}</ul>
      </details>
    </section>
  </main>

  <script>
    async function copyText(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch (_) {}
      }
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand("copy"); } catch (_) {}
      document.body.removeChild(ta);
      return ok;
    }

    const quickBtn = document.getElementById("quick-ext-btn");
    const quickStatus = document.getElementById("quick-ext-status");
    quickBtn.addEventListener("click", async () => {
      quickBtn.disabled = true;
      quickBtn.textContent = "Préparation...";
      try {
        const res = await fetch("/api/ext-update-cmd", { cache: "no-store" });
        const data = await res.json();
        const ok = await copyText(data.cmd);
        if (ok) {
          quickBtn.textContent = "Copié ! Colle dans ton terminal";
          quickStatus.textContent = "Commande copiée (ext " + data.extVersion + "). Fais Ctrl+Shift+V puis Entrée dans ton terminal.";
          quickStatus.className = "hint ok";
        } else {
          quickBtn.textContent = "Échec copie";
          quickStatus.textContent = "Copie bloquée par le navigateur — utilise le téléchargement geminilite-install.sh ci-dessous.";
          quickStatus.className = "hint err";
        }
      } catch (err) {
        quickBtn.textContent = "Erreur";
        quickStatus.textContent = String(err);
        quickStatus.className = "hint err";
      } finally {
        quickBtn.disabled = false;
        setTimeout(() => { quickBtn.textContent = "Copier la mise à jour"; }, 3000);
      }
    });

    const debugBtn = document.getElementById("debug-1211-btn");
    const debugStatus = document.getElementById("debug-1211-status");
    debugBtn.addEventListener("click", async () => {
      debugBtn.disabled = true;
      debugBtn.textContent = "Préparation...";
      try {
        const res = await fetch("/api/debug-1211-cmd", { cache: "no-store" });
        const data = await res.json();
        const ok = await copyText(data.cmd);
        if (ok) {
          debugBtn.textContent = "Copié ! Colle dans ton terminal";
          debugStatus.textContent = "Diagnostic copié. Colle-le dans ton terminal, envoie \\"test\\" dans Gemini, puis ferme la fenêtre.";
          debugStatus.className = "hint ok";
        } else {
          debugBtn.textContent = "Échec copie";
          debugStatus.textContent = "Copie bloquée par le navigateur.";
          debugStatus.className = "hint err";
        }
      } catch (err) {
        debugBtn.textContent = "Erreur";
        debugStatus.textContent = String(err);
        debugStatus.className = "hint err";
      } finally {
        debugBtn.disabled = false;
        setTimeout(() => { debugBtn.textContent = "Copier le diagnostic (1211)"; }, 3000);
      }
    });

    const copyBtn = document.getElementById("copy-btn");
    const runCmd = document.getElementById("run-cmd").textContent;
    copyBtn.addEventListener("click", async () => {
      const ok = await copyText(runCmd);
      copyBtn.textContent = ok ? "Copié" : "Sélectionner";
      setTimeout(() => { copyBtn.textContent = "Copier"; }, 1800);
    });

    const testBtn = document.getElementById("test-btn");
    const testLog = document.getElementById("test-log");
    testBtn.addEventListener("click", async () => {
      testBtn.disabled = true;
      testBtn.textContent = "Exécution...";
      testLog.className = "log visible";
      testLog.textContent = "Lancement de la suite de tests...";
      try {
        const res = await fetch("/api/test", { method: "POST" });
        const data = await res.json();
        testLog.textContent = data.output || "(aucune sortie)";
        testLog.className = "log visible " + (data.ok ? "ok" : "err");
      } catch (err) {
        testLog.textContent = String(err);
        testLog.className = "log visible err";
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = "Lancer les tests";
      }
    });
  </script>
</body>
</html>`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderHtml());
    return;
  }

  if (url.pathname === "/icon.svg" && req.method === "GET") {
    const iconPath = path.join(ROOT_DIR, "assets", "gemini-lite.svg");
    if (fs.existsSync(iconPath)) {
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end(fs.readFileSync(iconPath));
      return;
    }
    res.writeHead(404);
    res.end();
    return;
  }

  if (url.pathname === "/api/ext-update-cmd" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ extVersion: readExtVersion(), cmd: buildQuickExtUpdateCmd() }));
    return;
  }

  if (url.pathname === "/api/debug-1211-cmd" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ extVersion: readExtVersion(), cmd: buildDebug1211Cmd() }));
    return;
  }

  if (url.pathname === "/download/geminilite-install.sh" && req.method === "GET") {
    const script = buildSelfExtractingInstaller();
    res.writeHead(200, {
      "Content-Type": "text/x-shellscript; charset=utf-8",
      "Content-Disposition": 'attachment; filename="geminilite-install.sh"',
      "Cache-Control": "no-store",
    });
    res.end(script);
    return;
  }

  if (url.pathname === "/api/test" && req.method === "POST") {
    execFile(
      process.execPath,
      [path.join(ROOT_DIR, "tests", "extension.test.js")],
      { cwd: ROOT_DIR, timeout: 15000 },
      (err, stdout, stderr) => {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: !err,
            output: [stdout, stderr].filter(Boolean).join("\n").trim(),
          }),
        );
      },
    );
    return;
  }

  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

server.listen(PORT, HOST, () => {
  console.log(`GeminiLite installer server listening on http://${HOST}:${PORT}`);
});
