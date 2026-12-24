/* The app's own page in a real browser with no window, against the app's own engine in a scratch folder. Node 22 or later and
 * Edge or Chrome; nothing is installed and nothing of the user's is touched.   Used by documents.mjs beside it.
 * CHROME=<path> names another browser. */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(tmpdir(), 'shepherd-page-'));
/** Where a test puts the documents it opens; the app is told of it as one of its folders. */
export const docs = join(work, 'mine');
mkdirSync(docs, { recursive: true });

let passed = 0;
let failed = 0;
export const check = (ok, what, got = '') => {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${got !== '' ? '  (' + String(got).slice(0, 260) + ')' : ''}`);
};

/* ---- the engine: the Windows one built by run.ps1, the Mac one as it stands ---- */
let port = 0;
let stopEngine;
if (existsSync(join(ROOT, 'server.js'))) {
  const { startServer } = createRequire(import.meta.url)(join(ROOT, 'server.js'));
  const e = await startServer({ staticDir: ROOT, dataDir: join(work, 'data'), initialFile: null });
  e.addRoot(docs);
  port = e.port;
  stopEngine = () => { e.server.closeAllConnections(); e.server.close(); };
} else {
  const e = spawn('pwsh', ['-NoProfile', '-File', join(ROOT, 'test', 'run.ps1'), '-Serve', '-Work', work], { stdio: ['pipe', 'pipe', 'inherit'] });
  port = await new Promise((ok, no) => {
    e.stdout.on('data', (d) => { const m = String(d).match(/PORT (\d+)/); if (m) ok(+m[1]); });
    e.once('exit', () => no(new Error('the engine did not start')));
  });
  stopEngine = () => new Promise((ok) => { e.removeAllListeners('exit'); e.once('exit', ok); e.stdin.end(); });
}
export const API = 'http://127.0.0.1:' + port;

/* ---- the browser, spoken to directly ---- */
const exe = [process.env.CHROME, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((f) => f && existsSync(f));
if (!exe) throw new Error('no Edge or Chrome found; name one with CHROME=');
const profile = join(work, 'browser');
const chrome = spawn(exe, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--mute-audio', '--window-size=1280,860', 'about:blank'], { stdio: 'ignore' });
process.on('exit', () => { if (chrome.exitCode === null) chrome.kill(); }); // a test that throws leaves no browser behind
const note = join(profile, 'DevToolsActivePort');
for (let i = 0; i < 150 && !existsSync(note); i++) await sleep(100);
await sleep(200);
const [cdp, path] = readFileSync(note, 'utf8').trim().split('\n');
const ws = new WebSocket(`ws://127.0.0.1:${cdp}${path.trim()}`);
await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('the browser did not answer')); });
let last = 0;
const waiting = new Map();
const hear = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id) {
    const w = waiting.get(d.id);
    waiting.delete(d.id);
    if (d.error) w.no(new Error(d.error.message)); else w.ok(d.result);
  } else for (const h of hear) h(d);
};
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++last; waiting.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, sessionId })); });

/** A page at one of the engine's addresses, opened as a typed address is. `before` runs in it ahead of its own scripts. */
export async function open(target, before, ...args) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];
  hear.push((d) => {
    if (d.sessionId !== sessionId) return;
    if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description?.split('\n')[0] ?? d.params.exceptionDetails.text);
  });
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  if (before) await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${before})(...${JSON.stringify(args)})` }, sessionId);
  await send('Page.navigate', { url: API + target }, sessionId);
  const page = {
    errors,
    /** Runs a function in the page. The page's content policy binds what it does there, as it binds the page. */
    run: async (f, ...args) => {
      const r = await send('Runtime.evaluate', { expression: `(${f})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true, userGesture: true, allowUnsafeEvalBlockedByCSP: false }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    until: async (f, ms = 20000, ...args) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
        const v = await page.run(f, ...args).catch(() => null);
        if (v) return v;
      }
      return null;
    },
    /** A real press in the middle of what `f` finds, wherever that is after a scroll. */
    press: async (f, ...args) => {
      const at = await page.run(`(...a) => { const e = (${f})(...a); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }`, ...args);
      if (!at) return false;
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 }, sessionId);
      await sleep(500);
      return true;
    },
    shot: async () => (await send('Page.captureScreenshot', { format: 'png' }, sessionId)).data,
    key: async (key) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key }, sessionId); },
    /** The page is left, as it is when the window closes. */
    leave: () => send('Page.navigate', { url: 'about:blank' }, sessionId),
    close: () => send('Target.closeTarget', { targetId }),
  };
  await page.until(() => document.readyState === 'complete' && location.href !== 'about:blank');
  return page;
}

/** What the engine says about an answer, asked as the app's own page asks. */
export const headers = async (target) => { const r = await fetch(API + target, { headers: { 'Sec-Fetch-Site': 'same-origin' } }); await r.arrayBuffer(); return r.headers; };

/** What holds for every one of these apps, whatever a document manages to get into the page. */
export async function walls(page, rawFile) {
  console.log('\nwhat the page itself is allowed');
  const csp = (await headers('/')).get('content-security-policy') ?? '';
  const part = (n) => (csp.split(';').map((s) => s.trim()).find((s) => s.startsWith(n + ' ')) ?? '').slice(n.length + 1);
  check(part('script-src') === "'self'", "the page runs the app's own files and nothing written into it", part('script-src') || 'no rule');
  check(part('form-action') === "'none'" && part('base-uri') === "'none'" && part('object-src') === "'none'", 'it sends no form, moves no address and loads no plug-in');
  for (const t of ['/', '/app.js', '/lib/', '/api/config', '/api/raw?path=' + encodeURIComponent(rawFile)]) {
    const h = await headers(t);
    check(h.get('x-content-type-options') === 'nosniff' && !!h.get('content-security-policy'), 'said with every answer: ' + t.slice(0, 24));
  }
  const tried = await page.run(async (raw) => {
    const out = {};
    window.__ran = '';
    const put = (html) => { const d = document.createElement('div'); d.innerHTML = html; document.body.append(d); return d; };
    const a = put('<img src="/no-such-picture" onerror="window.__ran += \'handler \'">');
    const s = document.createElement('script'); s.textContent = "window.__ran += 'inline '"; document.body.append(s);
    const f = document.createElement('script'); f.src = raw; document.body.append(f);
    const l = put('<a href="javascript:void(window.__ran += \'address \')">x</a>'); l.firstChild.click();
    await new Promise((r) => setTimeout(r, 900));
    out.ran = window.__ran;
    for (const e of [a, s, f, l]) e.remove();
    return out;
  }, '/api/raw?path=' + encodeURIComponent(rawFile));
  check(tried.ran === '', 'a handler, a script, a script of a file on this computer and a script address: none runs', tried.ran);
  const made = await page.run(() => { try { return new Function('return 1')(); } catch { return 0; } });
  check(made === 0, 'text is never made into code');
}

/** A file of the document's own opened by its address, as a link in the document would open it. */
export async function alone(target, what) {
  const p = await open(target);
  await sleep(500);
  const ran = await p.run(() => document.documentElement?.getAttribute('data-ran') ?? '');
  check(ran === '', what, ran);
  await p.close();
}

export async function done() {
  await send('Browser.close').catch(() => {});
  await new Promise((r) => { if (chrome.exitCode !== null) r(); else { chrome.once('exit', r); setTimeout(() => { chrome.kill(); r(); }, 5000); } });
  await stopEngine();
  await sleep(500);
  try { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 400 }); } catch { console.log('  left behind, still in use: ' + work); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
