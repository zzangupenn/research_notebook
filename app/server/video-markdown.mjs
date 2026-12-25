import { videoAttachment } from '../attachments.mjs';

export function installVideoMarkdown(markdown) {
  markdown.renderer.rules.notebook_video = (tokens, index) => {
    const { src, label, filename } = tokens[index].meta;
    const url = markdown.utils.escapeHtml(src), name = markdown.utils.escapeHtml(label), download = markdown.utils.escapeHtml(filename);
    return `<span class="notebook-video"><video src="${url}" controls playsinline preload="metadata" aria-label="${name}">Your browser cannot play this video.</video><span class="notebook-video-caption"><span>${name}</span><a href="${url}" download="${download}" target="_blank" rel="noopener noreferrer">Download video</a></span></span>`;
  };
}

export function embedVideoLinks(tokens, fileURL) {
  for (let i = 0; i < tokens.length - 2; i++) {
    if (tokens[i].type !== 'paragraph_open' || tokens[i + 1].type !== 'inline' || tokens[i + 2].type !== 'paragraph_close') continue;
    const children = tokens[i + 1].children || [];
    if (children[0]?.type !== 'link_open' || children.at(-1)?.type !== 'link_close') continue;
    const labelTokens = children.slice(1, -1);
    if (labelTokens.some(token => ['link_open', 'link_close', 'image', 'softbreak', 'hardbreak'].includes(token.type))) continue;
    const video = videoAttachment(children[0].attrGet('href'));
    if (!video) continue;
    const token = new children[0].constructor('notebook_video', 'span', 0);
    token.meta = { src: fileURL(video.path), label: labelTokens.map(part => part.content).join('').trim() || 'Video attachment', filename: video.path.split('/').at(-1) };
    tokens[i + 1].children = [token];
  }
}
