/* Closed before the last session has loaded, the app keeps it:  node test/closing.mjs   (see page.mjs for what it needs)
 *
 * The page saves the open files as it is left. Until 25 December 2026 it did so even when it had not read them yet, and wrote an
 * empty session over the kept one: the open files, the stars and the history were gone. Each step of the start is held here in
 * turn, the page is left, and what is kept is read back whole. */
import { existsSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { API, check, docs, done, open, ROOT, sleep } from './page.mjs';

const pdf = existsSync(join(ROOT, 'lib', 'pdf.min.js'));
const page1 = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';
const [one, two] = ['one', 'two'].map((n) => { const f = join(docs, n + (pdf ? '.pdf' : '.md')); writeFileSync(f, pdf ? page1 : '# ' + n); return f; });
const kept = {
  tabs: [{ path: one, hash: null, groupId: null }, { path: two, hash: null, groupId: null }], activePath: two,
  stars: [one], history: [{ path: one, name: 'one', ts: 1 }], sessions: [{ id: 's1', name: 'Mine', paths: [one, two], ts: 1 }], groups: [], prefs: { zoom: 1.3, tocOn: true },
};
const own = { 'Sec-Fetch-Site': 'same-origin', Origin: API, 'Content-Type': 'application/json' };
const keep = async () => { const r = await fetch(API + '/api/state', { method: 'PUT', headers: own, body: JSON.stringify(kept) }); if (r.status !== 204) throw new Error('not kept: ' + r.status); };
const read = async () => (await fetch(API + '/api/state', { headers: own })).json();
/** All that was kept is still there. An app that needs no list of files to open them has by then opened one more, the file it was
 * started with, and that is no loss. */
const whole = (now) => isDeepStrictEqual(now, kept) || (kept.tabs.every((t) => now.tabs?.some((x) => x.path === t.path)) && isDeepStrictEqual(now.stars, kept.stars)
  && isDeepStrictEqual(now.sessions, kept.sessions) && kept.history.every((h) => now.history?.some((x) => x.path === h.path)) && now.prefs?.zoom === kept.prefs.zoom && now.prefs?.tocOn === kept.prefs.tocOn);
/** In the page, before its own scripts: what it asks of one address never comes. */
const hold = (route) => {
  const real = window.fetch;
  window.fetch = (u, ...r) => (String(u).split('?')[0] === route ? new Promise(() => { window.__held = true; }) : real(u, ...r));
};

console.log('closed before the session has loaded');
for (const [route, when] of [['/api/state', 'before the session is read'], ['/api/tree', 'before its files are back'], ['/api/config', 'before the start is over']]) {
  await keep();
  const page = await open('/', hold, route);
  const held = await page.until(() => window.__held === true, 40000); // the virus scanner reads a copy just made first
  await page.leave();
  await sleep(700);
  const now = await read();
  check(!!held && whole(now), when + ', all of it is kept', held ? `${now.tabs?.length ?? 0} of 2 files, ${now.stars?.length ?? 0} of 1 stars, ${now.sessions?.length ?? 0} of 1 sessions` : 'the start was not held');
  await page.close();
}

console.log('\nclosed after it');
await keep();
const page = await open('/');
await page.until(() => typeof window.__externalOpen === 'function');
await page.run(() => { document.querySelector('#btn-toc').click(); location.href = 'about:blank'; }); // sooner than the ordinary save, which waits
await sleep(900);
const now = await read();
check(now.prefs?.tocOn === false, 'the last change is saved, however soon it is closed', 'the list of headings: ' + now.prefs?.tocOn);
const asked = (await (await fetch(API + '/api/config', { headers: own })).json()).initialFile; // a file the app was started with is one more, and in front
check([one, two, asked].filter(Boolean).join() === now.tabs?.map((t) => t.path).join() && now.activePath === (asked ?? two) && now.stars?.[0] === one, 'with the open files, the one in front and the stars', `${now.tabs?.length ?? 0} files`);
await done();
