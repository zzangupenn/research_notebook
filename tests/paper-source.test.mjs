import test from 'node:test';
import assert from 'node:assert/strict';
import { firstPageText, lookupPaperSource, paperHints } from '../app/server/paper-source.mjs';

// A tiny, real PDF exercises the same local extractor used in the deployed container.
export function textPdf(lines) {
  const stream = 'BT /F1 16 Tf 50 780 Td ' + lines.map((line, i) => `${i ? '0 -24 Td ' : ''}(${line.replace(/[\\()]/g, '\\$&')}) Tj`).join('\n') + ' ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`];
  let pdf = '%PDF-1.4\n', offsets = [0];
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}
const atom = (id, title) => `<feed><entry><id>http://arxiv.org/abs/${id}</id><title>${title}</title></entry></feed>`;
const crossref = (...items) => JSON.stringify({ message: { items } });
const record = (title, DOI = '10.1234/example') => ({ title: [title], DOI });
const response = body => new Response(body, { status: 200 });

test('PDF extraction and hints identify an arXiv stamp, DOI, filename and multiline title', async () => {
  const text = await firstPageText(textPdf(['Attention Is All You Need', 'arXiv:1706.03762v7 [cs.CL]']));
  assert.match(text, /Attention Is All You Need/); assert.match(text, /1706\.03762v7/);
  assert.equal(paperHints({ text }).arxiv, '1706.03762v7');
  assert.equal(paperHints({ filename: '1706.03762v7.pdf' }).arxiv, '1706.03762v7');
  assert.equal(paperHints({ text: 'doi:10.1038/nature14539' }).doi, '10.1038/nature14539');
  assert.equal(paperHints({ metadata: { doi: '10.48550/arXiv.1706.03762' } }).arxiv, '1706.03762');
  assert.ok(paperHints({ text: 'A Paper About Learning\nFrom Multiple Views\n\nSome Author' }).titles.includes('A Paper About Learning From Multiple Views'));
});

test('an exact identifier is verified with the provider and returns separate source and PDF links', async () => {
  const urls = [];
  const result = await lookupPaperSource({ pdf: Buffer.from('local'), metadata: { title: 'Private note heading' } }, {
    extractText: async () => 'Attention Is All You Need\n\narXiv:1706.03762v7',
    fetcher: async (url, options) => { urls.push(url); assert.equal(options.redirect, 'error'); return response(atom('1706.03762v9', 'Attention Is All You Need')); },
  });
  assert.equal(result.lookup.status, 'matched'); assert.equal(result.source_url, 'https://arxiv.org/abs/1706.03762v7'); assert.equal(result.pdf_url, 'https://arxiv.org/pdf/1706.03762v7');
  assert.equal(urls.length, 1); assert.ok(urls[0].includes('id_list=1706.03762')); assert.ok(!urls[0].includes('v7')); assert.ok(!urls[0].includes('Private'));
});

test('title lookup rejects near matches and ambiguous titles; exact unique matches are saved', async () => {
  const title = 'Learning Dynamics From Visual Observations';
  const run = items => lookupPaperSource({ pdf: Buffer.from('local'), metadata: { title } }, { extractText: async () => '', fetcher: async url => response(url.startsWith('https://api.crossref.org/') ? crossref(...items) : '<feed/>') });
  assert.equal((await run([record('Learning Dynamics From Visual Observation')])).lookup.status, 'not_found');
  assert.equal((await run([record(title), record(title, '10.4321/another')])).lookup.status, 'needs_review');
  const found = await run([record(title)]); assert.equal(found.lookup.status, 'matched'); assert.equal(found.source_url, 'https://doi.org/10.1234/example'); assert.equal(found.pdf_url, undefined);
});

test('DOI resolution uses its exact record; unavailable services never produce a guessed URL', async () => {
  const input = { pdf: Buffer.from('local'), metadata: { doi: '10.1038/nature14539' } };
  const result = await lookupPaperSource(input, { extractText: async () => '', fetcher: async url => { assert.equal(url, 'https://api.crossref.org/works/10.1038%2Fnature14539'); return response(JSON.stringify({ message: record('Deep learning', '10.1038/nature14539') })); } });
  assert.equal(result.source_url, 'https://doi.org/10.1038/nature14539');
  const failed = await lookupPaperSource(input, { extractText: async () => '', fetcher: async () => { throw new Error('offline'); } });
  assert.equal(failed.lookup.status, 'unavailable'); assert.equal(failed.source_url, undefined);
});
