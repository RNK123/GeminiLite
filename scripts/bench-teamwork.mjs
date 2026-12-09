#!/usr/bin/env node
/**
 * Deterministic Teamwork optimization benchmark harness for GeminiLite.
 *
 * Measures:
 *   1. Extension perf.js hot-path interception throughput (fetch, sendBeacon, matchMedia)
 *   2. Real Chromium (Brave) CDP benchmark on a local intercepted https://gemini.google.com/app
 *      fixture (zero network):
 *        - clean.js cold init latency on a 60-turn heavy conversation DOM
 *        - Streaming LLM response mutation storm (400 token mutations inside model-response)
 *        - Sidebar + Material overlay menu injection & cleanup storm
 *   3. Rust release binary size and CLI --version cold-start latency
 *
 * Enforces anti-gaming correctness assertions on every workload and prints a
 * single scalar score (SCORE_MS, lower=better) plus component metrics.
 *
 * Usage:
 *   bench-run node scripts/bench-teamwork.mjs [--runs=7] [--json] [--skip-build]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');

function parseArgs(argv) {
  let runs = 7;
  let json = false;
  let skipBuild = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg.startsWith('--runs=')) {
      const n = Number(arg.slice('--runs='.length));
      if (!Number.isInteger(n) || n < 3 || n > 15) {
        throw new Error(`Invalid --runs value: ${arg} (expected integer 3..15)`);
      }
      runs = n;
    }
  }
  return { runs, json, skipBuild };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function findBrowser() {
  for (const bin of [process.env.BRAVE_BIN, '/usr/bin/brave', '/usr/bin/chromium', '/usr/bin/google-chrome']) {
    if (bin && fs.existsSync(bin)) return bin;
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.events.get(msg.method);
        if (handlers) for (const fn of handlers) fn(msg.params, msg.sessionId);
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
      }, 20000);
      this.pending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(fn);
  }
  close() { try { this.ws.close(); } catch {} }
}

function buildGeminiFixtureHtml(cleanCss) {
  const turns = [];
  for (let i = 0; i < 60; i++) {
    turns.push(`
      <div class="conversation-turn" data-turn="${i}">
        <user-query><user-query-content><p>Question ${i}: Explain lock-free ring buffers and memory ordering.</p></user-query-content></user-query>
        <model-response>
          <response-container>
            <message-content>
              <markdown>
                <p>Response paragraph ${i} with <strong>technical detail</strong> and inline <code>atomic_load_explicit</code>.</p>
                <code-block><pre><code>for (size_t k = 0; k &lt; ${i + 10}; ++k) { sum += buf[k]; }</code></pre></code-block>
              </markdown>
            </message-content>
          </response-container>
        </model-response>
      </div>`);
  }

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <title>Gemini Benchmark Fixture</title>
  <style>${cleanCss}</style>
</head>
<body>
  <header role="banner">
    <top-bar-actions>
      <g1-dynamic-upsell-button id="hdr-upsell">Passer à Gemini Advanced</g1-dynamic-upsell-button>
      <button id="hdr-apps" aria-label="Applications Google"><span class="google-symbols">apps</span></button>
      <a id="hdr-account" href="https://accounts.google.com/SignOutOptions" aria-label="Compte Google: Test">Account</a>
    </top-bar-actions>
  </header>
  <bard-sidenav role="navigation">
    <button id="nav-new-chat" data-test-id="side-nav-sparkle-button"><span class="google-symbols">edit_square</span>Nouvelle discussion</button>
    <my-stuff-side-nav-entry-button id="nav-mystuff"><span class="google-symbols">collections_bookmark</span>Mes contenus</my-stuff-side-nav-entry-button>
    <gems-list-side-nav-entry id="nav-gems"><span class="google-symbols">gems</span>Gems</gems-list-side-nav-entry>
    <side-nav-activity-button id="nav-activity"><span class="google-symbols">history</span>Activité</side-nav-activity-button>
    <desktop-get-app-button id="nav-getapp"><span class="google-symbols">download</span>Télécharger l'appli</desktop-get-app-button>
    <side-nav-action-button id="nav-settings"><span class="google-symbols">settings</span>Paramètres</side-nav-action-button>
    <conversations-list id="conv-list">
      ${Array.from({ length: 30 }, (_, i) => `<a class="conversation" href="/app/c${i}">Conversation ${i}</a>`).join('')}
    </conversations-list>
    <location-footer id="nav-loc">Paris, France — D'après votre adresse IP</location-footer>
  </bard-sidenav>
  <main id="chat-root">
    ${turns.join('')}
  </main>
  <div id="bottom-bar">
    <input-area-v2 id="prompt-input"><rich-textarea contenteditable="true">Posez une question à Gemini</rich-textarea></input-area-v2>
    <hallucination-disclaimer id="disclaimer">Gemini peut afficher des informations inexactes.</hallucination-disclaimer>
  </div>
  <div class="cdk-overlay-container" id="overlay-root"></div>
</body>
</html>`;
}

function benchmarkPerfJsVm(perfSource, runs) {
  let passThroughFetch = 0;
  let passThroughBeacon = 0;
  let passThroughMatchMedia = 0;

  class FakeResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? 'OK';
    }
  }

  const sandbox = {
    location: { hostname: 'gemini.google.com', href: 'https://gemini.google.com/app' },
    document: { documentElement: { classList: { contains: () => false, add() {} } } },
    localStorage: { getItem: () => null },
    navigator: {
      sendBeacon: () => { passThroughBeacon += 1; return true; },
    },
    fetch: () => { passThroughFetch += 1; return Promise.resolve(new FakeResponse('', { status: 200 })); },
    matchMedia: (q) => { passThroughMatchMedia += 1; return { matches: false, media: q }; },
    PerformanceObserver: class {},
    ReportingObserver: class {},
    performance: { setResourceTimingBufferSize() {}, clearResourceTimings() {} },
    Response: FakeResponse,
    TextEncoder,
    Symbol,
    Object,
    Array,
    Promise,
    Set,
    Map,
    RegExp,
    ArrayBuffer,
    URL,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(perfSource, sandbox, { filename: 'perf.js' });

  const urls = [
    'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?rt=c',
    '/_/BardChatUi/data/batchexecute?rpcids=abc',
    'https://play.google.com/log?format=json',
    'https://firebaselogging-pa.googleapis.com/v1/firelog/legacy/batchlog',
    'https://clientmetrics-pa.googleapis.com/v1/metrics',
    'https://gemini.google.com/gen_204?atyp=csi',
    '/gen_204?rt=x',
    'https://www.google.com/generate_204',
    'https://analytics.google.com/g/collect?v=2',
    'https://lh3.googleusercontent.com/a/avatar.png',
    'data:image/png;base64,iVBORw0KGgo=',
    'blob:https://gemini.google.com/1234-5678',
  ];

  // Anti-gaming verification
  passThroughFetch = 0;
  passThroughBeacon = 0;
  passThroughMatchMedia = 0;
  for (const u of urls) {
    sandbox.fetch(u);
    sandbox.navigator.sendBeacon(u, 'x');
  }
  assert.equal(passThroughFetch, 5, `Expected 5 allowed fetch URLs, got ${passThroughFetch}`);
  assert.equal(passThroughBeacon, 5, `Expected 5 allowed sendBeacon URLs, got ${passThroughBeacon}`);
  const mmReduced = sandbox.matchMedia('(prefers-reduced-motion: reduce)');
  assert.equal(mmReduced.matches, true, 'prefers-reduced-motion: reduce must match');
  assert.equal(passThroughMatchMedia, 0, 'reduced-motion query should be intercepted');
  sandbox.matchMedia('(max-width: 768px)');
  assert.equal(passThroughMatchMedia, 1, 'non-motion media query must pass through');

  const runBatch = () => {
    let acc = 0;
    for (let r = 0; r < 180; r++) {
      for (let i = 0; i < urls.length; i++) {
        const u = urls[i];
        if (sandbox.fetch(u)) acc += 1;
        if (sandbox.navigator.sendBeacon(u)) acc += 1;
      }
      if (sandbox.matchMedia('(prefers-reduced-motion: reduce)').matches) acc += 1;
      if (sandbox.matchMedia('(min-width: 1024px)')) acc += 1;
    }
    return acc;
  };

  for (let w = 0; w < 2; w++) runBatch();
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const acc = runBatch();
    assert.ok(acc > 0);
    samples.push(performance.now() - t0);
  }
  return median(samples);
}

async function benchmarkBrowserCleanJs(cleanCss, perfJs, cleanJs, runs) {
  const bin = findBrowser();
  if (!bin) throw new Error('No Chromium/Brave binary found for GeminiLite browser benchmark');

  const fixtureHtml = buildGeminiFixtureHtml(cleanCss);
  const fixtureB64 = Buffer.from(fixtureHtml, 'utf8').toString('base64');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geminilite-bench-'));
  let proc = null;
  let cdp = null;

  try {
    const args = [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-crash-reporter',
      '--noerrdialogs',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--window-size=1280,820',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ];
    proc = spawn(bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, XDG_CONFIG_HOME: userDataDir, XDG_CACHE_HOME: userDataDir },
    });

    let stderr = '';
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Browser launch timeout:\n${stderr}`)), 20000);
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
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
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true,
    });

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
      if (r.exceptionDetails) {
        throw new Error(`Browser eval exception: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      }
      return r.result?.value;
    };

    let loadResolver = null;
    cdp.on('Page.loadEventFired', (_p, s) => {
      if (s === sid && loadResolver) {
        const resolve = loadResolver;
        loadResolver = null;
        resolve();
      }
    });

    const loadFixture = async () => {
      const loaded = new Promise((resolve) => { loadResolver = resolve; });
      await cdp.send('Page.navigate', { url: 'https://gemini.google.com/app' }, sid);
      await loaded;
    };

    const initSamples = [];
    const streamSamples = [];
    const navMenuSamples = [];

    for (let runIdx = 0; runIdx < runs + 1; runIdx++) {
      await loadFixture();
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
          return st.display === 'none' || st.visibility === 'hidden' || el.hasAttribute('data-gl-hide') || el.classList.contains('gl-hide');
        };
        return {
          dt,
          hiddenUpsell: isHidden('hdr-upsell'),
          hiddenApps: isHidden('hdr-apps'),
          hiddenMystuff: isHidden('nav-mystuff'),
          hiddenGems: isHidden('nav-gems'),
          hiddenActivity: isHidden('nav-activity'),
          hiddenGetapp: isHidden('nav-getapp'),
          hiddenDisclaimer: isHidden('disclaimer'),
          hiddenLoc: isHidden('nav-loc'),
          visibleAccount: !isHidden('hdr-account'),
          visibleNewChat: !isHidden('nav-new-chat'),
          visibleSettings: !isHidden('nav-settings'),
          visibleInput: !isHidden('prompt-input'),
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

      // Streaming LLM response mutation storm (5 microtask waves x 250 token nodes inside model-response)
      const streamMs = await evalIn(`(async () => {
        const md = document.querySelector('model-response markdown');
        const p = document.createElement('p');
        md.appendChild(p);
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

      // Dynamic overlay menu + sidebar item injection storm (4 microtask waves)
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
        const hiddenHelp = items.filter((el) => el.textContent === 'Aide' && (getComputedStyle(el).display === 'none' || el.classList.contains('gl-hide'))).length;
        const visibleSettings = items.filter((el) => el.textContent === 'Contexte personnel' && getComputedStyle(el).display !== 'none' && !el.classList.contains('gl-hide')).length;
        return { dt, hiddenHelp, visibleSettings };
      })()`);
      assert.ok(navMenuRes.hiddenHelp >= 5, `Anti-gaming: expected >=5 hidden menu 'Aide' items, got ${navMenuRes.hiddenHelp}`);
      assert.ok(navMenuRes.visibleSettings >= 5, `Anti-gaming: expected >=5 visible 'Contexte personnel' items, got ${navMenuRes.visibleSettings}`);
      const navMenuMs = navMenuRes.dt;

      if (runIdx > 0) {
        initSamples.push(initRes.dt);
        streamSamples.push(streamMs);
        navMenuSamples.push(navMenuMs);
      }
    }

    return {
      cleanInitMs: median(initSamples),
      streamMutationStormMs: median(streamSamples),
      menuAndNavStormMs: median(navMenuSamples),
    };
  } finally {
    if (cdp) cdp.close();
    if (proc) {
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      try { proc.kill('SIGKILL'); } catch {}
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

function benchmarkRustCli(runs, skipBuild) {
  if (!skipBuild) {
    execFileSync('cargo', ['build', '--release', '-j4'], { cwd: ROOT, stdio: 'pipe' });
  }
  const binPath = path.join(ROOT, 'target', 'release', 'gemini-lite');
  if (!fs.existsSync(binPath)) {
    throw new Error(`Missing release binary: ${binPath}`);
  }
  const binBytes = fs.statSync(binPath).size;

  // Warmup
  const verOut = execFileSync(binPath, ['--version'], { encoding: 'utf8' });
  assert.ok(verOut.toLowerCase().includes('geminilite'), `Unexpected --version output: ${verOut}`);

  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    execFileSync(binPath, ['--version'], { stdio: 'pipe' });
    samples.push(performance.now() - t0);
  }
  return { binBytes, cliStartMs: median(samples) };
}

async function main() {
  const { runs, json, skipBuild } = parseArgs(process.argv.slice(2));

  const perfJs = fs.readFileSync(path.join(EXT_DIR, 'perf.js'), 'utf8');
  const cleanJs = fs.readFileSync(path.join(EXT_DIR, 'clean.js'), 'utf8');
  const cleanCss = fs.readFileSync(path.join(EXT_DIR, 'clean.css'), 'utf8');
  const extBytes = ['perf.js', 'clean.js', 'clean.css', 'background.js', 'links.js'].reduce(
    (acc, f) => acc + fs.statSync(path.join(EXT_DIR, f)).size,
    0
  );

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

  const out = {
    scoreMs,
    cleanInitMs: browserRes.cleanInitMs,
    streamMutationStormMs: browserRes.streamMutationStormMs,
    menuAndNavStormMs: browserRes.menuAndNavStormMs,
    perfInterceptMs,
    cliStartMs: rustRes.cliStartMs,
    binBytes: rustRes.binBytes,
    extBytes,
    runs,
  };

  if (json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }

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
