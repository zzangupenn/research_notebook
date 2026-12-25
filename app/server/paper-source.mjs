import { spawn } from 'node:child_process';

// Only the first page is read locally. PDF bytes and note bodies never go to a lookup service.
export function firstPageText(pdf) {
  return new Promise(resolve => {
    const child = spawn('pdftotext', ['-f', '1', '-l', '1', '-enc', 'UTF-8', '-', '-'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '', done = false;
    const finish = text => { if (done) return; done = true; clearTimeout(timer); resolve(text); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(''); }, 5000);
    child.on('error', () => finish(''));
    child.stdout.on('data', chunk => { output += chunk.toString('utf8'); if (output.length > 100000) { child.kill('SIGKILL'); finish(output.slice(0, 100000)); } });
    child.on('close', code => finish(code === 0 ? output : ''));
    child.stdin.on('error', () => {}); child.stdin.end(pdf);
  });
}

const plain = text => String(text || '').replace(/<[^>]*>/g, '').replace(/&#(x[\da-f]+|\d+);/gi, (_, n) => { const code = n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n); return code <= 0x10ffff ? String.fromCodePoint(code) : ''; }).replace(/&(?:amp|lt|gt|quot|apos);/g, entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity]).replace(/\s+/g, ' ').trim();
const normalized = value => plain(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const arxivPattern = '(?:\\d{4}\\.\\d{4,5}|[a-z][a-z.-]*(?:\\.[a-z]{2})?\\/\\d{7})(?:v\\d+)?';
const validArxiv = value => new RegExp(`^${arxivPattern}$`, 'i').test(String(value || ''));
const cleanDoi = value => String(value || '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').replace(/[.,;]+$/, '').trim();
const validDoi = value => /^10\.\d{4,9}\/[^\s<>"?#]+$/i.test(value);
const doiUrl = doi => 'https://doi.org/' + doi.split('/').map(encodeURIComponent).join('/');
const httpsUrl = value => { try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''; } catch { return ''; } };

export function paperHints({ text = '', filename = '', metadata = {} }) {
  const first = text.split(/\n\s*(?:references|bibliography)\s*\n/i)[0].slice(0, 14000);
  const arxiv = (validArxiv(metadata.arxiv_id) && metadata.arxiv_id) || String(metadata.doi || '').match(new RegExp(`10\\.48550/arxiv\\.(${arxivPattern})$`, 'i'))?.[1] || first.match(new RegExp(`(?:arxiv\\s*:\\s*|arxiv\\.org/(?:abs|pdf)/)(${arxivPattern})`, 'i'))?.[1] || filename.match(new RegExp(`^(${arxivPattern.replace('\\/', '[/_]')})(?:\\.pdf)?$`, 'i'))?.[1]?.replace('_', '/');
  const doi = cleanDoi(metadata.doi || first.match(/(?:doi\s*:\s*|(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/[^\s<>]+)/i)?.[1]);
  const blocks = first.split(/\n\s*\n/).map(plain).filter(Boolean);
  const extracted = blocks.find(block => block.length >= 18 && block.length <= 260 && block.split(' ').length >= 4 && !/^(arxiv|preprint|published as|accepted|proceedings|copyright|https?:|abstract\b|\d)/i.test(block));
  const titles = [...new Set([extracted, metadata.title, filename.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ')].filter(title => title && title.length >= 12 && title.length <= 300 && title.split(/\s+/).length >= 3 && !/^(?:untitled|paper|pdf|reading)(?:\s+\d+)?$/i.test(title)))].slice(0, 3);
  return { arxiv: validArxiv(arxiv) ? arxiv : '', doi: validDoi(doi) ? doi : '', titles };
}

async function responseText(url, fetcher, signal) {
  const response = await fetcher(url, { signal, redirect: 'error', headers: { Accept: 'application/json, application/atom+xml', 'User-Agent': 'ResearchNotebook/1.0 (local paper reference lookup)' } });
  if (!response.ok) throw new Error(`Lookup service returned ${response.status}`);
  let body = ''; const decoder = new TextDecoder();
  for await (const chunk of response.body) { body += decoder.decode(chunk, { stream: true }); if (body.length > 1500000) throw new Error('Lookup response is too large.'); }
  return body + decoder.decode();
}
const xmlTag = (xml, name) => plain(xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))?.[1]);
function arxivRecords(xml) {
  return [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].flatMap(([, entry]) => {
    const id = xmlTag(entry, 'id').match(new RegExp(`arxiv\\.org/abs/(${arxivPattern})$`, 'i'))?.[1];
    if (!id) return [];
    return [{ title: xmlTag(entry, 'title'), source_url: `https://arxiv.org/abs/${id}`, pdf_url: `https://arxiv.org/pdf/${id}`, arxiv_id: id, provider: 'arXiv' }];
  });
}
function crossrefRecords(data) {
  const message = data.message;
  return (Array.isArray(message?.items) ? message.items : message ? [message] : []).flatMap(item => {
    const doi = cleanDoi(item.DOI); if (!validDoi(doi)) return [];
    const pdf = item.link?.find(link => link['content-type'] === 'application/pdf' && httpsUrl(link.URL));
    return [{ title: plain(item.title?.[0]), source_url: doiUrl(doi), ...(pdf ? { pdf_url: httpsUrl(pdf.URL) } : {}), doi, provider: 'Crossref' }];
  });
}

export async function lookupPaperSource(input, { fetcher = fetch, extractText = firstPageText, timeoutMs = 14000 } = {}) {
  const checked_at = new Date().toISOString();
  const result = (status, message, match) => ({ ...(match || {}), lookup: { status, message, checked_at, ...(match ? { provider: match.provider } : {}) } });
  const text = await extractText(input.pdf), hints = paperHints({ ...input, text });
  const signal = AbortSignal.timeout(timeoutMs);
  const arxiv = async query => arxivRecords(await responseText('https://export.arxiv.org/api/query?' + new URLSearchParams(query), fetcher, signal));
  const crossref = async query => crossrefRecords(JSON.parse(await responseText('https://api.crossref.org/works' + query, fetcher, signal)));
  try {
    // An identifier printed on the paper is stronger evidence than a fuzzy title search.
    if (hints.arxiv) {
      const baseId = hints.arxiv.replace(/v\d+$/, '');
      const matches = await arxiv({ id_list: baseId });
      const match = matches.find(item => item.arxiv_id.replace(/v\d+$/, '').toLowerCase() === baseId.toLowerCase());
      if (match) {
        const requestedVersion = Number(hints.arxiv.match(/v(\d+)$/)?.[1] || 0), latestVersion = Number(match.arxiv_id.match(/v(\d+)$/)?.[1] || 0);
        if (latestVersion && requestedVersion > latestVersion) return result('not_found', 'The paper’s arXiv version could not be verified. Check its identifier in Details.');
        const id = /v\d+$/.test(hints.arxiv) ? hints.arxiv : match.arxiv_id;
        return result('matched', 'Online source saved from the paper’s arXiv identifier.', { ...match, arxiv_id: id, source_url: `https://arxiv.org/abs/${id}`, pdf_url: `https://arxiv.org/pdf/${id}` });
      }
    }
    if (hints.doi) {
      const matches = await crossref('/' + encodeURIComponent(hints.doi));
      const match = matches.find(item => item.doi.toLowerCase() === hints.doi.toLowerCase());
      if (match) return result('matched', 'Online source saved from the paper’s DOI.', match);
    }
    if (!hints.titles.length) return result('not_found', 'No reliable online match. Add a title or DOI in Details, then try again.');
    const responses = await Promise.allSettled(hints.titles.flatMap(title => [arxiv({ search_query: `ti:"${title.replace(/["\\]/g, ' ')}"`, max_results: '3' }), crossref('?' + new URLSearchParams({ 'query.bibliographic': title, rows: '3' }))]));
    const candidates = responses.flatMap(response => response.status === 'fulfilled' ? response.value : []);
    const matches = candidates.filter(item => hints.titles.some(title => normalized(title) === normalized(item.title)));
    // Multiple publications with the same title need a human check, never an arbitrary first result.
    const unique = [...new Map(matches.map(item => [item.source_url.replace(/v\d+$/, '').toLowerCase(), item])).values()];
    if (unique.length === 1) return result('matched', 'Online source saved from an exact title match.', unique[0]);
    if (unique.length > 1) return result('needs_review', 'Several online records match this title. Add the correct source URL in Details.');
    if (responses.every(response => response.status === 'rejected')) return result('unavailable', 'Online lookup is unavailable. Your PDF is saved; try again later.');
    return result('not_found', 'No reliable online match. Add the source URL or DOI in Details.');
  } catch {
    return result('unavailable', 'Online lookup is unavailable. Your PDF is saved; try again later.');
  }
}
