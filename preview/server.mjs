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
const BUNDLE_DIRS = ["src", "extension", "assets", "tests"];

function collectBundleFiles() {
  const files = [];
  for (const name of BUNDLE_ROOT_FILES) {
    const abs = path.join(ROOT_DIR, name);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      files.push({ rel: name, abs, mode: name.endsWith(".sh") ? 0o755 : 0o644 });
    }
  }
  for (const dir of BUNDLE_DIRS) {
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
    return manifest.version || "3.7.1";
  } catch {
    return "3.7.1";
  }
}

function renderHtml() {
  const version = readVersion();
  const extVersion = readExtVersion();
  const files = collectBundleFiles();
  const extCount = files.filter((f) => f.rel.startsWith("extension/")).length;
  const srcCount = files.filter((f) => f.rel.startsWith("src/")).length;
  const runCmd =
    'bash "$(ls -t ~/Downloads/geminilite-install*.sh ~/Téléchargements/geminilite-install*.sh 2>/dev/null | head -n1)"';

  const fileListHtml = files
    .map(
      (f) =>
        `<li><span>${f.rel}</span><span class="tag">${f.rel.split("/")[0]}</span></li>`,
    )
    .join("");

  return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GeminiLite ${version} — Installateur CachyOS</title>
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
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap {
      max-width: 820px;
      margin: 0 auto;
      padding: 40px 20px 64px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 28px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 14px;
    }
    .logo {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: grid;
      place-items: center;
    }
    .logo img { width: 28px; height: 28px; }
    h1 { font-size: 1.55rem; margin: 0; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 0.92rem; margin: 2px 0 0; }
    .ver {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.82rem;
      color: var(--accent);
      background: rgba(110, 168, 254, 0.1);
      border: 1px solid rgba(110, 168, 254, 0.25);
      padding: 4px 10px;
      border-radius: 6px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px;
      margin-bottom: 18px;
    }
    .card h2 {
      font-size: 1.05rem;
      margin: 0 0 8px;
      font-weight: 600;
    }
    .card p {
      margin: 0 0 16px;
      color: var(--muted);
      font-size: 0.93rem;
    }
    .steps {
      display: grid;
      gap: 14px;
    }
    .step {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
    }
    .step-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .step-title {
      font-weight: 600;
      font-size: 0.94rem;
    }
    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 0.9rem;
      font-weight: 500;
      padding: 9px 15px;
      border-radius: 8px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      transition: background 120ms ease, border-color 120ms ease;
    }
    .btn:hover { background: #232a35; border-color: #3a4658; }
    .btn-primary {
      background: var(--accent-strong);
      border-color: var(--accent-strong);
      color: #fff;
    }
    .btn-primary:hover { background: #2563eb; border-color: #2563eb; }
    .cmd-row {
      display: flex;
      gap: 8px;
      align-items: stretch;
    }
    code.cmd {
      flex: 1;
      display: block;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.83rem;
      background: #0a0c0f;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      color: #dbeafe;
      overflow-x: auto;
      white-space: nowrap;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      margin-top: 14px;
    }
    .metric {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .metric .k { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .metric .v { font-size: 1.1rem; font-weight: 600; margin-top: 2px; }
    pre.log {
      margin: 12px 0 0;
      padding: 12px;
      background: #0a0c0f;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
      max-height: 240px;
      overflow: auto;
      color: #cbd5e1;
      display: none;
    }
    pre.log.visible { display: block; }
    pre.log.ok { border-color: rgba(52, 211, 153, 0.4); }
    pre.log.err { border-color: rgba(248, 113, 113, 0.4); }
    details summary {
      cursor: pointer;
      color: var(--muted);
      font-size: 0.9rem;
      user-select: none;
    }
    ul.files {
      list-style: none;
      margin: 12px 0 0;
      padding: 0;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 6px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
    }
    ul.files li {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 5px 8px;
      background: var(--surface-2);
      border-radius: 6px;
      border: 1px solid var(--border);
    }
    .tag { color: var(--muted); font-size: 0.72rem; }
  </style>
</head>
<body>
  <main class="wrap">
    <header>
      <div class="brand">
        <div class="logo"><img src="/icon.svg" alt="GeminiLite" /></div>
        <div>
          <h1>GeminiLite</h1>
          <p class="sub">Installateur &amp; mise à jour CachyOS (Rust + Helium)</p>
        </div>
      </div>
      <span class="ver">v${version} · ext ${extVersion}</span>
    </header>

    <section class="card">
      <h2>Mettre à jour ou installer sur CachyOS en 2 clics</h2>
      <p>
        Le fichier <strong>geminilite-install.sh</strong> embarque tout le projet actuel. Il vérifie les prérequis,
        ferme proprement GeminiLite s'il tourne déjà, compile, met à jour le binaire et l'extension sans toucher à ton profil connecté, puis relance l'app.
      </p>

      <div class="steps">
        <div class="step">
          <div class="step-head">
            <span class="step-title">1. Télécharger le script tout-en-un</span>
            <a class="btn btn-primary" href="/download/geminilite-install.sh" download="geminilite-install.sh">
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
            <code class="cmd" id="run-cmd">${runCmd}</code>
          </div>
        </div>
      </div>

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
        <summary>Contenu embarqué dans geminilite-install.sh (${files.length} fichiers)</summary>
        <ul class="files">${fileListHtml}</ul>
      </details>
    </section>
  </main>

  <script>
    const copyBtn = document.getElementById("copy-btn");
    const runCmd = document.getElementById("run-cmd").textContent;
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(runCmd);
        copyBtn.textContent = "Copié";
        setTimeout(() => { copyBtn.textContent = "Copier"; }, 1800);
      } catch {
        copyBtn.textContent = "Sélectionner";
      }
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
