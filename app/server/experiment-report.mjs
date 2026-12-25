import MarkdownIt from 'markdown-it';
import { fail } from './storage.mjs';
import { reportAsset, referencedAssets, reportMarkdownType } from './experiment-archive.mjs';

const parser = new MarkdownIt({ html: false, linkify: true });
const boundaryParser = new MarkdownIt({ html: true });
const analysisBoundary = '<!-- notebook:analysis -->';

function headings(markdown) {
  return parser.parse(markdown, {}).flatMap((token, index, tokens) =>
    token.type === 'heading_open' && token.level === 0
      ? [{ line: token.map[0], end: token.map[1], tag: token.tag, text: tokens[index + 1].content }]
      : []);
}

export function sectionBody(markdown) {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  for (const heading of headings(lines.join('\n')).reverse()) {
    if (heading.tag === 'h1') {
      lines.splice(heading.line, heading.end - heading.line, '## ' + heading.text.replace(/\n/g, ' '));
    }
  }
  return lines.join('\n').trim();
}

export function combinedMarkdown(title, { completion, live, analysis }) {
  return [`# ${title}`, completion || 'Complete/total: Pending', live, analysisBoundary, analysis]
    .filter(Boolean).join('\n\n') + '\n';
}

export function combinedSections(markdown, title) {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  if (lines[0] !== '# ' + title) fail(422, 'The journal report must start with its registered title.');
  // Parse only to locate the boundary. HTML from reports is still disabled in the renderer.
  const boundaries = boundaryParser.parse(markdown, {}).filter(token =>
    token.type === 'html_block' && token.level === 0 && token.content.trim() === analysisBoundary);
  if (boundaries.length) {
    const [boundary] = boundaries[0].map;
    const progress = lines.findIndex((line, index) => index > 0 && line.trim());
    if (boundaries.length !== 1 || progress >= boundary) fail(422, 'The journal report has an invalid analysis boundary.');
    const completion = lines[progress].trim();
    return {
      completion: completion === 'Complete/total: Pending' ? '' : completion,
      live: lines.slice(progress + 1, boundary).join('\n').trim(),
      analysis: lines.slice(boundary + 1).join('\n').trim(),
    };
  }
  // Older saved revisions used visible section headings.
  const sections = headings(markdown).filter(item => item.tag === 'h2');
  if (sections.length !== 2 || sections[0].text !== 'Live' || sections[1].text !== 'Analysis') {
    fail(422, 'The journal report has an invalid analysis boundary. Close any open code fence before saving.');
  }
  const completion = lines.slice(1, sections[0].line).join('\n').trim();
  return {
    completion: completion === 'Complete/total: Pending' ? '' : completion,
    live: lines.slice(sections[0].end, sections[1].line).join('\n').trim(),
    analysis: lines.slice(sections[1].end).join('\n').trim(),
  };
}

export function combinedPreview(markdown, title) {
  const { completion, live, analysis } = combinedSections(markdown, title);
  const body = [completion || 'Complete/total: Pending', live].filter(Boolean).join('\n\n');
  // A tagged Markdown rule supplies a scroll target without adding a heading or splitting the render.
  return analysis ? { body: `${body}\n\n---\n\n${analysis}`, analysisLine: body.split('\n').length + 1 } : { body };
}

const encode = relative => relative.split('/').map(encodeURIComponent).join('/');

// Namespace analysis media so both sections can refer to their own image or gallery
// even when the producer and the analyst chose the same original filename.
export function scopeReportMedia(markdown, prefix, retained = new Set()) {
  const sources = new Map(referencedAssets(markdown).filter(asset => !retained.has(asset.relative)).map(asset => [asset.relative, asset]));
  if (!sources.size) return markdown;
  const skip = new Set();
  for (const token of parser.parse(markdown, {})) {
    if (token.type === 'fence' || token.type === 'code_block') {
      for (let line = token.map[0]; line < token.map[1]; line++) skip.add(line);
    }
  }
  const updated = markdown.split('\n').map((line, number) => {
    if (skip.has(number)) return line;
    const edits = [];
    const scan = /(?<!\\)(?:`+|\]\([ \t]*|^ {0,3}\[[^\]]+\]:[ \t]*)/g;
    let match;
    while ((match = scan.exec(line))) {
      if (match[0].startsWith('`')) {
        const close = new RegExp('(?<!`)' + match[0] + '(?!`)', 'g');
        close.lastIndex = scan.lastIndex;
        if (close.exec(line)) scan.lastIndex = close.lastIndex;
        continue;
      }
      const start = scan.lastIndex;
      const parsed = parser.helpers.parseLinkDestination(line, start, line.length);
      if (!parsed.ok) continue;
      scan.lastIndex = parsed.pos;
      const source = reportAsset(parser.normalizeLink(parsed.str));
      if (source && sources.has(source.relative)) edits.push({ start, end: parsed.pos, value: encode(prefix + source.relative) });
    }
    for (const { start, end, value } of edits.reverse()) line = line.slice(0, start) + value + line.slice(end);
    return line;
  }).join('\n');
  const actual = new Set(referencedAssets(updated).map(asset => asset.relative));
  if ([...sources.keys()].some(relative => !actual.has(prefix + relative) || actual.has(relative))) {
    fail(422, 'Use inline links or single-line reference definitions for local analysis attachments.');
  }
  return updated;
}

export function reportMediaTree(markdown, read) {
  const assets = new Map();
  const pending = referencedAssets(markdown);
  for (const asset of pending) {
    if (assets.has(asset.relative)) continue;
    if (assets.size >= 3000) fail(413, 'The report links to too many attachments.');
    assets.set(asset.relative, asset);
    if (asset.type === reportMarkdownType) {
      try { pending.push(...referencedAssets(read(asset), asset.relative)); }
      catch (error) { if (error.status !== 404 && error.code !== 'ENOENT') throw error; }
    }
  }
  return assets.values();
}
