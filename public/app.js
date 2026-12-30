/* Shepherd Markdown | MD Reader - client */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const svg = (id, cls) => '<svg class="' + (cls || 'icon') + '"><use href="#' + id + '"/></svg>';
  const basename = (p) => (p || '').split(/[\\/]/).pop();
  const stripExt = (n) => (n || '').replace(/\.(md|markdown|mdown|mkd|txt)$/i, '');

  const THEMES = [
    { id: 'auto', name: 'Auto', family: '', sw: 'linear-gradient(135deg,#ffffff 0 50%,#262624 50% 100%)', dot: '#888' },
    { id: 'light', name: 'Light', family: 'light', sw: '#ffffff', dot: '#c05f33' },
    { id: 'sepia', name: 'Sepia', family: 'light', sw: '#f9f5ec', dot: '#9b7a4b' },
    { id: 'silver', name: 'Silver', family: 'light', sw: '#e9ebee', dot: '#b25c38' },
    { id: 'true-dark', name: 'True dark', family: 'dark', sw: '#000000', dot: '#e0865e' },
    { id: 'claude', name: 'Claude', family: 'dark', sw: '#262624', dot: '#d97757' },
  ];

  const el = {
    body: document.body, sidebar: $('#sidebar'), tree: $('#tree'), searchResults: $('#search-results'),
    search: $('#search'), searchWrap: $('#search-wrap'), crumb: $('#crumb'), content: $('#content'),
    contentScroll: $('#content-scroll'), toc: $('#toc'), welcome: $('#welcome'), splitter: $('#splitter'),
    zoomLabel: $('#zoom-label'), progress: $('#progress'), toast: $('#toast'), splash: $('#splash'),
    statusbar: $('#statusbar'), tabs: $('#tabs'), tabstrip: $('#tabstrip'),
    panelStarred: $('#panel-starred'), panelRecent: $('#panel-recent'), panelSessions: $('#panel-sessions'),
    themeMenu: $('#theme-menu'), themeName: $('#theme-name'), saveMenu: $('#save-menu'), shotMenu: $('#shot-menu'),
    btnStar: $('#btn-star'), btnBack: $('#btn-back'), btnFwd: $('#btn-fwd'),
    hlLight: $('#hljs-light'), hlDark: $('#hljs-dark'), modal: $('#modal'), findbar: $('#findbar'),
    winTitle: $('#win-title'),
  };
  function setDocTitle(t) { document.title = t; if (el.winTitle) el.winTitle.textContent = t; }

  // ---- app state ----
  let tabs = [], activeTabId = null, tabSeq = 1;
  const seenTabs = new Set();
  let stars = new Set(), historyList = [], sessions = [], groups = [];
  const GROUP_COLORS = ['#77726a', '#d97757', '#d24b48', '#c8891f', '#4a9e4a', '#2f9c8f', '#8a63c9', '#cc5e93'];
  const NEWTAB = document.getElementById('btn-newtab');
  const nav = { back: [], fwd: [] };
  const prefs = { theme: 'auto', zoom: 1, wide: true, tocOn: true, sideW: 300, view: 'files', expanded: [] };
  let hydrating = true;

  // per-render context (from active tab)
  let currentPath = null, currentBaseDir = null, currentMtime = 0, currentSize = 0;
  let doc = null;            // active PDFDocumentProxy
  let pageBoxes = [];        // per-page placeholder elements, index 0 = page 1
  let pageState = [];        // per-page: { rendered, rendering, task, w, h }
  let scale = 1;             // current render scale (CSS px per PDF pt)
  let fitMode = 'width';     // 'width' | 'page' | 'fixed'
  let currentPage = 1;
  let renderToken = 0;       // bumped on every re-layout so stale renders are dropped

  pdfjsLib.GlobalWorkerOptions.workerSrc = '/lib/pdf.worker.min.js';
  const MAX_LIVE_DOCS = 6;   // keep a few documents resident for instant tab switching

  /* ================= helpers ================= */
  function escapeHtml(s) { return (s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function slugify(s) { return s.toLowerCase().trim().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-'); }
  function resolvePath(baseDir, rel) {
    if (!baseDir) return null; rel = rel.replace(/\//g, '\\');
    if (/^[a-zA-Z]:\\/.test(rel) || rel.startsWith('\\\\')) return rel;
    const parts = (baseDir + '\\' + rel).split('\\'); const out = [];
    for (const p of parts) { if (p === '') { if (out.length === 0) out.push(''); continue; } if (p === '.') continue; if (p === '..') { if (out.length > 1) out.pop(); continue; } out.push(p); }
    return out.join('\\');
  }
  let toastTimer = null;
  function toast(msg, iconId) { el.toast.innerHTML = (iconId ? svg(iconId) : '') + '<span>' + escapeHtml(msg) + '</span>'; el.toast.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.toast.classList.remove('show'), 1900); }
  function progressStart() { el.progress.classList.add('active'); el.progress.style.width = '35%'; requestAnimationFrame(() => { el.progress.style.width = '72%'; }); }
  function progressDone() { el.progress.style.width = '100%'; setTimeout(() => { el.progress.classList.remove('active'); el.progress.style.width = '0'; }, 250); }
  async function copyText(t) {
    try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(t); return true; } } catch (_) {}
    try { const ta = document.createElement('textarea'); ta.value = t; ta.style.cssText = 'position:fixed;top:-1000px;opacity:0'; document.body.appendChild(ta); ta.focus(); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok; } catch (_) { return false; }
  }
  function fmtDate(ms) { try { return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); } catch (_) { return ''; } }
  function fmtAgo(ms) { const s = (Date.now() - ms) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago'; if (s < 86400) return Math.floor(s / 3600) + 'h ago'; if (s < 604800) return Math.floor(s / 86400) + 'd ago'; return fmtDate(ms); }

  /* ================= persistence ================= */
  let saveTimer = null;
  function saveState() {
    if (hydrating) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const cur = currentTab(); if (cur) cur.scrollTop = el.contentScroll.scrollTop;
      const data = {
        tabs: tabs.filter((t) => t.path).map((t) => ({ path: t.path, hash: t.hash || null, groupId: t.groupId || null })),
        activePath: cur && cur.path ? cur.path : null,
        stars: Array.from(stars), history: historyList.slice(0, 300), sessions, groups,
        prefs: { theme: prefs.theme, zoom: prefs.zoom, wide: prefs.wide, tocOn: prefs.tocOn, sideW: prefs.sideW, view: prefs.view, expanded: Array.from(expanded), collapsedRoots: Array.from(collapsedRoots) },
      };
      fetch('/api/state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).catch(() => {});
    }, 350);
  }
  function beaconSave() {
    // Left before the kept session is read, the page has nothing to save but an empty one (until 2026-12-25 it did; test/closing.mjs).
    if (hydrating) return;
    try {
      const cur = currentTab(); if (cur) cur.scrollTop = el.contentScroll.scrollTop;
      const data = { tabs: tabs.filter((t) => t.path).map((t) => ({ path: t.path, hash: t.hash || null, groupId: t.groupId || null })), activePath: cur && cur.path ? cur.path : null, stars: Array.from(stars), history: historyList.slice(0, 300), sessions, groups, prefs: { theme: prefs.theme, zoom: prefs.zoom, wide: prefs.wide, tocOn: prefs.tocOn, sideW: prefs.sideW, view: prefs.view, expanded: Array.from(expanded), collapsedRoots: Array.from(collapsedRoots) } };
      navigator.sendBeacon('/api/state', new Blob([JSON.stringify(data)], { type: 'application/json' }));
    } catch (_) {}
  }

  /* ================= PDF engine =================
     Pages are laid out as sized placeholders up-front so the scrollbar is stable, then
     rendered lazily as they approach the viewport and released once far away. That keeps
     a 100 MB / 500-page book as smooth as a one-pager and bounds memory. */

  const RENDER_AHEAD = 1200;   // px of look-ahead above/below the viewport
  const KEEP_AHEAD  = 3000;    // px beyond which a rendered page is released
  const MAX_CANVAS_PX = 16_000_000; // guard against giant pages blowing the canvas budget

  function fmtBytes(n) {
    if (!n) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  // Scale that satisfies the current fit mode for a page's natural (scale-1) viewport.
  function scaleFor(vp1) {
    const avail = el.contentScroll.clientWidth - 64;      // page gutters
    const availH = el.contentScroll.clientHeight - 64;
    if (fitMode === 'width') return Math.max(0.1, avail / vp1.width);
    if (fitMode === 'page') return Math.max(0.1, Math.min(avail / vp1.width, availH / vp1.height));
    return prefs.zoom;                                     // 'fixed' - explicit zoom %
  }

  async function renderPdf(tab) {
    el.content.innerHTML = '';
    el.content.classList.add('pdf-doc');
    pageBoxes = []; pageState = [];
    doc = tab.doc;
    if (!doc) return;

    // page 1 sets the provisional size for every placeholder; each page corrects itself once measured
    const p1 = await doc.getPage(1);
    const vp1 = p1.getViewport({ scale: 1 });
    scale = scaleFor(vp1);
    tab.numPages = doc.numPages;

    const frag = document.createDocumentFragment();
    for (let i = 1; i <= doc.numPages; i++) {
      const box = document.createElement('div');
      box.className = 'pdf-page';
      box.dataset.p = i;
      box.style.width = Math.round(vp1.width * scale) + 'px';
      box.style.height = Math.round(vp1.height * scale) + 'px';
      const num = document.createElement('div');
      num.className = 'pdf-pagenum';
      num.textContent = i;
      box.appendChild(num);
      frag.appendChild(box);
      pageBoxes.push(box);
      pageState.push({ rendered: false, rendering: false, task: null, textDivs: null, natural: null });
    }
    el.content.appendChild(frag);

    observePages();
    updateStatus();
    // Kick the first render off without blocking: the UI (and boot) must never wait on page
    // rasterisation, which can stall while the window is minimised.
    scheduleSweep();
  }

  let io = null;
  function observePages() {
    if (io) io.disconnect();
    io = new IntersectionObserver(() => scheduleSweep(), {
      root: el.contentScroll,
      rootMargin: RENDER_AHEAD + 'px 0px',
      threshold: 0,
    });
    pageBoxes.forEach((b) => io.observe(b));
  }

  let sweepQueued = false;
  function scheduleSweep() {
    if (sweepQueued) return;
    sweepQueued = true;
    const run = () => { sweepQueued = false; sweep(); };
    // rAF does not fire while the window is hidden, so fall back to a timer there
    if (document.hidden) setTimeout(run, 0); else requestAnimationFrame(run);
  }

  // Render everything near the viewport; release what has drifted far away.
  async function sweep() {
    if (!doc || !pageBoxes.length) return;
    const top = el.contentScroll.scrollTop;
    const bottom = top + el.contentScroll.clientHeight;
    const token = renderToken;
    const wanted = [];
    for (let i = 0; i < pageBoxes.length; i++) {
      const b = pageBoxes[i];
      const bTop = b.offsetTop, bBot = bTop + b.offsetHeight;
      if (bBot >= top - RENDER_AHEAD && bTop <= bottom + RENDER_AHEAD) wanted.push(i);
      else if (bBot < top - KEEP_AHEAD || bTop > bottom + KEEP_AHEAD) releasePage(i);
    }
    trackCurrentPage(top, bottom);
    for (const i of wanted) {
      if (token !== renderToken) return;      // a re-layout superseded this sweep
      await renderPage(i);
    }
  }

  async function renderPage(i) {
    const st = pageState[i];
    if (!st || st.rendered || st.rendering) return;
    const box = pageBoxes[i];
    if (!box) return;
    st.rendering = true;
    const token = renderToken;
    try {
      const page = await doc.getPage(i + 1);
      if (token !== renderToken) { st.rendering = false; return; }
      const vp1 = page.getViewport({ scale: 1 });
      st.natural = vp1;
      // correct this page's placeholder if it differs from page 1 (mixed-size documents)
      const vp = page.getViewport({ scale });
      box.style.width = Math.round(vp.width) + 'px';
      box.style.height = Math.round(vp.height) + 'px';
      box.style.setProperty('--scale-factor', scale);

      let dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (vp.width * dpr * vp.height * dpr > MAX_CANVAS_PX) {
        dpr = Math.max(1, Math.sqrt(MAX_CANVAS_PX / (vp.width * vp.height)));
      }
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = Math.round(vp.width) + 'px';
      canvas.style.height = Math.round(vp.height) + 'px';
      const ctx = canvas.getContext('2d', { alpha: false });
      const task = page.render({ canvasContext: ctx, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
      st.task = task;
      await task.promise;
      st.task = null;
      if (token !== renderToken) { st.rendering = false; return; }

      box.querySelector('canvas')?.remove();
      box.insertBefore(canvas, box.firstChild);

      await buildTextLayer(box, page, vp, st);
      await buildLinkLayer(box, page, vp);

      st.rendered = true;
      applyHitsToPage(i);
    } catch (e) {
      if (!(e && e.name === 'RenderingCancelledException')) {
        box.classList.add('pdf-page-error');
        box.title = 'This page could not be rendered';
      }
    } finally {
      st.rendering = false;
    }
  }

  // Transparent, selectable text on top of the canvas (also powers find highlighting).
  async function buildTextLayer(box, page, vp, st) {
    try {
      box.querySelector('.textLayer')?.remove();
      const tl = document.createElement('div');
      tl.className = 'textLayer';
      box.appendChild(tl);
      const tc = await page.getTextContent();
      const textDivs = [];
      const task = pdfjsLib.renderTextLayer({ textContentSource: tc, textContent: tc, container: tl, viewport: vp, textDivs });
      await (task && task.promise ? task.promise : task);
      st.textDivs = textDivs;
    } catch (_) { /* text layer is a bonus - never fail the page over it */ }
  }

  // Clickable links, built straight from the annotations (no pdf.js link service needed).
  async function buildLinkLayer(box, page, vp) {
    try {
      box.querySelector('.linkLayer')?.remove();
      const annots = await page.getAnnotations({ intent: 'display' });
      const links = annots.filter((a) => a.subtype === 'Link' && (a.url || a.dest));
      if (!links.length) return;
      const layer = document.createElement('div');
      layer.className = 'linkLayer';
      for (const a of links) {
        const r = vp.convertToViewportRectangle(a.rect);
        const x = Math.min(r[0], r[2]), y = Math.min(r[1], r[3]);
        const w = Math.abs(r[2] - r[0]), h = Math.abs(r[3] - r[1]);
        const el2 = document.createElement('a');
        el2.className = 'pdf-link';
        el2.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px';
        if (a.url) {
          el2.href = a.url; el2.target = '_blank'; el2.rel = 'noopener noreferrer';
          el2.title = a.url;
        } else {
          el2.href = '#';
          el2.title = 'Go to destination';
          el2.addEventListener('click', (e) => { e.preventDefault(); gotoDest(a.dest); });
        }
        layer.appendChild(el2);
      }
      box.appendChild(layer);
    } catch (_) {}
  }

  function releasePage(i) {
    const st = pageState[i], box = pageBoxes[i];
    if (!st || !box || (!st.rendered && !st.rendering)) return;
    try { st.task && st.task.cancel(); } catch (_) {}
    st.task = null; st.rendered = false; st.rendering = false; st.textDivs = null;
    box.querySelector('canvas')?.remove();
    box.querySelector('.textLayer')?.remove();
    box.querySelector('.linkLayer')?.remove();
    box.querySelector('.hitLayer')?.remove();
  }

  // Re-layout after a zoom / fit change: resize placeholders, drop renders, keep the reading position.
  async function relayout() {
    if (!doc || !pageBoxes.length) return;
    const anchorPage = currentPage;
    renderToken++;
    for (let i = 0; i < pageBoxes.length; i++) releasePage(i);
    const p1 = await doc.getPage(1);
    const vp1 = (pageState[0] && pageState[0].natural) || p1.getViewport({ scale: 1 });
    scale = scaleFor(vp1);
    for (let i = 0; i < pageBoxes.length; i++) {
      const nat = pageState[i].natural || vp1;
      pageBoxes[i].style.width = Math.round(nat.width * scale) + 'px';
      pageBoxes[i].style.height = Math.round(nat.height * scale) + 'px';
      pageBoxes[i].style.setProperty('--scale-factor', scale);
    }
    gotoPage(anchorPage, false);
    scheduleSweep();
    updateZoomLabel();
  }

  function trackCurrentPage(top, bottom) {
    const mid = top + (bottom - top) * 0.35;
    let p = 1;
    for (let i = 0; i < pageBoxes.length; i++) { if (pageBoxes[i].offsetTop <= mid) p = i + 1; else break; }
    if (p !== currentPage) {
      currentPage = p;
      const cur = currentTab(); if (cur) cur.page = p;
      updatePageIndicator();
      markOutlineActive();
    }
  }

  function gotoPage(n, smooth) {
    n = Math.max(1, Math.min(pageBoxes.length || 1, n | 0));
    const box = pageBoxes[n - 1];
    if (!box) return;
    el.contentScroll.scrollTo({ top: Math.max(0, box.offsetTop - 10), behavior: smooth ? 'smooth' : 'auto' });
    currentPage = n; updatePageIndicator();
    scheduleSweep();
  }

  async function gotoDest(dest) {
    try {
      const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      if (!d) return;
      const idx = await doc.getPageIndex(d[0]);
      gotoPage(idx + 1, true);
    } catch (_) {}
  }

  function updatePageIndicator() {
    const box = $('#page-indicator');
    if (!box) return;
    const total = pageBoxes.length;
    box.hidden = !total;
    const input = $('#page-current');
    if (input && document.activeElement !== input) input.value = currentPage;
    const t = $('#page-total'); if (t) t.textContent = total ? 'of ' + total : '';
  }

  /* ---- legacy hooks kept so the shared chrome keeps working ---- */
  function bindContent() { /* PDF pages carry their own link layer; nothing to rebind */ }

  /* ---- outline (the PDF's own bookmarks; falls back to a page list) ---- */
  let outlineRows = [];   // [{ a, page }]
  async function buildToc() {
    outlineRows = [];
    if (!doc || !prefs.tocOn) { el.toc.hidden = true; return; }
    el.toc.hidden = false;
    el.toc.innerHTML = '';
    let outline = null;
    try { outline = await doc.getOutline(); } catch (_) {}

    const title = document.createElement('div');
    title.className = 'toc-title';
    title.textContent = outline && outline.length ? 'Bookmarks' : 'Pages';
    el.toc.appendChild(title);

    if (outline && outline.length) {
      const walk = (items, depth) => {
        for (const it of items) {
          const a = document.createElement('a');
          a.textContent = (it.title || '').trim() || 'Untitled';
          a.className = 'lvl-' + Math.min(4, depth + 2);
          a.href = '#';
          a.title = a.textContent;
          a.addEventListener('click', (e) => { e.preventDefault(); gotoDest(it.dest); });
          el.toc.appendChild(a);
          outlineRows.push({ a, dest: it.dest, page: null });
          if (it.items && it.items.length && depth < 3) walk(it.items, depth + 1);
        }
      };
      walk(outline, 0);
      resolveOutlinePages();
    } else {
      const n = doc.numPages;
      for (let i = 1; i <= n; i++) {
        const a = document.createElement('a');
        a.textContent = 'Page ' + i;
        a.className = 'lvl-2';
        a.href = '#';
        a.addEventListener('click', (e) => { e.preventDefault(); gotoPage(i, true); });
        el.toc.appendChild(a);
        outlineRows.push({ a, dest: null, page: i });
      }
      markOutlineActive();
    }
  }

  // Resolve each bookmark to a page number in the background so the outline can track scrolling.
  async function resolveOutlinePages() {
    const snapshot = doc;
    for (const row of outlineRows) {
      if (snapshot !== doc) return;
      try {
        const d = typeof row.dest === 'string' ? await doc.getDestination(row.dest) : row.dest;
        if (d && d[0]) row.page = (await doc.getPageIndex(d[0])) + 1;
      } catch (_) {}
    }
    markOutlineActive();
  }

  function markOutlineActive() {
    if (!outlineRows.length) return;
    let best = null;
    for (const row of outlineRows) { if (row.page && row.page <= currentPage) best = row; }
    outlineRows.forEach((r) => r.a.classList.toggle('active', r === best));
    if (best && el.toc && !el.toc.hidden) {
      const t = best.a.offsetTop, h = el.toc.clientHeight;
      if (t < el.toc.scrollTop || t > el.toc.scrollTop + h - 30) el.toc.scrollTop = Math.max(0, t - h / 2);
    }
  }

  el.contentScroll.addEventListener('scroll', () => scheduleSweep(), { passive: true });

  function updateStatus() {
    if (!doc) { el.statusbar.hidden = true; return; }
    el.statusbar.hidden = false;
    const n = doc ? doc.numPages : 0;
    $('#st-words span').textContent = n ? n.toLocaleString() + (n === 1 ? ' page' : ' pages') : '';
    $('#st-read').style.display = currentSize ? '' : 'none';
    if (currentSize) $('#st-read span').textContent = fmtBytes(currentSize);
    $('#st-mod').style.display = currentMtime ? '' : 'none';
    if (currentMtime) $('#st-mod span').textContent = 'Modified ' + fmtDate(currentMtime);
  }

  /* ================= tabs ================= */
  function currentTab() { return tabs.find((t) => t.id === activeTabId) || null; }
  function createTab(props) { const t = Object.assign({ id: tabSeq++, path: null, name: 'New tab', kind: 'pdf', doc: null, mtime: 0, size: 0, baseDir: null, hash: null, scrollTop: 0, page: 1, numPages: 0, ephemeral: false, textCache: null, groupId: null, lastUsed: Date.now() }, props); tabs.push(t); return t; }
  // PDFs stay loaded (the document object, not a DOM snapshot) so switching back is instant
  function cacheOutgoing(cur) { if (!cur) return; cur.scrollTop = el.contentScroll.scrollTop; cur.page = currentPage; clearFindHighlights(); }

  // Keep only a handful of documents resident; tear down the least-recently-used ones.
  function trimLiveDocs() {
    const live = tabs.filter((t) => t.doc && t.id !== activeTabId).sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    for (const t of live.slice(MAX_LIVE_DOCS - 1)) {
      try { t.doc.destroy(); } catch (_) {}
      t.doc = null; t.textCache = null;
    }
  }

  async function openFile(path, opts = {}) {
    closeSidebarOverlay(); // picking a file dismisses the drawer on narrow windows
    const existing = tabs.find((t) => t.path === path);
    if (existing) { if (opts.hash) existing.hash = opts.hash; await activateTab(existing.id, opts.hash); return; }
    const cur = currentTab();
    let tab;
    if (!opts.newTab && cur && !cur.path && !cur.ephemeral) { tab = cur; tab.path = path; tab.name = basename(path); }
    else tab = createTab({ path, name: basename(path) });
    tab.hash = opts.hash || null;
    pushHistory(path, tab.name);
    if (opts.pushNav !== false && cur && cur.path && cur.path !== path) { nav.back.push(cur.path); nav.fwd = []; updateNav(); }
    await activateTab(tab.id, opts.hash);
    renderTabs(); saveState();
  }
  function newBlankTab() { cacheOutgoing(currentTab()); const t = createTab({}); activeTabId = t.id; renderTab(t); renderTabs(); saveState(); }

  async function activateTab(id, hash) {
    const cur = currentTab(); if (cur && cur.id !== id) cacheOutgoing(cur);
    const tab = tabs.find((t) => t.id === id); if (!tab) return;
    activeTabId = id;
    tab.lastUsed = Date.now();
    tab.loadError = null;
    if (tab.path && !tab.doc) {
      progressStart();
      try {
        try { const s = await (await fetch('/api/stat?path=' + encodeURIComponent(tab.path))).json(); tab.mtime = s.mtime || 0; tab.size = s.size || 0; tab.name = s.name || tab.name; tab.baseDir = (s.path || tab.path).replace(/[\\/][^\\/]*$/, ''); } catch (_) {}
        const task = pdfjsLib.getDocument({
          url: '/api/pdf?path=' + encodeURIComponent(tab.path),
          isEvalSupported: false,   // a font in a PDF is never made into code (CVE-2024-4367, PDF.js before 4.2.67)
          // The file is on this machine, served over loopback, so one streamed GET beats
          // hundreds of small range round-trips. (The server still honours Range for correctness.)
          disableRange: true,
          disableStream: false,
          disableAutoFetch: false,
        });
        task.onPassword = (updatePassword, reason) => {
          const msg = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'That password did not work. Try again:' : 'This PDF is password protected. Enter its password:';
          promptModal(msg, '', 'Open').then((pw) => { if (pw == null) { try { task.destroy(); } catch (_) {} } else updatePassword(pw); });
        };
        tab.doc = await task.promise;
        tab.numPages = tab.doc.numPages;
      } catch (e) {
        tab.doc = null;
        tab.loadError = (e && e.name === 'PasswordException') ? 'This PDF is password protected.' : ((e && e.message) || 'Could not open this file.');
      } finally { progressDone(); }
      trimLiveDocs();
    }
    await renderTab(tab, hash); markActiveTab();
  }
  async function renderTab(tab, hash) {
    renderToken++;                       // supersede any in-flight page renders from the previous tab
    if (io) { io.disconnect(); io = null; }
    if (!tab || (!tab.path && !tab.doc)) {
      el.content.innerHTML = ''; el.content.classList.remove('pdf-doc');
      el.welcome.classList.remove('hidden');
      el.toc.hidden = true; el.toc.innerHTML = '';
      doc = null; pageBoxes = []; pageState = []; outlineRows = [];
      currentPath = null; currentBaseDir = null; currentMtime = 0; currentSize = 0;
      el.crumb.innerHTML = '<b>New tab</b>'; setDocTitle('Shepherd PDF | PDF Reader');
      el.statusbar.hidden = true; updateStarBtn(); updatePageIndicator(); el.contentScroll.scrollTop = 0; return;
    }
    el.welcome.classList.add('hidden');
    currentPath = tab.path; currentBaseDir = tab.baseDir; currentMtime = tab.mtime || 0; currentSize = tab.size || 0;
    el.crumb.innerHTML = tab.path ? crumbHtml(tab.path, tab.name) : '<b>' + escapeHtml(stripExt(tab.name)) + '</b>';
    setDocTitle(stripExt(tab.name));
    updateStarBtn(); markTreeActive(tab.path);

    if (tab.loadError) {
      doc = null; pageBoxes = []; pageState = []; outlineRows = [];
      el.content.classList.remove('pdf-doc');
      el.content.innerHTML = '<div class="pdf-error"><div class="pdf-error-title">Could not open this PDF</div><div class="pdf-error-msg"></div><div class="pdf-error-path"></div></div>';
      el.content.querySelector('.pdf-error-msg').textContent = tab.loadError;
      el.content.querySelector('.pdf-error-path').textContent = tab.path;
      el.toc.hidden = true; el.statusbar.hidden = true; updatePageIndicator();
      return;
    }

    currentPage = tab.page || 1;
    await renderPdf(tab);
    await buildToc();
    // restore the reading position: an explicit page (from a link) wins over the saved scroll
    const wantPage = hash && /^page=(\d+)$/i.test(hash) ? parseInt(hash.split('=')[1], 10) : null;
    if (wantPage) gotoPage(wantPage, false);
    else if (tab.scrollTop) { el.contentScroll.scrollTop = tab.scrollTop; scheduleSweep(); }
    else if (tab.page > 1) gotoPage(tab.page, false);
    updatePageIndicator(); updateZoomLabel();
    if (el.findbar && !el.findbar.hidden && !findAll && findQuery) setTimeout(() => findInPage(findQuery), 60);
  }
  function closeTab(id, ev) {
    if (ev) ev.stopPropagation();
    const idx = tabs.findIndex((t) => t.id === id); if (idx < 0) return;
    const wasActive = tabs[idx].id === activeTabId;
    try { tabs[idx].doc && tabs[idx].doc.destroy(); } catch (_) {}   // free the PDF's memory
    tabs[idx].doc = null; tabs[idx].textCache = null;
    if (wasActive) { doc = null; pageBoxes = []; pageState = []; }
    tabs.splice(idx, 1);
    normalizeGroups();
    renderTabs(); saveState();
    if (wasActive) { const next = tabs[idx] || tabs[idx - 1]; if (next) activateTab(next.id); else { activeTabId = null; renderTab(null); } }
  }
  function scrollActiveTabIntoView() { const a = el.tabs.querySelector('.tab.active'); if (a) a.scrollIntoView({ inline: 'nearest', block: 'nearest' }); }
  function markActiveTab() { $$('.tab', el.tabs).forEach((t) => t.classList.toggle('active', +t.dataset.id === activeTabId)); scrollActiveTabIntoView(); }
  el.tabs.addEventListener('wheel', (e) => { if (e.deltaY && !e.shiftKey) { el.tabs.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });

  function makeTab(t) {
    const d = document.createElement('div'); d.className = 'tab' + (t.id === activeTabId ? ' active' : ''); d.draggable = true; d.dataset.id = t.id;
    if (!seenTabs.has(t.id)) { d.classList.add('enter'); seenTabs.add(t.id); }
    const starred = t.path && stars.has(t.path);
    d.innerHTML = '<span class="t-ico">' + svg(starred ? 'i-star-fill' : 'i-file') + '</span><span class="t-name"></span><span class="t-close">' + svg('i-x') + '</span>';
    d.querySelector('.t-name').textContent = stripExt(t.name); d.title = t.path || t.name;
    d.addEventListener('click', () => activateTab(t.id));
    d.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t.id); } });
    d.querySelector('.t-close').addEventListener('click', (e) => closeTab(t.id, e));
    d.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); openTabMenu(t, e.clientX, e.clientY); });
    d.addEventListener('dragstart', (e) => { d.classList.add('dragging'); e.dataTransfer.setData('text/tab', String(t.id)); e.dataTransfer.effectAllowed = 'move'; });
    d.addEventListener('dragend', () => { d.classList.remove('dragging'); $$('.tab, .group-chip', el.tabs).forEach((x) => x.classList.remove('dragover')); });
    d.addEventListener('dragover', (e) => { e.preventDefault(); d.classList.add('dragover'); });
    d.addEventListener('dragleave', () => d.classList.remove('dragover'));
    d.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); d.classList.remove('dragover'); onTabDrop(parseInt(e.dataTransfer.getData('text/tab')), t.id); });
    return d;
  }
  function makeChip(g, count) {
    const chip = document.createElement('div'); chip.className = 'group-chip'; chip.style.setProperty('--grp', g.color); chip.dataset.group = g.id;
    chip.innerHTML = (g.name ? '<span class="grp-name"></span>' : '') + (g.collapsed ? '<span class="grp-count">' + count + '</span>' : '');
    if (g.name) chip.querySelector('.grp-name').textContent = g.name;
    chip.title = (g.name || 'Tab group') + ' - click to ' + (g.collapsed ? 'expand' : 'collapse') + ', right-click for options';
    chip.addEventListener('click', (e) => { e.stopPropagation(); g.collapsed = !g.collapsed; renderTabs(); saveState(); });
    chip.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); openGroupMenu(g, e.clientX, e.clientY); });
    chip.addEventListener('dragover', (e) => { e.preventDefault(); chip.classList.add('dragover'); });
    chip.addEventListener('dragleave', () => chip.classList.remove('dragover'));
    chip.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); chip.classList.remove('dragover'); addTabToGroup(parseInt(e.dataTransfer.getData('text/tab')), g.id); });
    return chip;
  }
  function renderTabs() {
    el.tabs.innerHTML = '';
    seenTabs.forEach((id) => { if (!tabs.some((t) => t.id === id)) seenTabs.delete(id); });
    let i = 0;
    while (i < tabs.length) {
      const t = tabs[i]; const g = t.groupId ? groups.find((x) => x.id === t.groupId) : null;
      if (g) {
        const gt = []; let j = i; while (j < tabs.length && tabs[j].groupId === g.id) { gt.push(tabs[j]); j++; }
        const wrap = document.createElement('div'); wrap.className = 'tab-group' + (g.collapsed ? ' collapsed' : ''); wrap.style.setProperty('--grp', g.color);
        wrap.appendChild(makeChip(g, gt.length));
        if (!g.collapsed) gt.forEach((x) => wrap.appendChild(makeTab(x)));
        el.tabs.appendChild(wrap); i = j;
      } else { el.tabs.appendChild(makeTab(t)); i++; }
    }
    if (NEWTAB) el.tabs.appendChild(NEWTAB);
    scrollActiveTabIntoView();
    if (prefs.view === 'sessions') renderSessions();
  }
  function onTabDrop(fromId, toId) {
    const fi = tabs.findIndex((t) => t.id === fromId), ti0 = tabs.findIndex((t) => t.id === toId);
    if (fi < 0 || ti0 < 0 || fromId === toId) return;
    const target = tabs[ti0]; const [m] = tabs.splice(fi, 1);
    const ni = tabs.findIndex((t) => t.id === toId); tabs.splice(ni, 0, m);
    m.groupId = target.groupId || null;
    normalizeGroups(); renderTabs(); saveState();
  }
  function normalizeGroups() {
    groups = groups.filter((g) => tabs.some((t) => t.groupId === g.id));
    const out = [], placed = new Set();
    for (const t of tabs) {
      if (placed.has(t.id)) continue;
      if (t.groupId) { for (const gt of tabs) if (gt.groupId === t.groupId && !placed.has(gt.id)) { out.push(gt); placed.add(gt.id); } }
      else { out.push(t); placed.add(t.id); }
    }
    tabs = out;
  }
  /* ---- group operations ---- */
  function nextGroupColor() { const used = groups.map((g) => g.color); return GROUP_COLORS.find((c) => !used.includes(c)) || GROUP_COLORS[groups.length % GROUP_COLORS.length]; }
  function newGroupWith(tabId) { const id = 'g' + tabSeq++; groups.push({ id, name: '', color: nextGroupColor(), collapsed: false }); const t = tabs.find((x) => x.id === tabId); if (t) t.groupId = id; normalizeGroups(); renderTabs(); saveState(); }
  function newTabInGroup(groupId) { const t = createTab({ groupId }); normalizeGroups(); activeTabId = t.id; renderTab(t); renderTabs(); saveState(); }
  function addTabToGroup(tabId, groupId) { const t = tabs.find((x) => x.id === tabId); if (t) t.groupId = groupId; normalizeGroups(); renderTabs(); saveState(); }
  function removeFromGroup(tabId) { const t = tabs.find((x) => x.id === tabId); if (t) t.groupId = null; normalizeGroups(); renderTabs(); saveState(); }
  function ungroup(groupId) { tabs.forEach((t) => { if (t.groupId === groupId) t.groupId = null; }); groups = groups.filter((g) => g.id !== groupId); normalizeGroups(); renderTabs(); saveState(); }
  function closeGroup(groupId) { const wasActive = tabs.some((t) => t.groupId === groupId && t.id === activeTabId); tabs = tabs.filter((t) => t.groupId !== groupId); groups = groups.filter((g) => g.id !== groupId); normalizeGroups(); if (wasActive) { const n = tabs[0]; if (n) { activeTabId = n.id; activateTab(n.id); } else { activeTabId = null; renderTab(null); } } renderTabs(); saveState(); }
  function closeOtherTabs(keepId) { tabs = tabs.filter((t) => t.id === keepId); normalizeGroups(); if (activeTabId !== keepId) { activeTabId = keepId; activateTab(keepId); } renderTabs(); saveState(); }
  function closeTabsToRight(fromId) { const idx = tabs.findIndex((t) => t.id === fromId); if (idx < 0) return; const removed = tabs.slice(idx + 1); tabs = tabs.slice(0, idx + 1); normalizeGroups(); if (removed.some((t) => t.id === activeTabId)) { activeTabId = fromId; activateTab(fromId); } renderTabs(); saveState(); }
  /* ---- context menus ---- */
  let ctxMenuEl = null;
  function closeContextMenu() { if (ctxMenuEl) { ctxMenuEl.remove(); ctxMenuEl = null; } }
  function showContextMenu(items, x, y) {
    closeContextMenu();
    const m = document.createElement('div'); m.className = 'ctx-menu';
    items.forEach((it) => {
      if (it.sep) { const s = document.createElement('div'); s.className = 'ctx-sep'; m.appendChild(s); return; }
      if (it.custom) { m.appendChild(it.custom); return; }
      const r = document.createElement('div'); r.className = 'ctx-item' + (it.danger ? ' danger' : '');
      r.innerHTML = (it.dot ? '<span class="dot" style="background:' + it.dot + '"></span>' : (it.icon ? svg(it.icon) : '<span style="width:15px"></span>')) + '<span class="lbl"></span>';
      r.querySelector('.lbl').textContent = it.label;
      r.addEventListener('click', () => { closeContextMenu(); if (it.fn) it.fn(); });
      m.appendChild(r);
    });
    document.body.appendChild(m);
    const rc = m.getBoundingClientRect();
    m.style.left = Math.max(6, Math.min(x, window.innerWidth - rc.width - 8)) + 'px';
    m.style.top = Math.max(6, Math.min(y, window.innerHeight - rc.height - 8)) + 'px';
    ctxMenuEl = m;
  }
  document.addEventListener('click', closeContextMenu);
  window.addEventListener('blur', closeContextMenu);
  function openTabMenu(t, x, y) {
    const items = [{ label: 'Close tab', icon: 'i-x', fn: () => closeTab(t.id) }, { label: 'Close other tabs', fn: () => closeOtherTabs(t.id) }, { label: 'Close tabs to the right', fn: () => closeTabsToRight(t.id) }, { sep: true }];
    if (t.groupId) items.push({ label: 'Remove from group', fn: () => removeFromGroup(t.id) });
    else {
      items.push({ label: 'Add tab to new group', icon: 'i-plus', fn: () => newGroupWith(t.id) });
      groups.forEach((g) => items.push({ label: 'Add to ' + (g.name || 'group'), dot: g.color, fn: () => addTabToGroup(t.id, g.id) }));
    }
    showContextMenu(items, x, y);
  }
  function openGroupMenu(g, x, y) {
    const palette = document.createElement('div'); palette.className = 'ctx-colors';
    GROUP_COLORS.forEach((c) => { const s = document.createElement('button'); s.className = 'ctx-color' + (c === g.color ? ' on' : ''); s.style.background = c; s.addEventListener('click', () => { g.color = c; closeContextMenu(); renderTabs(); saveState(); }); palette.appendChild(s); });
    const items = [{ custom: palette }, { sep: true },
      { label: 'Rename group', fn: async () => { const n = await promptModal('Name this group', g.name || '', 'Save'); if (n != null) { g.name = n.trim(); renderTabs(); saveState(); } } },
      { label: g.collapsed ? 'Expand group' : 'Collapse group', fn: () => { g.collapsed = !g.collapsed; renderTabs(); saveState(); } },
      { label: 'New tab in group', icon: 'i-plus', fn: () => newTabInGroup(g.id) },
      { sep: true },
      { label: 'Ungroup', fn: () => ungroup(g.id) },
      { label: 'Close group', icon: 'i-x', danger: true, fn: () => closeGroup(g.id) }];
    showContextMenu(items, x, y);
  }

  function crumbHtml(path, name) { if (!path) return '<b>' + escapeHtml(name || 'Untitled') + '</b>'; const parts = path.split(/[\\/]/); const file = parts.pop(); const tail = parts.slice(-2).join(' / '); return (tail ? escapeHtml(tail) + ' / ' : '') + '<b>' + escapeHtml(file) + '</b>'; }

  /* ---- nav history (back/forward within tab) ---- */
  function updateNav() { el.btnBack.disabled = !nav.back.length; el.btnFwd.disabled = !nav.fwd.length; }
  function navBack() { if (!nav.back.length) return; if (currentPath) nav.fwd.push(currentPath); const p = nav.back.pop(); openFile(p, { pushNav: false }); updateNav(); }
  function navFwd() { if (!nav.fwd.length) return; if (currentPath) nav.back.push(currentPath); const p = nav.fwd.pop(); openFile(p, { pushNav: false }); updateNav(); }

  /* ================= stars / history / sessions ================= */
  function updateStarBtn() { const on = currentPath && stars.has(currentPath); el.btnStar.classList.toggle('on', !!on); el.btnStar.querySelector('use').setAttribute('href', on ? '#i-star-fill' : '#i-star'); el.btnStar.disabled = !currentPath; el.btnStar.style.opacity = currentPath ? '' : '.4'; }
  function toggleStar(path) { if (!path) return; const adding = !stars.has(path); if (adding) stars.add(path); else stars.delete(path); updateStarBtn(); if (adding) popEl($('#btn-star svg')); renderTabs(); if (prefs.view === 'starred') renderStarred(); saveState(); }
  function pushHistory(path, name) { if (!path) return; historyList = historyList.filter((h) => h.path !== path); historyList.unshift({ path, name: name || basename(path), t: Date.now() }); if (historyList.length > 300) historyList.length = 300; if (prefs.view === 'recent') renderRecent(); saveState(); }

  function fileRow(item, opts = {}) {
    const d = document.createElement('div'); d.className = 'li-item' + (item.path === currentPath ? ' active' : '');
    d.innerHTML = '<span class="li-ico">' + svg('i-file') + '</span><div class="li-body"><div class="li-name"></div>' + (opts.meta ? '<div class="li-meta"></div>' : '') + '</div><div class="li-act"></div>';
    d.querySelector('.li-name').textContent = stripExt(item.name || basename(item.path)); d.title = item.path;
    if (opts.meta) d.querySelector('.li-meta').textContent = opts.meta;
    const act = d.querySelector('.li-act');
    (opts.actions || []).forEach((a) => { const b = document.createElement('button'); b.className = 'li-btn' + (a.cls ? ' ' + a.cls : ''); b.title = a.title; b.innerHTML = svg(a.icon); b.addEventListener('click', (e) => { e.stopPropagation(); a.fn(); }); act.appendChild(b); });
    d.addEventListener('click', () => openFile(item.path));
    return d;
  }
  function emptyPanel(iconId, text) { return '<div class="panel-empty">' + svg(iconId) + '<div>' + text + '</div></div>'; }

  function renderStarred() {
    el.panelStarred.innerHTML = '<div class="panel-head"><span class="ph-title">Starred library</span></div>';
    const list = Array.from(stars);
    if (!list.length) { el.panelStarred.insertAdjacentHTML('beforeend', emptyPanel('i-star', 'Star a file to keep it here.<br>Use the star in the toolbar.')); return; }
    list.forEach((p) => el.panelStarred.appendChild(fileRow({ path: p }, { actions: [{ icon: 'i-star-fill', cls: 'star', title: 'Unstar', fn: () => toggleStar(p) }] })));
  }
  function renderRecent() {
    el.panelRecent.innerHTML = '<div class="panel-head"><span class="ph-title">Recent history</span>' + (historyList.length ? '<span class="ph-act" id="clear-recent">' + svg('i-x') + 'Clear</span>' : '') + '</div>';
    if (!historyList.length) { el.panelRecent.insertAdjacentHTML('beforeend', emptyPanel('i-clock', 'Files you open show up here.')); return; }
    historyList.forEach((h) => el.panelRecent.appendChild(fileRow({ path: h.path, name: h.name }, { meta: fmtAgo(h.t), actions: [{ icon: stars.has(h.path) ? 'i-star-fill' : 'i-star', cls: stars.has(h.path) ? 'star' : '', title: 'Star', fn: () => { toggleStar(h.path); renderRecent(); } }] })));
    const clr = $('#clear-recent'); if (clr) clr.addEventListener('click', () => { historyList = []; renderRecent(); saveState(); });
  }
  function renderSessions() {
    el.panelSessions.innerHTML = '<div class="panel-head"><span class="ph-title">Sessions</span><span class="ph-act" id="save-session">' + svg('i-plus') + 'Save tabs</span></div>';
    if (groups.length) {
      el.panelSessions.insertAdjacentHTML('beforeend', '<div class="panel-sub">Tab groups</div>');
      groups.forEach((g) => {
        const count = tabs.filter((t) => t.groupId === g.id).length;
        const d = document.createElement('div'); d.className = 'li-item';
        d.innerHTML = '<span class="grp-dot2" style="background:' + g.color + '"></span><div class="li-body"><div class="li-name"></div><div class="li-meta"></div></div><div class="li-act"></div>';
        d.querySelector('.li-name').textContent = g.name || 'Group';
        d.querySelector('.li-meta').textContent = count + ' tab' + (count === 1 ? '' : 's') + (g.collapsed ? ' · collapsed' : '');
        const cl = document.createElement('button'); cl.className = 'li-btn'; cl.title = 'Close group and all its tabs'; cl.innerHTML = svg('i-x'); cl.addEventListener('click', (e) => { e.stopPropagation(); closeGroup(g.id); }); d.querySelector('.li-act').appendChild(cl);
        d.addEventListener('click', () => { g.collapsed = false; const first = tabs.find((t) => t.groupId === g.id); if (first) activateTab(first.id); renderTabs(); saveState(); });
        el.panelSessions.appendChild(d);
      });
      el.panelSessions.insertAdjacentHTML('beforeend', '<div class="panel-sub">Saved sessions</div>');
    }
    if (!sessions.length) { el.panelSessions.insertAdjacentHTML('beforeend', emptyPanel('i-layers', 'Save your open tabs as a session,<br>then reopen them any time.')); }
    sessions.forEach((s) => {
      const d = document.createElement('div'); d.className = 'li-item';
      d.innerHTML = '<span class="li-ico">' + svg('i-layers') + '</span><div class="li-body"><div class="li-name"></div><div class="li-meta"></div></div><div class="li-act"></div>';
      d.querySelector('.li-name').textContent = s.name; d.querySelector('.li-meta').textContent = s.paths.length + ' tab' + (s.paths.length === 1 ? '' : 's') + ' · ' + fmtAgo(s.created);
      const act = d.querySelector('.li-act');
      const del = document.createElement('button'); del.className = 'li-btn'; del.title = 'Delete session'; del.innerHTML = svg('i-x'); del.addEventListener('click', (e) => { e.stopPropagation(); sessions = sessions.filter((x) => x.id !== s.id); renderSessions(); saveState(); }); act.appendChild(del);
      d.addEventListener('click', () => openSession(s));
      el.panelSessions.appendChild(d);
    });
    const save = $('#save-session'); if (save) save.addEventListener('click', doSaveSession);
  }
  async function doSaveSession() {
    const paths = tabs.filter((t) => t.path).map((t) => t.path);
    if (!paths.length) { toast('No file tabs to save', 'i-info'); return; }
    const name = await promptModal('Name this session', 'Session ' + (sessions.length + 1), 'Save');
    if (name == null) return;
    sessions.unshift({ id: tabSeq++ + '-' + paths.length, name: name.trim() || ('Session ' + (sessions.length + 1)), paths, created: Date.now() });
    renderSessions(); saveState(); toast('Session saved', 'i-check');
  }
  async function openSession(s) { for (const p of s.paths) { if (!tabs.find((t) => t.path === p)) createTab({ path: p, name: basename(p) }); } const first = tabs.find((t) => t.path === s.paths[0]); if (first) await activateTab(first.id); renderTabs(); saveState(); toast('Opened "' + s.name + '"', 'i-layers'); }

  /* ================= views ================= */
  const expanded = new Set();
  const collapsedRoots = new Set();
  function showPanel(view) {
    prefs.view = view;
    $$('.vsw').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    const searching = el.search.value.trim().length >= 2;
    el.tree.hidden = !(view === 'files' && !searching);
    el.searchResults.hidden = !(view === 'files' && searching);
    el.panelStarred.hidden = view !== 'starred'; el.panelRecent.hidden = view !== 'recent'; el.panelSessions.hidden = view !== 'sessions';
    if (view === 'starred') renderStarred(); else if (view === 'recent') renderRecent(); else if (view === 'sessions') renderSessions();
    const active = view === 'files' ? (searching ? el.searchResults : el.tree) : (view === 'starred' ? el.panelStarred : view === 'recent' ? el.panelRecent : el.panelSessions);
    retrigger(active, 'pin');
    saveState();
  }
  $$('.vsw').forEach((b) => b.addEventListener('click', () => showPanel(b.dataset.view)));

  /* ================= tree ================= */
  let treeData = null;
  async function loadTree() { const r = await fetch('/api/tree'); const data = await r.json(); treeData = data.roots; renderTree(); }
  function renderTree() {
    el.tree.innerHTML = '';
    if (!treeData || !treeData.length) { el.tree.innerHTML = emptyPanel('i-folder', 'No folders open.<br>Use Open folder below.'); return; }
    treeData.forEach((root) => {
      const section = document.createElement('div'); section.className = 'root-section';
      const collapsed = collapsedRoots.has(root.path);
      const header = document.createElement('div'); header.className = 'root-header' + (collapsed ? '' : ' open'); header.title = root.path;
      header.innerHTML = '<span class="twist">' + svg('i-chevron', 'icon') + '</span><span class="ico">' + svg('i-folder') + '</span><span class="label"></span><span class="root-act"><button class="li-btn root-remove" title="Remove this folder">' + svg('i-x') + '</button></span>';
      header.querySelector('.twist svg').style.cssText = 'width:12px;height:12px';
      header.querySelector('.label').textContent = root.name;
      const body = document.createElement('div'); body.className = 'root-body' + (collapsed ? ' collapsed' : '');
      if (root.children.length) root.children.forEach((c) => body.appendChild(nodeEl(c)));
      else { const em = document.createElement('div'); em.className = 'root-empty'; em.textContent = 'No markdown files here'; body.appendChild(em); }
      header.addEventListener('click', () => { const nc = !collapsedRoots.has(root.path); if (nc) collapsedRoots.add(root.path); else collapsedRoots.delete(root.path); body.classList.toggle('collapsed', nc); header.classList.toggle('open', !nc); saveState(); });
      header.querySelector('.root-remove').addEventListener('click', (e) => { e.stopPropagation(); removeRoot(root.path); });
      section.appendChild(header); section.appendChild(body); el.tree.appendChild(section);
    });
    markTreeActive(currentPath);
  }
  async function removeRoot(path) {
    try { await fetch('/api/removeroot?path=' + encodeURIComponent(path), { method: 'POST' }); collapsedRoots.delete(path); await loadTree(); toast('Folder removed', 'i-check'); saveState(); } catch (_) {}
  }
  function nodeEl(node) {
    const wrap = document.createElement('div'); wrap.className = 'tree-item';
    const row = document.createElement('div'); row.className = 'row'; row.dataset.path = node.path;
    if (node.type === 'dir') {
      const isOpen = expanded.has(node.path); row.classList.toggle('open', isOpen);
      row.innerHTML = '<span class="twist">' + svg('i-chevron', 'icon') + '</span><span class="ico">' + svg('i-folder') + '</span><span class="label"></span>';
      row.querySelector('.twist svg').style.cssText = 'width:12px;height:12px'; row.querySelector('.label').textContent = node.name;
      const kids = document.createElement('div'); kids.className = 'children' + (isOpen ? '' : ' collapsed'); node.children.forEach((c) => kids.appendChild(nodeEl(c)));
      row.addEventListener('click', () => { const open = kids.classList.toggle('collapsed'); row.classList.toggle('open', !open); if (open) expanded.delete(node.path); else expanded.add(node.path); saveState(); });
      wrap.appendChild(row); wrap.appendChild(kids);
    } else {
      row.classList.add('file');
      row.innerHTML = '<span class="twist"></span><span class="ico">' + svg('i-file') + '</span><span class="label"></span>';
      row.querySelector('.label').textContent = stripExt(node.name); row.title = node.name;
      row.addEventListener('click', (e) => openFile(node.path, { newTab: e.ctrlKey || e.metaKey }));
      row.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openFile(node.path, { newTab: true }); } });
      wrap.appendChild(row);
    }
    return wrap;
  }
  function markTreeActive(path) {
    $$('.row', el.tree).forEach((r) => r.classList.toggle('active', r.dataset.path === path));
    if (path) { let node = $$('.row', el.tree).find((r) => r.dataset.path === path); while (node) { const kids = node.closest('.children'); if (!kids) break; kids.classList.remove('collapsed'); const parentRow = kids.previousElementSibling; if (parentRow && parentRow.classList.contains('row')) { parentRow.classList.add('open'); node = parentRow; } else break; } }
  }

  /* ================= search ================= */
  let searchTimer = null;
  el.search.addEventListener('input', () => { clearTimeout(searchTimer); const q = el.search.value.trim(); if (prefs.view !== 'files') showPanel('files'); if (q.length < 2) { el.searchResults.hidden = true; el.tree.hidden = false; return; } searchTimer = setTimeout(() => runSearch(q), 170); });
  async function runSearch(q) {
    const r = await fetch('/api/search?q=' + encodeURIComponent(q)); const data = await r.json();
    el.tree.hidden = true; el.searchResults.hidden = false;
    if (!data.results.length) { el.searchResults.innerHTML = emptyPanel('i-search', 'No matches for "' + escapeHtml(q) + '"'); return; }
    el.searchResults.innerHTML = '';
    data.results.forEach((res) => { const d = document.createElement('div'); d.className = 'sr-item'; d.innerHTML = '<div class="sr-name"></div>' + (res.snippet ? '<div class="sr-snip"></div>' : ''); d.querySelector('.sr-name').textContent = stripExt(res.name); if (res.snippet) d.querySelector('.sr-snip').textContent = res.snippet; d.addEventListener('click', () => openFile(res.path)); el.searchResults.appendChild(d); });
  }
  el.search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { el.search.value = ''; el.searchResults.hidden = true; el.tree.hidden = false; } });

  /* ================= theme ================= */
  function themeById(id) { return THEMES.find((t) => t.id === id) || THEMES[1]; }
  function resolveTheme(id) { if (id === 'auto') return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'claude' : 'light'; return id; }
  function currentFamily() { return themeById(resolveTheme(prefs.theme)).family; }
  function applyTheme() {
    const resolved = resolveTheme(prefs.theme); const fam = themeById(resolved).family;
    el.body.setAttribute('data-theme', resolved); localStorage.setItem('smd-theme-boot', prefs.theme);
    el.themeName.textContent = themeById(prefs.theme).name;
    $$('.menu-item', el.themeMenu).forEach((mi) => mi.classList.toggle('sel', mi.dataset.id === prefs.theme));
    el.body.classList.toggle('pdf-dark-ok', fam === 'dark');   // "dim pages" is only offered on dark themes
    applyInvert();
    sendTitleTheme();
  }
  function buildThemeMenu() {
    THEMES.forEach((t) => {
      const item = document.createElement('div'); item.className = 'menu-item'; item.dataset.id = t.id;
      item.innerHTML = '<span class="swatch" style="background:' + t.sw + '"></span><span class="mlabel">' + t.name + '</span>' + svg('i-check', 'icon check');
      item.querySelector('.swatch').insertAdjacentHTML('beforeend', '<i style="position:absolute;right:3px;bottom:3px;width:7px;height:7px;border-radius:50%;background:' + t.dot + '"></i>');
      item.addEventListener('click', () => { prefs.theme = t.id; applyTheme(); closeAllMenus(); saveState(); });
      el.themeMenu.appendChild(item);
    });
  }
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (prefs.theme === 'auto') applyTheme(); });

  /* ================= menus ================= */
  function closeAllMenus() { [el.themeMenu, el.saveMenu, el.shotMenu].forEach((m) => { m.hidden = true; }); }
  function toggleMenu(m) { const wasHidden = m.hidden; closeAllMenus(); m.hidden = !wasHidden; }
  $('#btn-theme').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(el.themeMenu); });
  $('#btn-save').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(el.saveMenu); });
  $('#btn-shot').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(el.shotMenu); });
  document.addEventListener('click', (e) => { if (!e.target.closest('.menu-wrap')) closeAllMenus(); });

  /* ================= zoom / fit / layout ================= */
  // Zoom sets an explicit scale; the fit button flips between fit-width and fit-page.
  function updateZoomLabel() {
    if (!el.zoomLabel) return;
    el.zoomLabel.textContent = fitMode === 'width' ? 'Fit' : (fitMode === 'page' ? 'Page' : Math.round(prefs.zoom * 100) + '%');
    const b = $('#btn-width'); if (b) { b.classList.toggle('on', fitMode !== 'width'); b.title = fitMode === 'page' ? 'Fit page (click for fit width)' : 'Fit width (click for fit page)'; }
  }
  function applyZoom() { updateZoomLabel(); relayout(); }
  function applyWidth() { updateZoomLabel(); relayout(); }
  function applySideW() { document.documentElement.style.setProperty('--side-w', prefs.sideW + 'px'); }
  function updateTocFit() { var row = document.getElementById('content-row'); el.body.classList.toggle('toc-hide', !row || row.clientWidth < 700); }
  function applyInvert() { el.body.classList.toggle('pdf-invert', !!prefs.dimPages); const b = $('#btn-invert'); if (b) b.classList.toggle('on', !!prefs.dimPages); }
  function stepZoom(delta) {
    if (fitMode !== 'fixed') { prefs.zoom = +scale.toFixed(2); fitMode = 'fixed'; }   // start from what is on screen
    prefs.zoom = Math.max(0.25, Math.min(5, +(prefs.zoom + delta).toFixed(2)));
    applyZoom(); saveState();
  }
  $('#btn-zoom-in').addEventListener('click', () => stepZoom(0.15));
  $('#btn-zoom-out').addEventListener('click', () => stepZoom(-0.15));
  el.zoomLabel.addEventListener('click', () => { fitMode = 'width'; applyZoom(); saveState(); });
  $('#btn-width').addEventListener('click', () => { fitMode = fitMode === 'width' ? 'page' : 'width'; applyWidth(); saveState(); });
  $('#btn-invert').addEventListener('click', () => { prefs.dimPages = !prefs.dimPages; applyInvert(); saveState(); });
  $('#btn-sidebar').addEventListener('click', () => { el.sidebar.classList.toggle('hidden'); requestAnimationFrame(updateTocFit); });
  // In narrow/overlay mode the sidebar covers the toggle button, so give it its own ways to close.
  function sidebarIsOverlay() { return window.matchMedia('(max-width: 860px)').matches; }
  function closeSidebarOverlay() { if (sidebarIsOverlay() && !el.sidebar.classList.contains('hidden')) { el.sidebar.classList.add('hidden'); requestAnimationFrame(updateTocFit); } }
  $('#sidebar-scrim').addEventListener('click', closeSidebarOverlay);
  $('#btn-toc').addEventListener('click', () => { prefs.tocOn = !prefs.tocOn; $('#btn-toc').classList.toggle('on', prefs.tocOn); buildToc(); saveState(); });
  $('#btn-print').addEventListener('click', () => window.print());
  $('#btn-back').addEventListener('click', navBack); $('#btn-fwd').addEventListener('click', navFwd);
  $('#btn-newtab').addEventListener('click', newBlankTab);
  $('#btn-star').addEventListener('click', () => toggleStar(currentPath));
  $('#btn-refresh').addEventListener('click', () => { retrigger($('#btn-refresh svg'), 'spin'); loadTree(); const t = currentTab(); if (t && t.path) { try { t.doc && t.doc.destroy(); } catch (_) {} t.doc = null; t.textCache = null; activateTab(t.id); } });
  // copy the text of the page you are looking at (the closest PDF equivalent of "copy document")
  $('#btn-copy').addEventListener('click', async () => {
    if (!doc) { toast('Open a PDF first', 'i-info'); return; }
    try {
      const page = await doc.getPage(currentPage);
      const tc = await page.getTextContent();
      const text = itemsToText(tc.items);
      if (!text.trim()) { toast('No selectable text on this page', 'i-info'); return; }
      if (await copyText(text)) toast('Page ' + currentPage + ' text copied', 'i-check');
    } catch (_) { toast('Could not copy this page', 'i-info'); }
  });

  /* ---- page navigation ---- */
  function itemsToText(items) {
    let out = '', lastY = null;
    for (const it of items) {
      if (it.str === undefined) continue;
      const y = it.transform ? it.transform[5] : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) out += '\n';
      out += it.str;
      if (it.hasEOL) out += '\n';
      lastY = y;
    }
    return out;
  }
  $('#page-prev').addEventListener('click', () => gotoPage(currentPage - 1, true));
  $('#page-next').addEventListener('click', () => gotoPage(currentPage + 1, true));
  $('#page-current').addEventListener('change', (e) => { const n = parseInt(e.target.value, 10); if (n) gotoPage(n, true); else updatePageIndicator(); });
  $('#page-current').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });

  (() => { let dragging = false; el.splitter.addEventListener('mousedown', (e) => { dragging = true; e.preventDefault(); document.body.style.cursor = 'col-resize'; }); window.addEventListener('mousemove', (e) => { if (!dragging) return; prefs.sideW = Math.max(180, Math.min(560, e.clientX)); applySideW(); }); window.addEventListener('mouseup', () => { if (dragging) { dragging = false; document.body.style.cursor = ''; saveState(); } }); })();

  /* ================= save as ================= */
  async function saveFile(suggested, mime, content) {
    try {
      if (window.showSaveFilePicker) { const h = await window.showSaveFilePicker({ suggestedName: suggested, types: [{ description: mime, accept: { [mime]: ['.' + suggested.split('.').pop()] } }] }); const w = await h.createWritable(); await w.write(content); await w.close(); return true; }
    } catch (e) { if (e && e.name === 'AbortError') return false; }
    try { const blob = content instanceof Blob ? content : new Blob([content], { type: mime }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = suggested; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); return true; } catch (_) { return false; }
  }
  // Render one page to an offscreen canvas at print-ish resolution (for PNG export / clipboard).
  async function renderPageToCanvas(pageNum, targetScale) {
    const page = await doc.getPage(pageNum);
    const vp1 = page.getViewport({ scale: 1 });
    let s = targetScale || 2;
    if (vp1.width * s * vp1.height * s > MAX_CANVAS_PX) s = Math.sqrt(MAX_CANVAS_PX / (vp1.width * vp1.height));
    const vp = page.getViewport({ scale: s });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return canvas;
  }
  async function extractAllText(onProgress) {
    const out = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      out.push(itemsToText(tc.items));
      if (onProgress && i % 10 === 0) onProgress(i, doc.numPages);
    }
    return out.join('\n\n');
  }

  el.saveMenu.addEventListener('click', async (e) => {
    const item = e.target.closest('.menu-item'); if (!item) return; closeAllMenus();
    const kind = item.dataset.save; const base = stripExt((currentTab() && currentTab().name) || 'document');
    if (!doc || !currentPath) { toast('Open a PDF first', 'i-info'); return; }
    try {
      if (kind === 'copy') {                       // save an untouched copy of the original file
        const blob = await (await fetch('/api/pdf?path=' + encodeURIComponent(currentPath))).blob();
        if (await saveFile(base + '.pdf', 'application/pdf', blob)) toast('Copy saved', 'i-check');
      } else if (kind === 'page') {
        const canvas = await renderPageToCanvas(currentPage, 2.5);
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
        if (blob && await saveFile(base + '-p' + currentPage + '.png', 'image/png', blob)) toast('Page saved', 'i-check');
      } else if (kind === 'text') {
        toast('Extracting text...', 'i-words');
        const text = await extractAllText();
        if (!text.trim()) { toast('This PDF has no selectable text', 'i-info'); return; }
        if (await saveFile(base + '.txt', 'text/plain', text)) toast('Text saved', 'i-check');
      }
    } catch (_) { toast('Save failed', 'i-info'); }
  });

  /* ================= page image / clipboard ================= */
  el.shotMenu.addEventListener('click', async (e) => {
    const item = e.target.closest('.menu-item'); if (!item) return; closeAllMenus();
    if (!doc) { toast('Open a PDF first', 'i-info'); return; }
    const kind = item.dataset.shot; const base = stripExt((currentTab() && currentTab().name) || 'document');
    toast('Rendering page...', 'i-camera');
    try {
      const canvas = await renderPageToCanvas(currentPage, kind === 'copy-hi' ? 3 : 2);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      if (!blob) { toast('Page too large to capture', 'i-info'); return; }
      if (kind === 'save-page') { if (await saveFile(base + '-p' + currentPage + '.png', 'image/png', blob)) toast('Page image saved', 'i-check'); }
      else { try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); toast('Page copied', 'i-check'); } catch (_) { if (await saveFile(base + '-p' + currentPage + '.png', 'image/png', blob)) toast('Clipboard blocked - saved instead', 'i-check'); } }
    } catch (err) { toast('Could not render the page', 'i-info'); }
  });

  /* ================= modal prompt ================= */
  function promptModal(title, def, okLabel) {
    return new Promise((resolve) => {
      const t = el.modal.querySelector('.modal-title'); const inp = el.modal.querySelector('.modal-input'); const ok = $('#modal-ok'); const cancel = $('#modal-cancel');
      t.textContent = title; inp.value = def || ''; ok.textContent = okLabel || 'Save'; el.modal.hidden = false; setTimeout(() => { inp.focus(); inp.select(); }, 30);
      function done(v) { el.modal.hidden = true; ok.removeEventListener('click', okH); cancel.removeEventListener('click', caH); inp.removeEventListener('keydown', keyH); el.modal.removeEventListener('click', bgH); resolve(v); }
      function okH() { done(inp.value); } function caH() { done(null); }
      function keyH(e) { if (e.key === 'Enter') done(inp.value); else if (e.key === 'Escape') done(null); }
      function bgH(e) { if (e.target === el.modal) done(null); }
      ok.addEventListener('click', okH); cancel.addEventListener('click', caH); inp.addEventListener('keydown', keyH); el.modal.addEventListener('click', bgH);
    });
  }

  /* ================= find (in-document + across files) =================
     The document's text is indexed once per tab (cached), then matches are mapped back onto
     the rendered text-layer spans, so highlights land exactly on the page. */
  let findHits = [], findIndex = -1, findAll = false, findCase = false, findQuery = '', findTimer = null;
  let findSearching = false;
  function escapeRegExp(s) { return (s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function clearFindHighlights() {
    for (let i = 0; i < pageState.length; i++) {
      const st = pageState[i];
      if (st && st.textDivs) st.textDivs.forEach((d) => d && d.classList && d.classList.remove('pdf-hit', 'pdf-hit-current'));
    }
    findHits = []; findIndex = -1;
  }

  // Build (once per document) a per-page array of text-item strings.
  async function ensureTextIndex(tab) {
    if (tab.textCache) return tab.textCache;
    const snapshot = doc, idx = [];
    for (let p = 1; p <= doc.numPages; p++) {
      if (snapshot !== doc) return null;
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      idx.push(tc.items.map((it) => (it && it.str) || ''));
      if (p % 25 === 0) { const c = $('#find-count'); if (c) c.textContent = 'Indexing ' + p + '/' + doc.numPages; }
    }
    tab.textCache = idx;
    return idx;
  }

  async function findInPage(q) {
    clearFindHighlights(); findQuery = q;
    if (!q || !doc) { updateFindCount(); return; }
    const tab = currentTab(); if (!tab) return;
    findSearching = true; updateFindCount();
    const idx = await ensureTextIndex(tab);
    findSearching = false;
    if (!idx) return;
    const needle = findCase ? q : q.toLowerCase();
    const hits = [];
    for (let p = 0; p < idx.length; p++) {
      const items = idx[p];
      for (let i = 0; i < items.length; i++) {
        const s = findCase ? items[i] : items[i].toLowerCase();
        if (s && s.indexOf(needle) !== -1) hits.push({ page: p + 1, item: i });
      }
    }
    findHits = hits; findIndex = hits.length ? 0 : -1;
    updateFindCount();
    if (hits.length) await setCurrentHit(true);
  }

  // Paint the hits belonging to page index i (called on first render and on every re-render).
  function applyHitsToPage(i) {
    if (!findHits.length) return;
    const st = pageState[i]; if (!st || !st.textDivs) return;
    const pageNo = i + 1;
    st.textDivs.forEach((d) => d && d.classList && d.classList.remove('pdf-hit', 'pdf-hit-current'));
    findHits.forEach((h, n) => {
      if (h.page !== pageNo) return;
      const d = st.textDivs[h.item];
      if (d && d.classList) { d.classList.add('pdf-hit'); if (n === findIndex) d.classList.add('pdf-hit-current'); }
    });
  }

  async function setCurrentHit(scroll) {
    if (findIndex < 0 || !findHits[findIndex]) return;
    const hit = findHits[findIndex];
    if (scroll) {
      gotoPage(hit.page, false);
      // wait (briefly) for that page's text layer, without hanging if rendering stalls
      for (let i = 0; i < 40; i++) {
        const s = pageState[hit.page - 1];
        if (s && s.textDivs) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    const st = pageState[hit.page - 1];
    for (let i = 0; i < pageState.length; i++) applyHitsToPage(i);
    const d = st && st.textDivs && st.textDivs[hit.item];
    if (scroll && d) {
      const cr = el.contentScroll.getBoundingClientRect(), hr = d.getBoundingClientRect();
      const target = Math.max(0, el.contentScroll.scrollTop + (hr.top - cr.top) - cr.height / 2 + hr.height / 2);
      const prev = el.contentScroll.style.scrollBehavior;
      el.contentScroll.style.scrollBehavior = 'auto';
      el.contentScroll.scrollTop = target;
      el.contentScroll.style.scrollBehavior = prev;
      scheduleSweep();
    }
  }
  function findNav(dir) { if (!findHits.length) return; findIndex = (findIndex + dir + findHits.length) % findHits.length; setCurrentHit(true); updateFindCount(); }
  function updateFindCount() {
    const c = $('#find-count'); if (!c) return;
    if (findSearching) { c.textContent = 'Searching...'; return; }
    c.textContent = !findQuery ? '' : (findHits.length ? (findIndex + 1) + ' / ' + findHits.length + (findHits.length ? ' (p' + findHits[Math.max(0, findIndex)].page + ')' : '') : 'No results');
  }
  async function findAllFiles(q) {
    const box = $('#find-results');
    if (!q || q.length < 2) { box.hidden = true; box.innerHTML = ''; return; }
    try {
      const data = await (await fetch('/api/search?q=' + encodeURIComponent(q))).json();
      box.hidden = false;
      if (!data.results.length) { box.innerHTML = '<div class="fr-empty">No PDF filenames match</div>'; return; }
      box.innerHTML = '';
      data.results.forEach((res) => {
        const d = document.createElement('div'); d.className = 'fr-file'; d.title = res.path;
        d.innerHTML = '<div class="fr-name"><span class="fr-nm"></span>' + (res.count ? '<span class="fr-count">' + res.count + '</span>' : '') + '</div>' + (res.snippet ? '<div class="fr-snip"></div>' : '');
        d.querySelector('.fr-nm').textContent = stripExt(res.name); if (res.snippet) d.querySelector('.fr-snip').textContent = res.snippet;
        d.addEventListener('click', async () => { await openFile(res.path); findAll = false; $('#find-all').classList.remove('on'); box.hidden = true; $('#find-input').placeholder = 'Find in page'; setTimeout(() => findInPage(q), 160); });
        box.appendChild(d);
      });
    } catch (_) {}
  }
  function runFind() { const q = $('#find-input').value; if (findAll) { clearFindHighlights(); findAllFiles(q); } else { $('#find-results').hidden = true; findInPage(q); } }
  function openFind(allMode) {
    el.findbar.hidden = false; findAll = !!allMode; $('#find-all').classList.toggle('on', findAll);
    $('#find-input').placeholder = findAll ? 'Search all connected files' : 'Find in page';
    const sel = window.getSelection ? String(window.getSelection()).trim() : ''; const inp = $('#find-input');
    if (sel && sel.length && sel.length < 100 && !/\n/.test(sel)) inp.value = sel;
    inp.focus(); inp.select(); runFind();
  }
  function closeFind() { el.findbar.hidden = true; clearFindHighlights(); $('#find-results').hidden = true; findQuery = ''; }
  $('#find-input').addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(runFind, 160); });
  $('#find-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!findAll) findNav(e.shiftKey ? -1 : 1); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); } });
  $('#find-next').addEventListener('click', () => findNav(1));
  $('#find-prev').addEventListener('click', () => findNav(-1));
  $('#find-case').addEventListener('click', () => { findCase = !findCase; $('#find-case').classList.toggle('on', findCase); runFind(); $('#find-input').focus(); });
  $('#find-all').addEventListener('click', () => { findAll = !findAll; $('#find-all').classList.toggle('on', findAll); $('#find-input').placeholder = findAll ? 'Search all connected files' : 'Find in page'; runFind(); $('#find-input').focus(); });
  $('#find-close').addEventListener('click', closeFind);

  /* ================= keyboard ================= */
  window.addEventListener('keydown', (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key === 'b') { e.preventDefault(); el.sidebar.classList.toggle('hidden'); }
    else if (ctrl && e.key === 't') { e.preventDefault(); newBlankTab(); }
    else if (ctrl && e.key === 'w') { e.preventDefault(); if (activeTabId) closeTab(activeTabId); }
    else if (ctrl && e.shiftKey && (e.key === 'o' || e.key === 'O')) { e.preventDefault(); $('#btn-toc').click(); }
    else if (ctrl && (e.key === '=' || e.key === '+')) { e.preventDefault(); $('#btn-zoom-in').click(); }
    else if (ctrl && e.key === '-') { e.preventDefault(); $('#btn-zoom-out').click(); }
    else if (ctrl && e.key === '0') { e.preventDefault(); prefs.zoom = 1; applyZoom(); saveState(); }
    else if (ctrl && e.key === 's') { e.preventDefault(); toggleMenu(el.saveMenu); }
    else if (ctrl && e.key === 'd') { e.preventDefault(); toggleStar(currentPath); }
    else if (ctrl && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); openFind(e.shiftKey); }
    else if (ctrl && (e.key === 'g' || e.key === 'G')) { e.preventDefault(); if (!el.findbar.hidden) findNav(e.shiftKey ? -1 : 1); }
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); navBack(); }
    else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); navFwd(); }
    else if (ctrl && e.key === 'Tab') { e.preventDefault(); const i = tabs.findIndex((t) => t.id === activeTabId); if (tabs.length) activateTab(tabs[(i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length].id); }
    else if (e.key === 'Escape') { closeAllMenus(); if (!el.findbar.hidden) closeFind(); else closeSidebarOverlay(); }
  });

  /* ================= drag & drop files ================= */
  ['dragenter', 'dragover'].forEach((ev) => window.addEventListener(ev, (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); el.body.classList.add('dragging'); } }));
  ['dragleave', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => { if (ev === 'dragleave' && e.relatedTarget) return; el.body.classList.remove('dragging'); }));
  window.addEventListener('drop', (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return; e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (!/\.pdf$/i.test(f.name)) { toast('Only PDF files can be opened', 'i-info'); return; }
    // A dropped file has no filesystem path we can trust, so load its bytes straight into pdf.js.
    (async () => {
      try {
        progressStart();
        const buf = await f.arrayBuffer();
        const d = await pdfjsLib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
        const cur = currentTab();
        let t;
        if (cur && !cur.path && !cur.doc && !cur.ephemeral) { t = cur; }   // reuse an empty "New tab"
        else { cacheOutgoing(cur); t = createTab({}); }
        t.name = f.name; t.doc = d; t.numPages = d.numPages; t.ephemeral = true;
        t.mtime = f.lastModified || 0; t.size = f.size || 0; t.page = 1; t.scrollTop = 0; t.textCache = null;
        // no path on purpose: a dropped file is session-only and must not be persisted or starred
        activeTabId = t.id;
        await renderTab(t); renderTabs();
      } catch (_) { toast('Could not open that PDF', 'i-info'); }
      finally { progressDone(); }
    })();
  });

  /* ================= open folder ================= */
  function popEl(node) { if (!node) return; node.classList.remove('pop'); void node.offsetWidth; node.classList.add('pop'); }
  function retrigger(node, cls) { if (!node) return; node.classList.remove(cls); void node.offsetWidth; node.classList.add(cls); }
  // primary: native folder picker via the host (no browser permission prompt); the host adds it as a root
  async function openFolder() {
    if (window.chrome && window.chrome.webview) { hostPost({ cmd: 'pickFolder' }); return; }        // Windows native host
    if (window.__electron && window.__electron.pickFolder) {                                          // macOS Electron host
      try { const added = await window.__electron.pickFolder(); if (added) { showPanel('files'); await loadTree(); toast('Folder added', 'i-check'); saveState(); } } catch (_) {}
      return;
    }
    if (!window.showDirectoryPicker) { toast('Folder picking needs the app window', 'i-info'); return; }
    try {
      const dir = await window.showDirectoryPicker(); const files = []; await walkDir(dir, '', files); files.sort((a, b) => a.name.localeCompare(b.name));
      showPanel('files'); el.tree.innerHTML = ''; const lbl = document.createElement('div'); lbl.className = 'root-label'; lbl.textContent = dir.name + ' (picked)'; el.tree.appendChild(lbl);
      files.forEach((it) => { const wrap = document.createElement('div'); wrap.className = 'tree-item'; const row = document.createElement('div'); row.className = 'row'; row.innerHTML = '<span class="twist"></span><span class="ico">' + svg('i-file') + '</span><span class="label"></span>'; row.querySelector('.label').textContent = stripExt(it.name); row.title = it.rel; row.addEventListener('click', async () => { const file = await it.handle.getFile(); const text = await file.text(); const t = createTab({ name: it.name, source: text, ephemeral: true, mtime: file.lastModified || 0 }); activeTabId = t.id; renderTab(t); renderTabs(); }); wrap.appendChild(row); el.tree.appendChild(wrap); });
    } catch (_) {}
  }
  // Open a single .md file (without adding its whole folder to the sidebar).
  async function openSingleFile() {
    if (window.chrome && window.chrome.webview) { hostPost({ cmd: 'pickFile' }); return; }            // Windows: host shows a file dialog, then calls __externalOpen
    if (window.__electron && window.__electron.pickFile) {                                             // macOS Electron host
      try { const p = await window.__electron.pickFile(); if (p) await openFile(p); } catch (_) {}
      return;
    }
    if (window.showOpenFilePicker) {                                                                   // browser fallback
      try {
        const [h] = await window.showOpenFilePicker({ types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown', '.mdown', '.mkd', '.txt'] } }] });
        const file = await h.getFile(); const text = await file.text();
        const t = createTab({ name: file.name, source: text, ephemeral: true, mtime: file.lastModified || 0 }); activeTabId = t.id; renderTab(t); renderTabs();
      } catch (_) {}
      return;
    }
    toast('Opening a file needs the app window', 'i-info');
  }
  $('#btn-openfolder').addEventListener('click', openFolder);
  $('#btn-welcome-open').addEventListener('click', openFolder);
  $('#btn-openfile').addEventListener('click', openSingleFile);
  $('#btn-welcome-openfile').addEventListener('click', openSingleFile);
  $('#btn-welcome-search').addEventListener('click', () => { el.sidebar.classList.remove('hidden'); showPanel('files'); setTimeout(() => { el.search.focus(); el.search.select(); }, 40); });
  // called by the native host after it adds a folder as a root
  window.__folderAdded = function () { showPanel('files'); loadTree().then(() => toast('Folder added', 'i-check')); };
  async function walkDir(dir, prefix, out, depth = 0) { if (depth > 8 || out.length > 2000) return; for await (const [name, handle] of dir.entries()) { if (name.startsWith('.')) continue; if (handle.kind === 'file') { if (/\.(md|markdown|txt)$/i.test(name)) out.push({ name, rel: prefix + name, handle }); } else await walkDir(handle, prefix + name + '/', out, depth + 1); } }

  /* ================= heartbeat + SSE ================= */
  let pingFails = 0;
  function showLost(show) { let b = document.getElementById('lost-banner'); if (show) { if (!b) { b = document.createElement('div'); b.id = 'lost-banner'; b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:var(--cal-caution);color:#fff;font-size:13px;text-align:center;padding:8px'; b.textContent = 'The viewer engine stopped. Close this window and reopen Shepherd Markdown.'; document.body.appendChild(b); } } else if (b) b.remove(); }
  function ping() { fetch('/api/ping').then(() => { pingFails = 0; showLost(false); }).catch(() => { if (++pingFails >= 3) showLost(true); }); }
  setInterval(ping, 20000); ping();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ping(); });
  window.addEventListener('pagehide', () => { beaconSave(); });
  window.addEventListener('beforeunload', () => { beaconSave(); });
  function hostPost(obj) { try { if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage(obj); } catch (_) {} }
  function focusHost() { hostPost({ cmd: 'focus' }); }
  function cssColorVar(name) { const p = document.createElement('span'); p.style.cssText = 'color:var(' + name + ');display:none'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); const m = (c || '').match(/\d+/g); return m ? [+m[0], +m[1], +m[2]] : [0, 0, 0]; }
  function sendTitleTheme() { hostPost({ cmd: 'theme', bg: cssColorVar('--bg-2'), fg: cssColorVar('--fg') }); }

  /* ---- custom window frame: buttons always work; drag/resize drive the native loop in the host ---- */
  (function initWinFrame() {
    const isHosted = () => !!(window.chrome && window.chrome.webview);
    const winCmd = (action, extra) => hostPost(Object.assign({ cmd: 'win', action: action }, extra || {}));
    const bind = (id, action) => { const b = $('#' + id); if (b) b.addEventListener('click', (e) => { e.preventDefault(); winCmd(action); }); };
    bind('win-min', 'min'); bind('win-max', 'max'); bind('win-close', 'close');

    const tb = $('#titlebar');
    let lastDown = 0;
    if (tb) tb.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('.winbtn')) return;
      const now = e.timeStamp || Date.now();
      if (now - lastDown < 420) { lastDown = 0; winCmd('max'); return; } // double-click title = maximize/restore
      lastDown = now;
      const sx = e.screenX, sy = e.screenY; let started = false;
      const move = (m) => { if (!started && (Math.abs(m.screenX - sx) > 4 || Math.abs(m.screenY - sy) > 4)) { started = true; done(); winCmd('drag'); } };
      const done = () => { document.removeEventListener('mousemove', move, true); document.removeEventListener('mouseup', done, true); };
      document.addEventListener('mousemove', move, true);
      document.addEventListener('mouseup', done, true);
    });

    $$('#winresize .rz').forEach((h) => h.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return; e.preventDefault(); winCmd('resize', { edge: h.dataset.edge });
    }));

    // host pushes the maximize state so we can swap the glyph and disable edge-resize
    window.__winState = function (state) {
      const max = state === 'max';
      document.body.classList.toggle('win-max', max);
      const b = $('#win-max'); if (!b) return;
      b.title = max ? 'Restore' : 'Maximize';
      const u = b.querySelector('use'); if (u) u.setAttribute('href', max ? '#i-win-restore' : '#i-win-max');
    };

    // if not running inside the native host (e.g. plain browser), hide the custom frame
    if (!isHosted()) { const t = $('#titlebar'); if (t) t.style.display = 'none'; const r = $('#winresize'); if (r) r.style.display = 'none'; }
  })();
  // The in-process host delivers "open this file" / "focus" from other launches by calling this directly.
  function connectSSE() { window.__externalOpen = function (p) { try { if (p) openFile(p); } catch (_) {} }; hostPost({ cmd: 'ready' }); } // no forced newTab: reuses an empty current tab, else opens a new one

  /* ================= boot ================= */
  function hideSplash() { el.splash.classList.add('gone'); setTimeout(() => el.splash.remove(), 500); }
  async function boot() {
    buildThemeMenu();
    let st = {};
    try { st = await (await fetch('/api/state')).json(); } catch (_) {}
    if (st.prefs) Object.assign(prefs, st.prefs);
    stars = new Set(st.stars || []); historyList = st.history || []; sessions = st.sessions || []; groups = st.groups || [];
    (prefs.expanded || []).forEach((p) => expanded.add(p));
    (prefs.collapsedRoots || []).forEach((p) => collapsedRoots.add(p));
    applyTheme(); applyZoom(); applyWidth(); applySideW();
    try { new ResizeObserver(updateTocFit).observe(el.contentScroll); } catch (_) {} window.addEventListener('resize', updateTocFit); updateTocFit(); setTimeout(updateTocFit, 400);
    $('#btn-toc').classList.toggle('on', prefs.tocOn);
    const started = performance.now();
    await loadTree();
    showPanel(prefs.view || 'files');

    // restore tabs
    (st.tabs || []).forEach((t) => { if (t.path) createTab({ path: t.path, name: basename(t.path), hash: t.hash || null, groupId: t.groupId || null }); });
    normalizeGroups();
    let cfg = {}; try { cfg = await (await fetch('/api/config')).json(); } catch (_) {}
    if (cfg.initialFile) { await openFile(cfg.initialFile, { newTab: true }); }
    else if (tabs.length) { const active = tabs.find((t) => t.path === st.activePath) || tabs[0]; await activateTab(active.id); }
    else { renderTab(null); }
    renderTabs();
    hydrating = false;
    if (cfg.initialFile) saveState(); // nothing was saved while it opened, and nothing else may change before the app is closed
    connectSSE();
    const wait = Math.max(0, 550 - (performance.now() - started));
    setTimeout(hideSplash, wait);
  }
  boot();
})();
