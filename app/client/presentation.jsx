import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useId, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { mountPresentation } from './presentation.mjs';
import { mountVideoControls } from './video-controls.mjs';
import { mountImageViewer } from './image-viewer.mjs';

export function EntryPresentation({ title, html, onExit }) {
  const dialog = useRef(), article = useRef(), hideTimer = useRef(), heading = useId(), hint = useId();
  const [controls, setControls] = useState(true);
  const markup = useMemo(() => ({ __html: html }), [html]);
  const reveal = useCallback(() => {
    setControls(true); clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setControls(false), 2500);
  }, []);
  useLayoutEffect(() => mountPresentation(dialog.current, onExit, reveal), [onExit, reveal]);
  useEffect(() => { reveal(); return () => clearTimeout(hideTimer.current); }, [reveal]);
  useEffect(() => mountVideoControls(article.current), [html]);
  useEffect(() => mountImageViewer(article.current), [html]);
  return createPortal(<dialog ref={dialog} className={`entry-presentation ${controls ? 'show-controls' : ''}`} role="dialog" aria-modal="true" aria-labelledby={heading} aria-describedby={hint} tabIndex={-1} onPointerMove={reveal} onPointerDown={reveal}>
    <p className="presentation-hint" id={hint}>Press Escape to exit. Move the pointer or tap to reveal the Exit button.</p>
    <button type="button" className="presentation-exit" aria-label="Exit presentation" title="Exit presentation (Esc)" onClick={onExit}><X size={18}/>Exit</button>
    <div className="presentation-content"><h1 className="presentation-title" id={heading}>{title}</h1><article ref={article} className="markdown-preview" aria-label="Presented entry" dangerouslySetInnerHTML={markup}/></div>
  </dialog>, document.body);
}
