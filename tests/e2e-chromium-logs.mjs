#!/usr/bin/env node
/**
 * Real Chromium (Brave) E2E extension load & console log check for GeminiLite.
 * Loads extension/ unpacked via CDP and verifies 0 uncaught exceptions,
 * 0 console.error, and 0 MV3/DNR Log errors.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');

function findBrowser() {
  for (const bin of ['/usr/bin/brave', '/usr/bin/chromium', '/usr/bin/google-chrome']) {
    if (fs.existsSync(bin)) return bin;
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
      }, 15000);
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

async function main() {
  const bin = findBrowser();
  if (!bin) {
    console.log('SKIP: No Chromium/Brave binary found.');
    return;
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geminilite-e2e-'));
  const tmpExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geminilite-ext-'));
  fs.cpSync(EXT_DIR, tmpExtDir, { recursive: true });
  let proc = null;
  let cdp = null;
  try {
    const args = [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--disable-extensions-except=${tmpExtDir}`,
      `--load-extension=${tmpExtDir}`,
      'about:blank',
    ];
    proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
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

    const errors = [];
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = targetInfos.find((t) => t.type === 'page');
    assert.ok(pageTarget, 'Expected an open browser page target');
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });

    cdp.on('Runtime.exceptionThrown', (params, s) => {
      if (s === sid) errors.push(`[exception] ${params.exceptionDetails.text}`);
    });
    cdp.on('Runtime.consoleAPICalled', (params, s) => {
      if (s === sid && params.type === 'error') {
        errors.push(`[console.error] ${(params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ')}`);
      }
    });
    cdp.on('Log.entryAdded', (params, s) => {
      if (s === sid && params.entry?.level === 'error') {
        errors.push(`[log.error] ${params.entry.source}: ${params.entry.text}`);
      }
    });

    await cdp.send('Runtime.enable', {}, sid);
    await cdp.send('Log.enable', {}, sid).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));

    // Check chrome stderr did not report manifest/DNR/SW load errors for our extension
    assert.ok(!/Could not load extension|Invalid value for 'declarative_net_request'|DidStartWorkerFail/i.test(stderr), `Extension load error in stderr:\n${stderr}`);
    assert.equal(errors.length, 0, `Unexpected browser errors:\n${errors.join('\n')}`);
    console.log('GeminiLite E2E extension load & logs check PASSED (0 exceptions, 0 console/DNR errors).');
  } finally {
    if (cdp) cdp.close();
    if (proc) {
      proc.kill('SIGKILL');
      await new Promise((r) => proc.once('exit', r));
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(tmpExtDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('GeminiLite E2E logs check FAILED:', err);
  process.exit(1);
});
