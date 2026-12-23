import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBundleCache } from "./lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";

const APP_TITLE = "GeminiLite";
const APP_DESCRIPTION =
  "Installateur et hub de mise à jour CachyOS pour le client natif Rust + Helium de Google Gemini.";

const cache = createBundleCache(ROOT_DIR);
let cachedIcon = null;
let iconChecked = false;

function getIconBytes() {
  if (iconChecked) return cachedIcon;
  iconChecked = true;
  const iconPath = path.join(ROOT_DIR, "assets", "gemini-lite.svg");
  if (!fs.existsSync(iconPath)) {
    cachedIcon = null;
    return null;
  }
  cachedIcon = fs.readFileSync(iconPath);
  return cachedIcon;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderHtml() {
  const { version, extVersion } = cache.getVersions();
  const files = cache.getBundleFiles();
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
  <title>${escapeHtml(APP_TITLE)}</title>
  <meta name="description" content="${escapeHtml(APP_DESCRIPTION)}" />
  <meta property="og:title" content="${escapeHtml(APP_TITLE)}" />
  <meta property="og:description" content="${escapeHtml(APP_DESCRIPTION)}" />
  <link rel="icon" type="image/svg+xml" href="/icon.svg" />
  <style>
    :root {
      --bg: #0b0d10;
      --surface: #13171e;
      --surface-2: #1a2029;
      --border: #26303e;
      --text: #eef2f7;
      --muted: #98a4b5;
      --accent: #6ea8fe;
      --accent-strong: #2563eb;
      --accent-hover: #1d4ed8;
      --ok: #34d399;
      --ok-bg: rgba(52, 211, 153, 0.08);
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
      max-width: 820px;
      margin: 0 auto;
      padding: 28px 16px 52px;
      min-width: 0;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 18px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .logo {
      width: 44px;
      height: 44px;
      flex-shrink: 0;
      border-radius: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: grid;
      place-items: center;
    }
    .logo img { width: 26px; height: 26px; display: block; }
    h1 { font-size: 1.45rem; margin: 0; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 0.88rem; margin: 2px 0 0; }
    .ver {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
      color: var(--accent);
      background: rgba(110, 168, 254, 0.1);
      border: 1px solid rgba(110, 168, 254, 0.25);
      padding: 5px 10px;
      border-radius: 6px;
      white-space: nowrap;
    }
    .fix-banner {
      background: var(--ok-bg);
      border: 1px solid rgba(52, 211, 153, 0.32);
      border-radius: 10px;
      padding: 13px 16px;
      margin-bottom: 16px;
    }
    .fix-banner strong {
      color: var(--ok);
      font-size: 0.88rem;
      display: block;
      margin-bottom: 4px;
    }
    .fix-banner p {
      margin: 0;
      font-size: 0.84rem;
      color: #d1fae5;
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
    .card-featured {
      border-color: rgba(110, 168, 254, 0.42);
    }
    .card h2 {
      font-size: 1.02rem;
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
      margin-bottom: 8px;
    }
    .step-head:last-child { margin-bottom: 0; }
    .step-title {
      font-weight: 600;
      font-size: 0.9rem;
    }
    .btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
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
    .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .btn:disabled { opacity: 0.6; cursor: wait; }
    .btn-primary {
      background: var(--accent-strong);
      border-color: var(--accent-strong);
      color: #fff;
    }
    .btn-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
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
      background: #080a0d;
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
      margin-top: 6px;
    }
    .hint.ok { color: var(--ok); }
    .hint.err { color: var(--err); }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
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
    .metric .k { color: var(--muted); font-size: 0.73rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .metric .v { font-size: 0.96rem; font-weight: 600; margin-top: 2px; }
    pre.log {
      margin: 12px 0 0;
      padding: 12px;
      background: #080a0d;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.78rem;
      max-height: 260px;
      overflow: auto;
      color: #cbd5e1;
      display: none;
      white-space: pre-wrap;
      word-break: break-word;
    }
    pre.log.visible { display: block; }
    pre.log.ok { border-color: rgba(52, 211, 153, 0.45); }
    pre.log.err { border-color: rgba(248, 113, 113, 0.45); }
    details summary {
      cursor: pointer;
      color: var(--text);
      font-weight: 500;
      font-size: 0.9rem;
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
    @media (max-width: 520px) {
      .step-head { align-items: stretch; }
      .step-head .btn, .btn-row .btn { width: 100%; }
      .btn-row { width: 100%; }
    }
  </style>
</head>
<body>
  <main class="wrap">
    <header>
      <div class="brand">
        <div class="logo"><img src="/icon.svg" alt="Logo GeminiLite" /></div>
        <div>
          <h1>GeminiLite</h1>
          <p class="sub">Installateur &amp; hub de mise à jour CachyOS (Rust + Helium)</p>
        </div>
      </div>
      <span class="ver">v${escapeHtml(version)} · ext ${escapeHtml(extVersion)}</span>
    </header>

    <div class="fix-banner" role="region" aria-label="Optimisations RAM, lancement et anti-1211">
      <strong>RAM &amp; lancement à froid optimisés (ANGLE gl-egl) + anti-(1211) — Extension v${escapeHtml(extVersion)}</strong>
      <p>
        Passe Wayland sur <code>--use-angle=gl-egl</code> par défaut (évite le coût mémoire/init du driver Vulkan, avec <code>--gpu-backend=vulkan</code> en option), coupe les modèles embarqués inutiles (<code>client-side-phishing</code>, <code>OptimizationGuideOnDeviceModel</code>, <code>OnDeviceTranslation</code>, <code>SafetyHub</code>) et conserve la protection complète anti-(1211) sans toucher à ta session Google.
      </p>
    </div>

    <section class="card card-featured">
      <h2>Mise à jour 1-clic &amp; profiler réel — sans préchargement</h2>
      <p>
        Utilise la <strong>Mise à jour complète</strong> ci-dessous pour recompiler <code>~/.local/bin/gemini-lite</code> (compatible <code>fish</code>, <code>zsh</code> et <code>bash</code>), puis mesure le gain réel <code>gl-egl</code> vs <code>vulkan</code> sur ta machine.
      </p>
      <div class="steps">
        <div class="step">
          <div class="step-head">
            <span class="step-title">Recommandé · Mise à jour complète A-Z (Binaire Rust + Extension v${escapeHtml(extVersion)})</span>
            <button class="btn btn-primary" id="full-update-btn" type="button">Copier la mise à jour complète</button>
          </div>
          <div class="hint" id="full-update-status">Recompile le lanceur Rust (ANGLE gl-egl + coupe modèles embarqués, ~2 s), installe l'extension v${escapeHtml(extVersion)} et relance GeminiLite.</div>
        </div>

        <div class="step">
          <div class="step-head">
            <span class="step-title">Profiler réel · RAM (PSS par processus) &amp; lancement à froid (gl-egl vs vulkan)</span>
            <button class="btn" id="profile-ram-btn" type="button">Copier le profiler RAM &amp; lancement</button>
          </div>
          <div class="hint" id="profile-ram-status">Lance 3 démarrages à froid réels par backend (sans préchargement) et affiche le détail PSS noyau par processus (Browser, GPU, Renderer, Network) + temps jusqu'au prompt prêt.</div>
        </div>

        <div class="step">
          <div class="step-head">
            <span class="step-title">Instantané · Patch profil Helium + Extension v${escapeHtml(extVersion)} (sans compilation)</span>
            <button class="btn" id="quick-ext-btn" type="button">Copier le patch instantané</button>
          </div>
          <div class="hint" id="quick-ext-status">Attend la fermeture propre d'Helium, nettoie SingletonLock/caches, patche Preferences + Local State et met à jour l'extension.</div>
        </div>
      </div>

      <div class="meta-grid">
        <div class="metric"><div class="k">Lanceur Rust</div><div class="v">${srcCount} modules · 0 crate</div></div>
        <div class="metric"><div class="k">Extension MV3</div><div class="v">${extCount} fichiers · v${escapeHtml(extVersion)}</div></div>
        <div class="metric"><div class="k">Intégrité WAA</div><div class="v">Monde isolé pur</div></div>
        <div class="metric"><div class="k">Cible</div><div class="v">CachyOS / Wayland</div></div>
      </div>
    </section>

    <section class="card">
      <div class="step-head" style="margin-bottom: 6px;">
        <h2 style="margin: 0;">Vérification automatisée du code</h2>
        <button class="btn" id="test-btn" type="button">Lancer les tests</button>
      </div>
      <p style="margin-bottom: 0;">Exécute la suite MV3, les invariants anti-1211 et l'audit des sources Rust en direct.</p>
      <pre class="log" id="test-log" aria-live="polite"></pre>
    </section>

    <section class="card">
      <details>
        <summary>Diagnostic réseau (1211) &amp; téléchargements hors-ligne</summary>
        <div class="steps">
          <div class="step">
            <div class="step-head">
              <span class="step-title">Diagnostic CDP anonymisé (cookies &amp; StreamGenerate)</span>
              <button class="btn" id="debug-1211-btn" type="button">Copier le diagnostic (1211)</button>
            </div>
            <div class="hint" id="debug-1211-status">Aucune valeur de cookie ni donnée personnelle n'est affichée.</div>
          </div>

          <div class="step">
            <div class="step-head">
              <span class="step-title">Téléchargement autonome (script ou archive tar.gz)</span>
              <div class="btn-row">
                <a class="btn" href="/download/geminilite-install.sh" download="geminilite-install.sh">Télécharger geminilite-install.sh</a>
                <a class="btn" href="/download/geminilite-v3.tar.gz" download="geminilite-v3.tar.gz">Archive tar.gz</a>
              </div>
            </div>
            <div class="cmd-row" style="margin-top: 8px;">
              <code class="cmd" id="run-cmd">${escapeHtml(runCmd)}</code>
              <button class="btn" id="copy-btn" type="button">Copier</button>
            </div>
          </div>
        </div>
      </details>
    </section>

    <section class="card">
      <details>
        <summary>Fichiers embarqués dans le bundle (${files.length} fichiers)</summary>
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

    function wireApiCopyButton({ btnId, statusId, endpoint, idleLabel, successHint }) {
      const btn = document.getElementById(btnId);
      const status = document.getElementById(statusId);
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Préparation...";
        try {
          const res = await fetch(endpoint, { cache: "no-store" });
          if (!res.ok) throw new Error("HTTP " + res.status);
          const data = await res.json();
          const ok = await copyText(data.cmd);
          if (ok) {
            btn.textContent = "Copié ! Colle dans ton terminal";
            status.textContent = successHint(data);
            status.className = "hint ok";
          } else {
            btn.textContent = "Échec copie";
            status.textContent = "Copie bloquée par le navigateur — utilise le bouton Télécharger geminilite-install.sh ci-dessous.";
            status.className = "hint err";
          }
        } catch (err) {
          btn.textContent = "Erreur";
          status.textContent = String(err);
          status.className = "hint err";
        } finally {
          btn.disabled = false;
          setTimeout(() => { btn.textContent = idleLabel; }, 3200);
        }
      });
    }

    wireApiCopyButton({
      btnId: "full-update-btn",
      statusId: "full-update-status",
      endpoint: "/api/full-update-cmd",
      idleLabel: "Copier la mise à jour complète",
      successHint: (d) =>
        "Commande complète copiée (v" + d.version + " · ext " + d.extVersion + "). Fais Ctrl+Shift+V puis Entrée dans ton terminal.",
    });

    wireApiCopyButton({
      btnId: "quick-ext-btn",
      statusId: "quick-ext-status",
      endpoint: "/api/ext-update-cmd",
      idleLabel: "Copier le patch instantané",
      successHint: (d) =>
        "Patch anti-1211 copié (ext " + d.extVersion + "). Fais Ctrl+Shift+V puis Entrée dans ton terminal.",
    });

    wireApiCopyButton({
      btnId: "profile-ram-btn",
      statusId: "profile-ram-status",
      endpoint: "/api/profile-ram-cmd",
      idleLabel: "Copier le profiler RAM & lancement",
      successHint: () =>
        "Profiler RAM & lancement copié. Colle-le dans ton terminal (Ctrl+Shift+V) pour comparer gl-egl vs vulkan en conditions réelles.",
    });

    wireApiCopyButton({
      btnId: "debug-1211-btn",
      statusId: "debug-1211-status",
      endpoint: "/api/debug-1211-cmd",
      idleLabel: "Copier le diagnostic (1211)",
      successHint: () =>
        "Diagnostic copié. Colle-le dans ton terminal, envoie \\"test\\" dans Gemini, puis ferme la fenêtre.",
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
    const icon = getIconBytes();
    if (icon) {
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=300" });
      res.end(icon);
      return;
    }
    res.writeHead(404);
    res.end();
    return;
  }

  if (url.pathname === "/api/full-update-cmd" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(cache.getFullUpdateCmd()));
    return;
  }

  if (url.pathname === "/api/ext-update-cmd" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(cache.getQuickExtUpdateCmd()));
    return;
  }

  if (url.pathname === "/api/debug-1211-cmd" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(cache.getDebug1211Cmd()));
    return;
  }

  if (url.pathname === "/api/profile-ram-cmd" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(cache.getProfileRamCmd()));
    return;
  }

  if (url.pathname === "/download/geminilite-install.sh" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/x-shellscript; charset=utf-8",
      "Content-Disposition": 'attachment; filename="geminilite-install.sh"',
      "Cache-Control": "no-store",
    });
    res.end(cache.getSelfExtractingInstaller());
    return;
  }

  if (url.pathname === "/download/geminilite-v3.tar.gz" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "application/gzip",
      "Content-Disposition": 'attachment; filename="geminilite-v3.tar.gz"',
      "Cache-Control": "no-store",
    });
    res.end(cache.getFullTarGz());
    return;
  }

  if (url.pathname === "/api/test" && req.method === "POST") {
    const runNode = (args) =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          args,
          { cwd: ROOT_DIR, timeout: 15000 },
          (err, stdout, stderr) => {
            resolve({ ok: !err, stdout, stderr, err });
          },
        );
      });

    (async () => {
      let payload = { ok: false, output: "Test execution failed" };
      let status = 500;
      try {
        const r1 = await runNode([path.join(ROOT_DIR, "tests", "extension.test.js")]);
        const r2 = await runNode(["--test", path.join(ROOT_DIR, "tests", "anti1211-and-hub.test.mjs")]);
        payload = {
          ok: r1.ok && r2.ok,
          output: [r1.stdout, r1.stderr, r2.stdout, r2.stderr].filter(Boolean).join("\n").trim(),
        };
        status = 200;
      } catch (e) {
        payload = { ok: false, output: String(e?.message || e) };
      } finally {
        if (!res.writableEnded) {
          res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        }
      }
    })();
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
