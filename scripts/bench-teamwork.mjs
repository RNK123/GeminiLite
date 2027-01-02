#!/usr/bin/env node
/**
 * Deterministic benchmark harness for GeminiLite (perf.js VM, Chromium CDP, Rust CLI).
 * Usage: bench-run node scripts/bench-teamwork.mjs [--runs=7] [--json] [--skip-build]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT, 'extension');

function parseArgs(argv) {
  let runs = 7, json = false, skipBuild = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg.startsWith('--runs=')) {
      const n = Number(arg.slice(7));
      if (!Number.isInteger(n) || n < 3 || n > 15) throw new Error(`Invalid --runs value: ${arg} (expected integer 3..15)`);
      runs = n;
    }
  }
  return { runs, json, skipBuild };
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length & 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const findBrowser = () =>
  [process.env.BRAVE_BIN, '/usr/bin/brave', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((b) => b && fs.existsSync(b)) || null;

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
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
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 20000);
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

function buildGeminiFixtureHtml(cleanCss) {
  const turns = Array.from({ length: 60 }, (_, i) =>
    `<div class="conversation-turn" data-turn="${i}">` +
    `<user-query><user-query-content><p>Question ${i}: Explain lock-free ring buffers and memory ordering.</p></user-query-content></user-query>` +
    `<model-response><response-container><message-content><markdown>` +
    `<p>Response paragraph ${i} with <strong>technical detail</strong> and inline <code>atomic_load_explicit</code>.</p>` +
    `<code-block><pre><code>for (size_t k = 0; k &lt; ${i + 10}; ++k) { sum += buf[k]; }</code></pre></code-block>` +
    `</markdown></message-content></response-container></model-response></div>`
  ).join('');
  const convs = Array.from({ length: 30 }, (_, i) => `<a class="conversation" href="/app/c${i}">Conversation ${i}</a>`).join('');

  return `<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8" /><title>Gemini Benchmark Fixture</title><style>${cleanCss}</style></head>
<body>
  <header role="banner"><top-bar-actions>
    <g1-dynamic-upsell-button id="hdr-upsell">Passer à Gemini Advanced</g1-dynamic-upsell-button>
    <button id="hdr-apps" aria-label="Applications Google"><span class="google-symbols">apps</span></button>
    <a id="hdr-account" href="https://accounts.google.com/SignOutOptions" aria-label="Compte Google: Test">Account</a>
  </top-bar-actions></header>
  <bard-sidenav role="navigation">
    <button id="nav-new-chat" data-test-id="side-nav-sparkle-button"><span class="google-symbols">edit_square</span>Nouvelle discussion</button>
    <my-stuff-side-nav-entry-button id="nav-mystuff"><span class="google-symbols">collections_bookmark</span>Mes contenus</my-stuff-side-nav-entry-button>
    <gems-list-side-nav-entry id="nav-gems"><span class="google-symbols">gems</span>Gems</gems-list-side-nav-entry>
    <side-nav-activity-button id="nav-activity"><span class="google-symbols">history</span>Activité</side-nav-activity-button>
    <desktop-get-app-button id="nav-getapp"><span class="google-symbols">download</span>Télécharger l'appli</desktop-get-app-button>
    <side-nav-action-button id="nav-settings"><span class="google-symbols">settings</span>Paramètres</side-nav-action-button>
    <conversations-list id="conv-list">${convs}</conversations-list>
    <location-footer id="nav-loc">Paris, France — D'après votre adresse IP</location-footer>
  </bard-sidenav>
  <main id="chat-root">${turns}</main>
  <div id="bottom-bar">
    <input-area-v2 id="prompt-input"><rich-textarea contenteditable="true">Posez une question à Gemini</rich-textarea></input-area-v2>
    <hallucination-disclaimer id="disclaimer">Gemini peut afficher des informations inexactes.</hallucination-disclaimer>
  </div>
  <div class="cdk-overlay-container" id="overlay-root"></div>
</body></html>`;
}

function benchmarkPerfJsVm(perfSource, runs) {
  const script = new vm.Script(perfSource, { filename: 'perf.js' });
  const makeSandbox = (rawUiVal) => {
    const classes = new Set();
    const origFetch = () => Promise.resolve({ status: 200 });
    const origBeacon = () => true;
    const origMatchMedia = (q) => ({ matches: false, media: q });
    const sb = {
      location: { hostname: 'gemini.google.com', href: 'https://gemini.google.com/app' },
      document: { documentElement: { classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) } } },
      localStorage: { getItem: (k) => (k === 'gl_raw_ui' ? rawUiVal : null) },
      navigator: { sendBeacon: origBeacon },
      fetch: origFetch,
      matchMedia: origMatchMedia,
      classes, origFetch, origBeacon, origMatchMedia,
    };
    sb.window = sb.globalThis = sb;
    return vm.createContext(sb);
  };

  // Anti-1211: perf.js must sync gl-raw-ui without monkey-patching built-ins
  const ctxClean = makeSandbox(null);
  script.runInContext(ctxClean);
  assert.equal(ctxClean.classes.has('gl-raw-ui'), false, 'gl-raw-ui must be absent by default');
  assert.equal(ctxClean.fetch, ctxClean.origFetch, 'fetch must remain untouched (anti-1211)');
  assert.equal(ctxClean.navigator.sendBeacon, ctxClean.origBeacon, 'sendBeacon must remain untouched (anti-1211)');
  assert.equal(ctxClean.matchMedia, ctxClean.origMatchMedia, 'matchMedia must remain untouched (anti-1211)');

  const ctxRaw = makeSandbox('1');
  script.runInContext(ctxRaw);
  assert.equal(ctxRaw.classes.has('gl-raw-ui'), true, 'gl-raw-ui must be added when gl_raw_ui === "1"');

  const hotCtx = makeSandbox('1');
  const runBatch = () => {
    let acc = 0;
    for (let r = 0; r < 180; r++) {
      hotCtx.classes.clear();
      script.runInContext(hotCtx);
      if (hotCtx.classes.has('gl-raw-ui')) acc++;
    }
    return acc;
  };
  runBatch(); runBatch();
  return median(Array.from({ length: runs }, () => {
    const t0 = performance.now();
    assert.equal(runBatch(), 180);
    return performance.now() - t0;
  }));
}

async function benchmarkBrowserCleanJs(cleanCss, perfJs, cleanJs, runs) {
  const bin = findBrowser();
  if (!bin) throw new Error('No Chromium/Brave binary found for GeminiLite browser benchmark');

  const fixtureB64 = Buffer.from(buildGeminiFixtureHtml(cleanCss), 'utf8').toString('base64');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geminilite-bench-'));
  let proc = null, cdp = null;

  try {
    proc = spawn(bin, [
      '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      '--disable-crash-reporter', '--noerrdialogs', '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--disable-gpu', '--disable-dev-shm-usage',
      '--window-size=1280,820', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, XDG_CONFIG_HOME: userDataDir, XDG_CACHE_HOME: userDataDir } });

    let stderr = '';
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Browser launch timeout:\n${stderr}`)), 20000);
      proc.stderr.on('data', (c) => {
        stderr += c.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Browser exited (${code}):\n${stderr}`)); });
    });

    cdp = new CdpClient(wsUrl);
    await cdp.ready;
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = targetInfos.find((t) => t.type === 'page');
    assert.ok(pageTarget, 'Expected page target');
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    await cdp.send('Runtime.enable', {}, sid);
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://gemini.google.com/*' }] }, sid);

    cdp.on('Fetch.requestPaused', async (params, s) => {
      if (s !== sid) return;
      try {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: fixtureB64,
        }, sid);
      } catch {}
    });

    const evalIn = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) throw new Error(`Browser eval exception: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result?.value;
    };

    let loadResolver = null;
    cdp.on('Page.loadEventFired', (_p, s) => { if (s === sid && loadResolver) { const r = loadResolver; loadResolver = null; r(); } });
    const initSamples = [], streamSamples = [], navMenuSamples = [];

    for (let runIdx = 0; runIdx < runs + 1; runIdx++) {
      const loaded = new Promise((r) => { loadResolver = r; });
      await cdp.send('Page.navigate', { url: 'https://gemini.google.com/app' }, sid);
      await loaded;
      await evalIn(perfJs);

      const initRes = await evalIn(`(() => {
        const t0 = performance.now();
        ${cleanJs}
        void document.body.offsetHeight;
        const dt = performance.now() - t0;
        const isHidden = (id) => {
          const el = document.getElementById(id);
          if (!el) return false;
          const st = getComputedStyle(el);
          return st.display === 'none' || st.visibility === 'hidden' || el.getAttribute('data-gl-hidden') === '1';
        };
        return {
          dt,
          hiddenUpsell: isHidden('hdr-upsell'), hiddenApps: isHidden('hdr-apps'),
          hiddenMystuff: isHidden('nav-mystuff'), hiddenGems: isHidden('nav-gems'),
          hiddenActivity: isHidden('nav-activity'), hiddenGetapp: isHidden('nav-getapp'),
          hiddenDisclaimer: isHidden('disclaimer'), hiddenLoc: isHidden('nav-loc'),
          visibleAccount: !isHidden('hdr-account'), visibleNewChat: !isHidden('nav-new-chat'),
          visibleSettings: !isHidden('nav-settings'), visibleInput: !isHidden('prompt-input'),
        };
      })()`);

      // Anti-gaming assertions: clean.js must actually hide clutter and protect critical UI
      assert.equal(initRes.hiddenUpsell, true, 'hdr-upsell must be hidden');
      assert.equal(initRes.hiddenApps, true, 'hdr-apps must be hidden');
      assert.equal(initRes.hiddenMystuff, true, 'nav-mystuff must be hidden');
      assert.equal(initRes.hiddenGems, true, 'nav-gems must be hidden');
      assert.equal(initRes.hiddenDisclaimer, true, 'disclaimer must be hidden');
      assert.equal(initRes.visibleAccount, true, 'hdr-account must remain visible');
      assert.equal(initRes.visibleNewChat, true, 'nav-new-chat must remain visible');
      assert.equal(initRes.visibleSettings, true, 'nav-settings must remain visible');
      assert.equal(initRes.visibleInput, true, 'prompt-input must remain visible');

      const streamMs = await evalIn(`(async () => {
        const p = document.createElement('p');
        document.querySelector('model-response markdown').appendChild(p);
        await Promise.resolve();
        const t0 = performance.now();
        for (let wave = 0; wave < 5; wave++) {
          for (let i = 0; i < 250; i++) {
            const span = document.createElement('span');
            span.textContent = 'tok_' + wave + '_' + i + ' ';
            p.appendChild(span);
          }
          await Promise.resolve();
        }
        void document.body.offsetHeight;
        return performance.now() - t0;
      })()`);

      const navMenuRes = await evalIn(`(async () => {
        const overlay = document.getElementById('overlay-root');
        const nav = document.querySelector('bard-sidenav');
        const labels = ['Activité', 'Aide', 'Envoyer des commentaires', 'Contexte personnel', 'Thème', 'Mises à jour', 'À propos de Gemini', 'Limites d’utilisation'];
        const t0 = performance.now();
        let lastMenu = null;
        for (let wave = 0; wave < 4; wave++) {
          overlay.textContent = '';
          const menu = document.createElement('div');
          menu.setAttribute('role', 'menu');
          menu.className = 'mat-mdc-menu-panel';
          for (let i = 0; i < 40; i++) {
            const item = document.createElement('button');
            item.setAttribute('role', 'menuitem');
            item.className = 'mat-mdc-menu-item';
            item.textContent = labels[i % labels.length];
            menu.appendChild(item);
          }
          overlay.appendChild(menu);
          lastMenu = menu;
          for (let i = 0; i < 20; i++) {
            const li = document.createElement('mat-list-item');
            li.textContent = i % 2 === 0 ? 'Gems' : 'Discussion récente ' + wave + '_' + i;
            nav.appendChild(li);
          }
          await Promise.resolve();
          await Promise.resolve();
        }
        void document.body.offsetHeight;
        const dt = performance.now() - t0;
        const items = [...lastMenu.querySelectorAll('[role="menuitem"]')];
        const hiddenHelp = items.filter((el) => el.textContent === 'Aide' && (getComputedStyle(el).display === 'none' || el.getAttribute('data-gl-hidden') === '1')).length;
        const visibleSettings = items.filter((el) => el.textContent === 'Contexte personnel' && getComputedStyle(el).display !== 'none' && el.getAttribute('data-gl-hidden') !== '1').length;
        return { dt, hiddenHelp, visibleSettings };
      })()`);
      assert.ok(navMenuRes.hiddenHelp >= 5, `Anti-gaming: expected >=5 hidden menu 'Aide' items, got ${navMenuRes.hiddenHelp}`);
      assert.ok(navMenuRes.visibleSettings >= 5, `Anti-gaming: expected >=5 visible 'Contexte personnel' items, got ${navMenuRes.visibleSettings}`);

      if (runIdx > 0) {
        initSamples.push(initRes.dt);
        streamSamples.push(streamMs);
        navMenuSamples.push(navMenuRes.dt);
      }
    }

    return {
      cleanInitMs: median(initSamples),
      streamMutationStormMs: median(streamSamples),
      menuAndNavStormMs: median(navMenuSamples),
    };
  } finally {
    cdp?.close();
    if (proc) {
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      try { proc.kill('SIGKILL'); } catch {}
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

function benchmarkRustCli(runs, skipBuild) {
  if (!skipBuild) execFileSync('cargo', ['build', '--release', '-j4'], { cwd: ROOT, stdio: 'pipe' });
  const binPath = path.join(ROOT, 'target', 'release', 'gemini-lite');
  if (!fs.existsSync(binPath)) throw new Error(`Missing release binary: ${binPath}`);
  const verOut = execFileSync(binPath, ['--version'], { encoding: 'utf8' });
  assert.ok(verOut.toLowerCase().includes('geminilite'), `Unexpected --version output: ${verOut}`);
  const cliStartMs = median(Array.from({ length: runs }, () => {
    const t0 = performance.now();
    execFileSync(binPath, ['--version'], { stdio: 'pipe' });
    return performance.now() - t0;
  }));
  return { binBytes: fs.statSync(binPath).size, cliStartMs };
}

async function main() {
  const { runs, json, skipBuild } = parseArgs(process.argv.slice(2));
  const readExt = (f) => fs.readFileSync(path.join(EXT_DIR, f), 'utf8');
  const perfJs = readExt('perf.js');
  const cleanJs = `${readExt('clean-rules.js')}\n${readExt('clean.js')}`;
  const cleanCss = readExt('clean.css');
  const manifest = JSON.parse(readExt('manifest.json'));
  const extFileSet = new Set(['manifest.json']);
  if (manifest.background?.service_worker) extFileSet.add(manifest.background.service_worker);
  for (const r of manifest.declarative_net_request?.rule_resources ?? []) if (r.path) extFileSet.add(r.path);
  for (const cs of manifest.content_scripts ?? []) for (const f of [...(cs.css ?? []), ...(cs.js ?? [])]) extFileSet.add(f);
  const extBytes = [...extFileSet].reduce((acc, f) => acc + fs.statSync(path.join(EXT_DIR, f)).size, 0);

  const perfInterceptMs = benchmarkPerfJsVm(perfJs, runs);
  const browserRes = await benchmarkBrowserCleanJs(cleanCss, perfJs, cleanJs, runs);
  const rustRes = benchmarkRustCli(runs, skipBuild);
  const scoreMs = Math.exp(
    0.30 * Math.log(Math.max(0.05, browserRes.cleanInitMs)) +
    0.25 * Math.log(Math.max(0.05, browserRes.streamMutationStormMs)) +
    0.20 * Math.log(Math.max(0.05, browserRes.menuAndNavStormMs)) +
    0.15 * Math.log(Math.max(0.05, perfInterceptMs)) +
    0.10 * Math.log(Math.max(0.05, rustRes.cliStartMs))
  );

  const out = { scoreMs, ...browserRes, perfInterceptMs, ...rustRes, extBytes, runs };
  if (json) return console.log(JSON.stringify(out, null, 2));

  console.log('=== GEMINILITE TEAMWORK BENCHMARK SUMMARY ===');
  console.log(`SCORE_MS=${scoreMs.toFixed(4)}`);
  console.log(`CLEAN_INIT_MS=${browserRes.cleanInitMs.toFixed(4)}`);
  console.log(`STREAM_MUTATION_STORM_MS=${browserRes.streamMutationStormMs.toFixed(4)}`);
  console.log(`MENU_NAV_STORM_MS=${browserRes.menuAndNavStormMs.toFixed(4)}`);
  console.log(`PERF_INTERCEPT_MS=${perfInterceptMs.toFixed(4)}`);
  console.log(`CLI_START_MS=${rustRes.cliStartMs.toFixed(4)}`);
  console.log(`BIN_BYTES=${rustRes.binBytes}`);
  console.log(`EXT_BYTES=${extBytes}`);
}

main().catch((err) => {
  console.error(`GEMINILITE TEAMWORK BENCHMARK FAILED: ${err.stack || err.message}`);
  process.exit(1);
});
