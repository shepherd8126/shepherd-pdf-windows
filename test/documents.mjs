/* What a PDF may do inside the app:  node test/documents.mjs   (see page.mjs for what it needs)
 *
 * PDF.js 3.11.174, the one in lib/, can turn a font's outlines into code to draw them faster, and in every version before 4.2.67
 * a file could put words of its own into that code (CVE-2024-4367). The answer its authors give for older versions is the setting
 * `isEvalSupported: false`. Both halves are read here: each call has the setting, and the page could not make code out of text
 * if one forgot it. There is no file here that tries, and none is needed. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, docs, done, headers, open, ROOT, sleep, walls } from './page.mjs';

const put = (name, text) => { const f = join(docs, name); writeFileSync(f, text); return f; };
const code = put('code.js', "window.__ran = (window.__ran || '') + 'file ';");
/** A plain page of two lines, one a link's worth of words. */
const text = 'BT /F1 24 Tf 72 700 Td (Read by its own app) Tj 0 -40 Td (and a second line) Tj ET';
const parts = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
let pdf = '%PDF-1.4\n';
const at = parts.map((p, i) => { const here = pdf.length; pdf += `${i + 1} 0 obj\n${p}\nendobj\n`; return here; });
const table = pdf.length;
pdf += 'xref\n0 6\n0000000000 65535 f \n' + at.map((p) => String(p).padStart(10, '0') + ' 00000 n \n').join('') + `trailer << /Size 6 /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
const plain = put('plain.pdf', pdf);

console.log('the PDF reader');
const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
const version = /pdfjsVersion\s*=\s*["']?([\d.]+)|"(\d+\.\d+\.\d+)"/.exec(readFileSync(join(ROOT, 'lib', 'pdf.min.js'), 'utf8'))?.slice(1).find(Boolean) ?? 'not known';
const calls = app.split('getDocument(').slice(1).map((c) => c.slice(0, c.indexOf('.promise') > 0 ? Math.min(900, c.length) : 900).split(/\}\)|\}\s*\)/)[0]);
check(calls.length > 0 && calls.every((c) => /isEvalSupported:\s*false/.test(c)), `each of the ${calls.length} places that open a PDF tells PDF.js to make no code`, `version ${version}; ${calls.filter((c) => /isEvalSupported:\s*false/.test(c)).length} of ${calls.length}`);

const page = await open('/');
await page.until(() => typeof window.__externalOpen === 'function');
await sleep(800);
await page.run((p) => window.__externalOpen(p), plain);
const words = await page.until(() => { const t = [...document.querySelectorAll('.textLayer, .tl, [class*="text"]')].map((e) => e.textContent).join(' '); return /Read by its own app/.test(t) && /second line/.test(t); });
check(!!words, 'an ordinary PDF opens, and its words can be selected');
const ink = await page.until(() => {
  let best = 0;
  for (const c of document.querySelectorAll('canvas')) {
    if (c.width < 200) continue;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 300 && d[i + 3] > 200) n++;
    best = Math.max(best, n);
  }
  return best > 200 ? best : 0;
});
check(ink > 200, 'and its page is drawn', `${ink} dark points`);
const worker = await headers('/lib/pdf.worker.min.js');
check(!/unsafe-eval/.test(worker.get('content-security-policy') ?? 'unsafe-eval'), 'the part of it that runs beside the page is held to the same');
await walls(page, code);
check(page.errors.length === 0, 'the page met no error', page.errors.join(' | '));
await done();
