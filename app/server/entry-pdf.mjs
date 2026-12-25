import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fail } from './storage.mjs';

const require = createRequire(import.meta.url);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
let mathCSS;
function katexCSS() {
  if (mathCSS) return mathCSS;
  const file = require.resolve('katex/dist/katex.min.css');
  // Embed fonts so rendering needs neither a notebook login nor network access.
  mathCSS = fs.readFileSync(file, 'utf8').replace(/url\(([^)]+)\)/g, (_match, name) => {
    const relative = name.replace(/['"]/g, '');
    if (!/^fonts\/[\w.-]+\.(woff2?|ttf)$/.test(relative)) return 'url()';
    const ext = path.extname(relative).slice(1), bytes = fs.readFileSync(path.join(path.dirname(file), relative));
    return `url(data:font/${ext};base64,${bytes.toString('base64')})`;
  });
  return mathCSS;
}

export function pdfBrowserPath() {
  return [process.env.NOTEBOOK_PDF_BROWSER, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/opt/google/chrome/chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(file => file && fs.existsSync(file));
}

export function entryPdfHTML({ note, projectTitle, attachment, baseURL = 'https://notebook.invalid' }) {
  let imageBytes = 0;
  const html = note.html.replace(/<details class="entry-appendix"><summary>Appendix<\/summary><div class="entry-appendix-content"><p class="appendix-empty">No appendix yet\.<\/p><\/div><\/details>/g,'').replace(/<details class="entry-appendix">/g,'<details class="entry-appendix" open>').replace(/<video\b[^>]*>[\s\S]*?<\/video>/g, '<span class="image-note">Video attachment — use the link below to view or download it.</span>').replace(/<img\b[^>]*>/g, tag => {
    const src = tag.match(/\bsrc="([^"]*)"/)?.[1] || '';
    try {
      const url = new URL(src, 'https://notebook.invalid');
      if (url.origin !== 'https://notebook.invalid' || url.pathname !== `/api/notes/${encodeURIComponent(note.id)}/file`) throw new Error();
      const file = attachment(url.searchParams.get('path'));
      const size = fs.statSync(file).size;
      if (size > 8 * 1024 * 1024 || imageBytes + size > 24 * 1024 * 1024) throw new Error();
      const bytes = fs.readFileSync(file);
      const mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png' : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg' : /^GIF8[79]a/.test(bytes.subarray(0, 6).toString()) ? 'image/gif' : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
      if (!mime) throw new Error();
      imageBytes += size;
      return tag.replace(/\bsrc="[^"]*"/, `src="data:${mime};base64,${bytes.toString('base64')}"`);
    } catch {
      // External resources stay links; the PDF renderer never fetches arbitrary URLs.
      const link = /^https?:\/\//i.test(src) ? ` <a href="${escape(src.replace(/&amp;/g, '&'))}">Open linked image</a>` : '';
      return `<p class="image-note">Image unavailable in this export.${link}</p>`;
    }
  }).replace(/href="(\/[^\"]*)"/g, (_match, relative) => `href="${escape(new URL(baseURL).origin)}${relative}"`);
  const category = ({ idea: 'Brainstorms', experiment: 'Experiments', paper: 'Papers', note: 'Thoughts', journal: 'Thoughts', overview: 'Project overview' })[note.type] || note.type;
  const meta = [projectTitle || note.project, category, note.entryCode, note.date, note.status === 'published' ? 'Published' : 'Draft'].filter(Boolean).map(escape).join(' · ');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; base-uri 'none'; form-action 'none'"><title>${escape(note.title)}</title><style>${katexCSS()}
@page{size:A4;margin:18mm 17mm 20mm}*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}html{color:#202631;background:white;font:11pt/1.55 Georgia,'Times New Roman',serif}body{margin:0;overflow-wrap:anywhere}header{border-bottom:1px solid #d8dee6;padding-bottom:12pt;margin-bottom:19pt}.meta{font:9pt/1.5 Arial,sans-serif;color:#627082}h1{font:700 25pt/1.2 Arial,sans-serif;margin:7pt 0 10pt;overflow-wrap:anywhere}h2,h3,h4,h5,h6{font-family:Arial,sans-serif;line-height:1.3;break-after:avoid}h2{font-size:17pt;margin:23pt 0 9pt;border-bottom:1px solid #dfe3e8;padding-bottom:5pt}h3{font-size:13pt;margin:17pt 0 7pt}p{margin:0 0 10pt;orphans:3;widows:3}ul,ol{padding-left:20pt}li{margin:4pt 0}a{color:#245a94;text-decoration:none}strong{font-weight:700}pre,code{font-family:'Liberation Mono',Consolas,monospace;font-size:9pt}code{background:#f0f2f5;padding:1pt 3pt;border-radius:2pt}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f5f7;border:1px solid #dce1e7;padding:10pt;line-height:1.4}pre code{padding:0;background:none}blockquote{border-left:3pt solid #7f9db8;margin:12pt 0;padding:6pt 12pt;color:#4c5c6e;background:#f3f6f9}blockquote p:last-child{margin:0}table{width:100%;border-collapse:collapse;margin:12pt 0;font:9pt/1.4 Arial,sans-serif;table-layout:fixed}thead{display:table-header-group}tr{break-inside:avoid}th,td{border:1px solid #cbd3dd;padding:6pt;overflow-wrap:anywhere}th{background:#edf1f5;text-align:left}img{max-width:100%;max-height:210mm;object-fit:contain;display:block;margin:12pt auto;break-inside:avoid}hr{border:0;border-top:1px solid #d8dee6;margin:18pt 0}.katex{font-size:1.08em}section:has(>eqn),section:has(>.katex-display){text-align:center;break-inside:avoid;margin:12pt 0}.katex-display{margin:12pt 0;white-space:normal}eq{display:inline}eqn{display:block;width:100%}.katex-display{width:100%}.notebook-video-caption{display:block;margin-top:4pt}.notebook-video-caption>a{margin-left:8pt}.image-note{font:9pt/1.4 Arial,sans-serif;color:#66717e;font-style:italic}
.entry-appendix{margin-top:20pt;border-top:1px solid #bbb;padding-top:10pt}.entry-appendix>summary{font:700 13pt/1.5 Arial,sans-serif;list-style:none}.entry-appendix>summary::marker{content:""}.appendix-empty{display:none}</style></head><body><header><div class="meta">${meta}</div><h1>${escape(note.title)}</h1></header><main>${html}</main></body></html>`;
}

export function createPdfExporter({ executablePath = pdfBrowserPath(), noSandbox = process.env.NOTEBOOK_PDF_NO_SANDBOX === '1', launch } = {}) {
  let active = 0;
  return async html => {
    if (!executablePath && !launch) fail(503, 'PDF export is unavailable on this host.');
    if (active >= 2) fail(503, 'Two PDF exports are already running. Try again shortly.');
    active++;
    let browser, workspace;
    try {
      const start = launch || (await import('puppeteer-core')).default.launch;
      workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-pdf-'));
      browser = await start({ executablePath, headless: true, pipe: true, userDataDir: path.join(workspace, 'profile'), env: { ...process.env, HOME: workspace, XDG_CONFIG_HOME: path.join(workspace, 'config'), XDG_CACHE_HOME: path.join(workspace, 'cache') }, timeout: 15000, protocolTimeout: 20000, args: ['--disable-dev-shm-usage', '--disable-background-networking', ...(noSandbox ? ['--no-sandbox'] : [])] });
      const page = await browser.newPage();
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on('request', request => { (request.url().startsWith('data:') ? request.continue() : request.abort()).catch(() => {}); });
      await page.setContent(html, { waitUntil: 'load', timeout: 15000 });
      return Buffer.from(await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true, waitForFonts: true, timeout: 20000, displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate: '<div style="font:8px Arial;color:#788392;width:100%;text-align:center"><span class="pageNumber"></span> / <span class="totalPages"></span></div>' }));
    } catch (error) {
      if (error.status) throw error;
      fail(503, 'The PDF could not be generated. Please try again.');
    } finally {
      try { await browser?.close().catch(() => browser.process()?.kill('SIGKILL')); }
      finally { if (workspace) { try { fs.rmSync(workspace, { recursive: true, force: true }); } catch {} } active--; }
    }
  };
}
