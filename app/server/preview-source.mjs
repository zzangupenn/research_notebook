import matter from './markdown.mjs';

// Keep offsets in the original Markdown (including front matter and the title
// omitted from the preview), using UTF-16 positions like CodeMirror and Y.Text.
export function markdownSource(raw) {
  try {
    const parsed = matter(raw);
    let body = parsed.content, from = raw.length - body.length;
    const trimmed = body.trimStart(), end = trimmed.indexOf('\n');
    const heading = (end < 0 ? trimmed : trimmed.slice(0, end)).replace(/\r$/, '');
    if (heading === `# ${parsed.data.title}`) {
      const rest = end < 0 ? '' : trimmed.slice(end + 1).trimStart();
      from += body.length - rest.length; body = rest;
    }
    return { body, from };
  } catch { return { body: raw, from: 0 }; }
}

const attributes = (token, from, to, kind = 'text') => {
  token.attrSet('data-source-from', String(from));
  token.attrSet('data-source-to', String(to));
  token.attrSet('data-source-kind', kind);
};

// Custom code/math renderers do not all render token attributes themselves.
export function installPreviewSourceMapping(markdown) {
  for (const name of Object.keys(markdown.renderer.rules).filter(name => name.startsWith('math_') || ['fence', 'code_block', 'code_inline'].includes(name))) {
    const render = markdown.renderer.rules[name];
    markdown.renderer.rules[name] = (tokens, index, ...args) => {
      const html = render(tokens, index, ...args), token = tokens[index];
      const from = token.attrGet?.('data-source-from'), to = token.attrGet?.('data-source-to');
      if (from == null || to == null) return html;
      const attrs = ` data-source-from="${from}" data-source-to="${to}" data-source-kind="${token.attrGet('data-source-kind')}"`;
      return html.replace(/^<([a-z][\w-]*)(?=[\s>])/i, '<$1' + attrs);
    };
  }
}

export function previewTokens(markdown, raw) {
  const { body, from: bodyFrom } = markdownSource(raw), starts = [0];
  for (let i = 0; i < body.length; i++) if (body[i] === '\n') starts.push(i + 1);
  const tokens = markdown.parse(body, {}), stack = [], cursors = new Map();
  for (const token of tokens) {
    if (token.nesting < 0) { stack.pop(); continue; }
    const inherited = stack.at(-1);
    const range = token.map ? { from: bodyFrom + (starts[token.map[0]] ?? body.length), to: bodyFrom + (starts[token.map[1]] ?? body.length) } : inherited?.range;
    if (range && token.type !== 'inline') attributes(token, range.from, range.to, token.type.startsWith('math_') ? 'literal' : 'text');
    if (token.type === 'inline' && range) {
      let inlineFrom = range.from, inlineTo = range.to;
      // Table cells lack their own line map. Narrow them within the mapped row
      // so identical text in adjacent cells still points to the right source.
      if (!token.map && token.content) {
        const at = raw.indexOf(token.content, cursors.get(range.from) ?? range.from);
        if (at >= range.from && at + token.content.length <= range.to) {
          inlineFrom = at; inlineTo = at + token.content.length;
          cursors.set(range.from, inlineTo);
          if (inherited) attributes(inherited.token, inlineFrom, inlineTo);
        }
      }
      let cursor = inlineFrom;
      for (const child of token.children || []) {
        if (!child.type.startsWith('math_') && child.type !== 'code_inline') continue;
        const marker = child.markup || '', literal = marker + child.content + marker;
        const at = raw.indexOf(literal, cursor);
        if (at >= inlineFrom && at + literal.length <= inlineTo) {
          attributes(child, at + marker.length, at + marker.length + child.content.length, 'literal');
          cursor = at + literal.length;
        }
      }
    }
    if (token.nesting > 0) stack.push({ token, range });
  }
  return tokens;
}
