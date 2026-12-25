const zoomLevels = [25, 50, 75, 100, 125, 150, 175, 200, 250, 300, 400];
const controlsTimeout = 1800;
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

// Keep the same image point under the cursor or between the two fingers.
function enableGestures({ dialog, figure, full, toolbar, scale, minus, plus, fit, revealControls, dismiss }) {
  const pointers = new Map();
  let zoom = 100, x = 0, y = 0, dragged = false;
  function update(next, from, to = from) {
    const before = full.getBoundingClientRect();
    const left = before.left - x, top = before.top - y;
    next = clamp(next, zoomLevels[0], zoomLevels.at(-1));
    const ratio = next / zoom;
    if (ratio !== 1) {
      zoom = next;
      figure.style.width = zoom + '%';
      scale.textContent = Math.round(zoom) + '%';
      minus.disabled = zoom === zoomLevels[0];
      plus.disabled = zoom === zoomLevels.at(-1);
    }
    if (from) {
      x += to.x - from.x + (from.x - before.left) * (1 - ratio);
      y += to.y - from.y + (from.y - before.top) * (1 - ratio);
      // Leave enough of the image on screen to grab it again, even at fit width.
      const width = before.width * ratio, height = before.height * ratio;
      const edgeX = Math.min(width / 2, 64), edgeY = Math.min(height / 2, 64);
      x = clamp(x, edgeX - width - left, dialog.clientWidth - edgeX - left);
      y = clamp(y, edgeY - height - top, dialog.clientHeight - edgeY - top);
    } else {
      x = y = 0;
    }
    figure.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }
  const center = () => ({ x: dialog.clientWidth / 2, y: dialog.clientHeight / 2 });
  minus.addEventListener('click', () => update(zoomLevels.findLast(level => level < zoom) ?? zoom, center()));
  plus.addEventListener('click', () => update(zoomLevels.find(level => level > zoom) ?? zoom, center()));
  fit.addEventListener('click', () => update(100));
  dialog.addEventListener('wheel', event => {
    event.preventDefault();
    if (!event.deltaY) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? dialog.clientHeight : 1;
    const delta = event.deltaY * unit * (event.ctrlKey ? 0.01 : 0.002);
    update(zoom * Math.exp(-clamp(delta, -0.5, 0.5)), { x: event.clientX, y: event.clientY });
    revealControls();
  }, { passive: false });

  function gesture() {
    const [a, b] = pointers.values();
    if (!b) return a;
    return {
      x: (a.x + b.x) / 2, y: (a.y + b.y) / 2,
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  }
  dialog.addEventListener('pointerdown', event => {
    if (event.button !== 0 || toolbar.contains(event.target) || pointers.size >= 2) return;
    dragged = pointers.size > 0;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    dialog.setPointerCapture(event.pointerId);
  });
  dialog.addEventListener('pointermove', event => {
    if (!pointers.has(event.pointerId)) return;
    const from = gesture();
    const point = { x: event.clientX, y: event.clientY };
    if (!dragged && Math.hypot(point.x - from.x, point.y - from.y) < 5) return;
    dragged = true;
    dialog.classList.add('panning');
    pointers.set(event.pointerId, point);
    const to = gesture();
    update(from.distance ? zoom * to.distance / from.distance : zoom, from, to);
  });
  function release(event) {
    if (!pointers.delete(event.pointerId)) return;
    if (event.type !== 'pointerup') dragged = true;
    if (!pointers.size) dialog.classList.remove('panning');
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) dialog.addEventListener(type, release);
  // A tap right after a pinch may not synthesize a click. Consume touchend
  // before closing so a delayed click cannot reach the underlying entry.
  dialog.addEventListener('touchend', event => {
    if (toolbar.contains(event.target) || !event.cancelable) return;
    event.preventDefault();
    if (!dragged && !event.touches.length && (event.target === full || event.target === dialog)) dismiss();
  }, { passive: false });
  dialog.addEventListener('click', event => {
    if (!dragged && !pointers.size && (event.target === full || event.target === dialog)) dismiss();
  });
  dialog.addEventListener('keydown', event => {
    const offsets = { ArrowLeft: [48, 0], ArrowRight: [-48, 0], ArrowUp: [0, 48], ArrowDown: [0, -48] };
    const step = offsets[event.key];
    if (!Array.isArray(step)) return;
    event.preventDefault();
    update(zoom, { x: 0, y: 0 }, { x: step[0], y: step[1] });
  });
  const resize = new ResizeObserver(() => update(zoom, center()));
  resize.observe(dialog);
  return () => resize.disconnect();
}

// Enhance only the mounted Markdown preview; attachment URLs stay intact.
export function mountImageViewer(root, { onOpen, onClose } = {}) {
  const cleanups = [];
  let closeViewer;
  for (const image of root?.querySelectorAll('img[src]') || []) {
    if (!image.getAttribute('src')?.trim() || image.closest('button,summary')) continue;
    const doc = image.ownerDocument, link = image.closest('a');
    const trigger = doc.createElement('button');
    const alt = image.getAttribute('alt')?.trim();
    trigger.type = 'button';
    trigger.className = `entry-image-trigger${link ? ' linked' : ''}`;
    trigger.setAttribute('aria-label', alt ? `Enlarge ${alt}` : 'Enlarge image');
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.title = 'Enlarge image';
    if (link) {
      trigger.textContent = 'Enlarge';
      link.after(trigger);
    } else {
      image.before(trigger);
      trigger.append(image);
    }
    const open = event => {
      event.preventDefault();
      event.stopPropagation();
      closeViewer?.(false);
      const dialog = doc.createElement('dialog'), figure = doc.createElement('figure');
      const toolbar = doc.createElement('div'), scale = doc.createElement('output');
      const full = doc.createElement('img');
      dialog.className = 'entry-image-viewer';
      dialog.setAttribute('autofocus', '');
      dialog.setAttribute('aria-label', 'Enlarged image');
      toolbar.className = 'entry-image-toolbar';
      toolbar.setAttribute('role', 'group');
      toolbar.setAttribute('aria-label', 'Image viewer controls');
      const button = (shape, label) => {
        const element = doc.createElement('button');
        element.type = 'button';
        const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const path = doc.createElementNS(svg.namespaceURI, 'path');
        path.setAttribute('d', shape);
        svg.append(path);
        element.append(svg);
        element.setAttribute('aria-label', label);
        element.title = label;
        return element;
      };
      const minus = button('M5 12h14', 'Zoom out');
      const plus = button('M5 12h14M12 5v14', 'Zoom in');
      const fit = button('M4 7v10m16-10v10M8 12h8m-6-2-2 2 2 2m4-4 2 2-2 2', 'Fit to window width');
      const close = button('M6 6l12 12M6 18 18 6', 'Close enlarged image');
      close.title = 'Close (Esc)';
      scale.className = 'entry-image-scale';
      scale.setAttribute('aria-label', 'Zoom relative to fit width');
      scale.textContent = '100%';
      toolbar.append(minus, scale, plus, fit, close);
      full.src = image.currentSrc || image.src;
      full.alt = alt || '';
      full.draggable = false;
      figure.append(full);
      if (alt) {
        const caption = doc.createElement('figcaption');
        caption.textContent = alt;
        figure.append(caption);
      }
      dialog.append(toolbar, figure);
      let hideTimer;
      const revealControls = () => {
        toolbar.classList.add('is-visible');
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => toolbar.classList.remove('is-visible'), controlsTimeout);
      };
      doc.body.append(dialog);
      const dismiss = (restoreFocus = true) => {
        if (closeViewer !== dismiss) return;
        closeViewer = undefined;
        stopGestures();
        clearTimeout(hideTimer);
        if (dialog.open) dialog.close();
        dialog.remove();
        if (restoreFocus) {
          if (trigger.isConnected) trigger.focus({ preventScroll: true });
          onClose?.();
        }
      };
      closeViewer = dismiss;
      close.addEventListener('click', () => dismiss());
      const stopGestures = enableGestures({ dialog, figure, full, toolbar, scale, minus, plus, fit, revealControls, dismiss });
      toolbar.classList.toggle('touch-controls', event.pointerType === 'touch');
      dialog.addEventListener('pointermove', pointer => {
        if (pointer.pointerType !== 'touch') toolbar.classList.remove('touch-controls');
        revealControls();
      });
      dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
      dialog.addEventListener('close', () => dismiss());
      dialog.addEventListener('keydown', event => {
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); dismiss(); }
      });
      dialog.showModal();
      onOpen?.(full);
    };
    trigger.addEventListener('click', open);
    cleanups.push(() => {
      trigger.removeEventListener('click', open);
      if (image.parentElement === trigger) trigger.replaceWith(image);
      else trigger.remove();
    });
  }
  return () => {
    closeViewer?.(false);
    for (const cleanup of cleanups) cleanup();
  };
}
