import { mountImageViewer } from './image-viewer.mjs';
import { mountVideoControls } from './video-controls.mjs';

const pendingSources = new WeakMap();

export function updateReportImage(image, src) {
  if (pendingSources.get(image)?.src === src) return;
  pendingSources.delete(image);
  if (image.getAttribute('src') === src) return;
  if (!image.naturalWidth) {
    image.src = src;
    return;
  }
  const replacement = image.ownerDocument.createElement('img');
  const pending = { src };
  pendingSources.set(image, pending);
  replacement.src = src;
  replacement.decode().then(() => {
    if (image.isConnected && pendingSources.get(image) === pending) image.src = src;
  }).catch(() => {
    // Keep the last readable image if its replacement is unavailable.
  }).finally(() => {
    if (pendingSources.get(image) === pending) pendingSources.delete(image);
  });
}

function reportBlock(node, reportPath) {
  if (node.nodeType !== Node.ELEMENT_NODE) return { node, key: `${node.nodeType}:${node.textContent}`, images: [] };
  const elements = Array.from(node.querySelectorAll('img[src]'));
  const images = elements.map(image => image.getAttribute('src'));
  for (const image of elements) {
    let url;
    try { url = new URL(image.getAttribute('src'), location.href); }
    catch { continue; }
    if (url.origin !== location.origin || url.pathname !== reportPath || !url.searchParams.has('asset')) continue;
    url.searchParams.delete('v');
    image.setAttribute('src', url.pathname + url.search);
  }
  const key = node.outerHTML;
  elements.forEach((image, index) => image.setAttribute('src', images[index]));
  return { node, key, images };
}

// The article is owned here so React does not recreate the Markdown DOM on each poll.
export function mountReportPreview(root, reportPath, viewerOptions) {
  let blocks = [];
  return {
    update(html) {
      const template = root.ownerDocument.createElement('template');
      template.innerHTML = html;
      const available = new Map();
      for (const block of blocks) {
        if (!available.has(block.key)) available.set(block.key, []);
        available.get(block.key).push(block);
      }
      const next = Array.from(template.content.childNodes, node => {
        const candidate = reportBlock(node, reportPath);
        const existing = available.get(candidate.key)?.shift();
        if (!existing) return candidate;
        existing.elements.forEach((image, index) => updateReportImage(image, candidate.images[index]));
        return existing;
      });
      for (const remaining of available.values()) {
        for (const block of remaining) {
          block.dispose();
          block.node.remove();
        }
      }
      let cursor = root.firstChild;
      for (const block of next) {
        if (cursor !== block.node) root.insertBefore(block.node, cursor);
        cursor = block.node.nextSibling;
        if (block.dispose) continue;
        block.elements = Array.from(block.node.querySelectorAll?.('img[src]') || []);
        const element = block.node.nodeType === Node.ELEMENT_NODE ? block.node : null;
        const removeImages = mountImageViewer(element, viewerOptions);
        const removeVideos = mountVideoControls(element);
        block.dispose = () => { removeImages(); removeVideos(); };
      }
      blocks = next;
    },
    dispose() {
      for (const block of blocks) block.dispose();
      root.replaceChildren();
    },
  };
}
