// Build a short inline preview from parsed Markdown. Keep inline math whole
// and elide display equations, which can require display-only LaTeX commands.
export function entryExcerpt(markdown, body, limit = 210) {
  const selected = [];
  let remaining = limit;
  const text = content => {
    const value = content.replace(/\s+/g, ' ').slice(0, Math.max(0, remaining));
    if (value) selected.push({ type: 'text', content: value });
    remaining -= value.length;
  };
  const append = token => {
    if (remaining <= 0) return;
    if (token.type === 'math_inline_double') {
      text('…');
    } else if (token.type === 'math_inline' && token.content.length <= 2048) {
      selected.push(token);
      remaining -= Math.max(1, token.content.length);
    } else if (['text', 'code_inline', 'image'].includes(token.type) || token.type.startsWith('math_')) text(token.content);
    else if (['softbreak', 'hardbreak'].includes(token.type)) text(' ');
  };
  for (const block of markdown.parse(body, {})) {
    if (remaining <= 0) break;
    if (block.type === 'inline') {
      if (selected.length) text(' ');
      for (const child of block.children || []) append(child);
    } else if (block.type.startsWith('math_')) {
      if (selected.length) text(' ');
      text('…');
    } else if (['fence', 'code_block'].includes(block.type)) { if (selected.length) text(' '); text(block.content); }
  }
  return markdown.renderer.renderInline(selected, markdown.options, {}).trim();
}
