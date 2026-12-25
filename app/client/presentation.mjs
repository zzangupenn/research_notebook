// Keep the live editor mounted behind a modal presentation, but prevent focus,
// scrolling and audio from leaking into the hidden notebook interface.
export function mountPresentation(dialog, onExit, onActivity = () => {}) {
  const doc = dialog.ownerDocument, shell = doc.querySelector('.app-shell');
  const previousFocus = doc.activeElement, previousOverflow = doc.body.style.overflow;
  const previousInert = shell?.inert;
  let exiting = false;
  const exit = () => { if (!exiting) { exiting = true; onExit(); } };
  const cancel = event => { event.preventDefault(); exit(); };
  const keys = event => {
    event.stopPropagation(); // Leave hidden notebook shortcuts inactive.
    if (event.key === 'Tab') onActivity();
    if (event.key === 'Escape') { event.preventDefault(); exit(); }
  };
  const pauseMedia = root => {
    for (const media of root?.querySelectorAll('video,audio') || []) {
      try { media.pause(); } catch { /* An unsupported media element must not block exit. */ }
    }
  };
  pauseMedia(shell);
  doc.body.style.overflow = 'hidden';
  if (shell) shell.inert = true;
  dialog.addEventListener('cancel', cancel);
  dialog.addEventListener('close', exit);
  dialog.addEventListener('keydown', keys);
  try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); }
  dialog.focus({ preventScroll: true });
  return () => {
    exiting = true;
    dialog.removeEventListener('cancel', cancel);
    dialog.removeEventListener('close', exit);
    dialog.removeEventListener('keydown', keys);
    pauseMedia(dialog);
    if (dialog.open) {
      if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open');
    }
    doc.body.style.overflow = previousOverflow;
    if (shell) shell.inert = previousInert;
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  };
}
