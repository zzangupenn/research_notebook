// Playback preferences belong to the mounted player, never the Markdown file.
// Enhance only the local-attachment players produced by our sanitized renderer.
export function mountVideoControls(root) {
  const cleanups = [];
  for (const wrapper of root?.querySelectorAll('.notebook-video') || []) {
    const video = wrapper.querySelector('video'), caption = wrapper.querySelector('.notebook-video-caption');
    if (!video || !caption || caption.querySelector('.notebook-video-repeat')) continue;
    const doc = wrapper.ownerDocument, label = doc.createElement('label'), checkbox = doc.createElement('input');
    label.className = 'notebook-video-repeat'; checkbox.type = 'checkbox'; checkbox.checked = video.loop;
    checkbox.setAttribute('aria-label', `Repeat ${video.getAttribute('aria-label') || 'video'}`);
    label.append(checkbox, doc.createTextNode('Repeat'));
    const change = () => { video.loop = checkbox.checked; };
    checkbox.addEventListener('change', change);
    caption.insertBefore(label, caption.querySelector('a'));
    cleanups.push(() => { checkbox.removeEventListener('change', change); label.remove(); });
  }
  return () => { for (const cleanup of cleanups) cleanup(); };
}
