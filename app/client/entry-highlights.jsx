import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Eraser, Highlighter, X } from 'lucide-react';
import { locatePassage } from './highlight-anchor.mjs';
import './entry-highlights.css';

const colors = { yellow: 'Key', green: 'Confirmed', blue: 'Interesting', pink: 'Questions' };
const selector = 'mark[data-entry-highlight]';
const pickerKey = 'notebook-highlight-picker';
function pickerPreference() {
  try {
    return localStorage.getItem(pickerKey) !== 'off';
  } catch {
    return true;
  }
}

function textIndex(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = '',
    node;
  const segments = [];
  while ((node = walker.nextNode())) {
    if (!node.length || node.parentElement.closest('button,video,label,script,style')) continue;
    const start = text.length;
    text += node.data;
    segments.push({ node, start, end: text.length });
  }
  return { text, segments };
}

function readSelection(root, range) {
  if (!root.contains(range.commonAncestorContainer) || range.collapsed) return;
  const { text, segments } = textIndex(root);
  const selected = segments.filter((s) => range.intersectsNode(s.node));
  if (!selected.length) return;
  const first = selected[0],
    last = selected.at(-1);
  let start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
  let end = last.start + (range.endContainer === last.node ? range.endOffset : last.node.length);
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  if (start === end) return;
  const existing = selected.find(
    (s) => s.start < end && s.end > start && s.node.parentElement.closest(selector),
  );
  if (existing) {
    const key = existing.node.parentElement.closest(selector).dataset.entryHighlight;
    const contained = selected.every(
      (s) =>
        s.start >= end ||
        s.end <= start ||
        !s.node.data.trim() ||
        s.node.parentElement.closest(selector)?.dataset.entryHighlight === key,
    );
    return contained ? { key } : { overlap: true };
  }
  return {
    start,
    quote: text.slice(start, end),
    before: text.slice(Math.max(0, start - 64), start),
    after: text.slice(end, end + 64),
  };
}

function paint(root, items) {
  if (!items.length) return [];
  const { text, segments } = textIndex(root);
  const positioned = items
    .map((item) => ({ ...item, at: locatePassage(text, item) }))
    .sort((a, b) => (a.at < 0 ? Infinity : a.at) - (b.at < 0 ? Infinity : b.at));
  // Work backwards so splitting a text node leaves earlier offsets intact.
  let boundary = Infinity;
  for (const item of [...positioned].reverse()) {
    if (item.at < 0) {
      item.issue = 'Passage not found';
      continue;
    }
    const end = item.at + item.quote.length;
    if (end > boundary) {
      item.issue = 'Overlapping highlight';
      continue;
    }
    boundary = item.at;
    for (const part of segments) {
      if (part.start >= end) break;
      if (part.end <= item.at || !part.node.data.trim()) continue;
      const range = document.createRange();
      range.setStart(part.node, Math.max(0, item.at - part.start));
      range.setEnd(part.node, Math.min(part.node.length, end - part.start));
      const mark = document.createElement('mark');
      mark.dataset.entryHighlight = item.key;
      mark.dataset.ink = item.color;
      range.surroundContents(mark);
    }
  }
  return positioned;
}

function unpaint(root) {
  const parents = new Set();
  for (const mark of root.querySelectorAll(selector)) {
    parents.add(mark.parentElement);
    mark.replaceWith(...mark.childNodes);
  }
  for (const p of parents) p.normalize();
}

export function useEntryHighlights({
  id,
  url = '/api/notes/' + encodeURIComponent(id) + '/highlights',
  onJump,
  active,
  previewRoot,
  renderedHTML,
  api,
  post,
  notify,
  onHideTools,
}) {
  const [data, setData] = useState(null),
    [rows, setRows] = useState([]),
    [menu, setMenu] = useState(null);
  const [expanded, setExpanded] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [pickerEnabled, setPickerEnabled] = useState(pickerPreference);
  function togglePicker() {
    setPickerEnabled(!pickerEnabled);
    try {
      localStorage.setItem(pickerKey, pickerEnabled ? 'off' : 'on');
    } catch {}
  }
  useEffect(() => {
    function syncPicker(event) {
      if (event.key === pickerKey || event.key === null) setPickerEnabled(pickerPreference());
    }
    window.addEventListener('storage', syncPicker);
    return () => window.removeEventListener('storage', syncPicker);
  }, []);
  const request = useRef(0),
    saving = useRef(false);
  async function load() {
    const ticket = ++request.current;
    try {
      const next = await api(url);
      if (request.current !== ticket) return;
      setError('');
      setData((prev) => (prev?.hash === next.hash ? prev : next));
    } catch (e) {
      if (request.current === ticket) setError(e.message);
    }
  }
  useEffect(() => {
    if (!active) return;
    load();
    const refresh = () => {
      if (!saving.current && !document.hidden) load();
    };
    window.addEventListener('focus', refresh);
    return () => {
      request.current++;
      window.removeEventListener('focus', refresh);
    };
  }, [active, url]);
  useLayoutEffect(() => {
    const root = previewRoot.current;
    setMenu(null);
    if (!active || !root || !data) return;
    setRows(paint(root, data.items));
    return () => unpaint(root);
  }, [active, renderedHTML, data]);

  const paletteRef = useRef(null);
  useEffect(() => {
    const palette = paletteRef.current;
    if (!menu || !palette) return;
    let timeout;
    const events = new AbortController();
    const options = { signal: events.signal };
    function reset() {
      clearTimeout(timeout);
      timeout = setTimeout(() => setMenu(null), 5_000);
    }
    reset();
    for (const event of ['pointermove', 'pointerdown', 'pointerup', 'focusin', 'keydown']) {
      palette.addEventListener(event, reset, options);
    }
    return () => {
      events.abort();
      clearTimeout(timeout);
    };
  }, [menu]);

  useLayoutEffect(() => {
    const element = paletteRef.current;
    if (!menu || !element) return;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0,
      top = viewport?.offsetTop ?? 0;
    const right = left + (viewport?.width ?? document.documentElement.clientWidth);
    const bottom = top + (viewport?.height ?? innerHeight);
    const edge = 6;
    element.style.maxWidth = right - left - 2 * edge + 'px';
    const { width, height } = element.getBoundingClientRect();
    const x = Math.max(left + edge, Math.min(menu.x - width / 2, right - width - edge));
    const above = menu.y - height - 14,
      below = menu.y + 14;
    const preferAbove = menu.backwards || below + height > bottom - edge;
    const y = preferAbove && above >= top + edge ? above : below;
    element.style.left = x + 'px';
    element.style.top = Math.max(top + edge, Math.min(y, bottom - height - edge)) + 'px';
  }, [menu, data]);

  useEffect(() => {
    const root = previewRoot.current;
    if (!active || !root) return;
    if (!pickerEnabled) {
      setMenu(null);
      root.classList.add('highlight-picker-off');
      return () => root.classList.remove('highlight-picker-off');
    }
    let timer,
      release,
      dragging = false;
    function read() {
      clearTimeout(timer);
      const sel = window.getSelection();
      if (!sel?.rangeCount || sel.isCollapsed) {
        setMenu((m) => (m?.target.key ? m : null));
        return;
      }
      const range = sel.getRangeAt(0),
        target = readSelection(root, range);
      if (!target) return;
      if (target.overlap) {
        setMenu(null);
        notify('This selection overlaps a highlight. Click the highlight to change or remove it first.');
        return;
      }
      const backwards = sel.focusNode === range.startContainer && sel.focusOffset === range.startOffset;
      if (release) {
        setMenu({ target, backwards, ...release });
        release = null;
        return;
      }
      // Keyboard extensions and touch selection handles can move without a pointerup.
      const caret = range.cloneRange();
      caret.collapse(backwards);
      const rect = caret.getClientRects()[0] ?? [...range.getClientRects()].at(backwards ? 0 : -1);
      if (rect)
        setMenu({
          target,
          backwards,
          x: backwards ? rect.left : rect.right,
          y: (rect.top + rect.bottom) / 2,
        });
    }
    function changed() {
      clearTimeout(timer);
      if (!dragging) timer = setTimeout(read, 140);
    }
    function down(e) {
      clearTimeout(timer);
      if (e.target.closest('.highlight-palette')) return;
      release = null;
      dragging = root.contains(e.target);
      setMenu(null);
    }
    function up(e) {
      if (!dragging) return;
      dragging = false;
      release =
        e.type === 'pointerup' && !window.getSelection()?.isCollapsed ? { x: e.clientX, y: e.clientY } : null;
      changed();
    }
    function click(e) {
      const mark = e.target.closest(selector);
      if (!mark || !window.getSelection()?.isCollapsed || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      setMenu({ target: { key: mark.dataset.entryHighlight }, x: e.clientX, y: e.clientY });
    }
    function dismiss() {
      release = null;
      clearTimeout(timer);
      setMenu(null);
    }
    function key(e) {
      release = null;
      if (e.key === 'Escape') dismiss();
    }
    const events = new AbortController(),
      options = { signal: events.signal };
    document.addEventListener('pointerdown', down, options);
    document.addEventListener('pointerup', up, options);
    document.addEventListener('pointercancel', up, options);
    document.addEventListener('selectionchange', changed, options);
    document.addEventListener('keydown', key, options);
    root.addEventListener('click', click, options);
    window.addEventListener('scroll', dismiss, options);
    window.addEventListener('resize', dismiss, options);
    return () => {
      events.abort();
      clearTimeout(timer);
    };
  }, [active, renderedHTML, notify, pickerEnabled]);
  async function save(target, color) {
    if (saving.current || !data) return;
    saving.current = true;
    setBusy(true);
    request.current++;
    try {
      const action = !color ? 'remove' : target.key ? 'recolor' : 'add';
      const saved = await post(url, { ...target, action, color, expectedHash: data.hash });
      setData(saved);
      setError('');
      setMenu(null);
      window.getSelection()?.removeAllRanges();
    } catch (e) {
      notify(e.message);
      if (e.status === 409) await load();
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  function jump(item) {
    const mark = previewRoot.current.querySelector('mark[data-entry-highlight="' + item.key + '"]');
    if (!mark) return;
    for (let parent = mark.parentElement; parent; parent = parent.parentElement)
      if (parent.tagName === 'DETAILS') parent.open = true;
    onJump?.();
    if (innerWidth <= 1100) onHideTools?.();
    requestAnimationFrame(() => {
      mark.scrollIntoView({
        block: 'center',
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
      mark.animate(
        [
          { outline: '2px solid currentColor', outlineOffset: '3px' },
          { outline: '2px solid transparent', outlineOffset: '5px' },
        ],
        1800,
      );
    });
  }
  if (!active) return {};
  const current = rows.find((row) => row.key === menu?.target.key);
  const entries = error ? (
    <button className="entry-tool-button" title={error} onClick={load}>
      Retry loading highlights
    </button>
  ) : !rows.length ? (
    <p className="entry-tool-hint">
      {pickerEnabled ? 'Select text in the entry to highlight it.' : 'No saved highlights.'}
    </p>
  ) : (
    <div className="highlight-items">
      {rows.map((item) => (
        <div key={item.key} data-ink={item.color}>
          <button
            className="highlight-jump"
            title={item.quote}
            disabled={!!item.issue}
            onClick={() => jump(item)}
          >
            <span>{item.quote}</span>
            {item.issue && <small>{item.issue}</small>}
          </button>
          <button
            className="highlight-remove"
            title="Remove highlight"
            aria-label="Remove highlight"
            disabled={busy}
            onClick={() => save({ key: item.key })}
          >
            <Eraser size={13} />
          </button>
        </div>
      ))}
    </div>
  );
  const list = (
    <>
      <button
        className="highlight-picker-switch"
        type="button"
        role="switch"
        aria-checked={pickerEnabled}
        onClick={togglePicker}
      >
        Show color picker <span aria-hidden="true" />
      </button>
      {entries}
    </>
  );
  const tools = (
    <section className="entry-tool-section highlight-tools">
      <button className="entry-tool-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Highlighter size={15} />
        Highlights <span>{rows.length}</span>
        <ChevronDown size={14} />
      </button>
      {(error || expanded) && list}
    </section>
  );
  const palette =
    pickerEnabled &&
    menu &&
    data &&
    createPortal(
      <div
        className="highlight-palette"
        role="group"
        aria-label="Highlight passage"
        ref={paletteRef}
        onMouseDown={(e) => e.preventDefault()}
      >
        {Object.entries(colors).map(([color, label]) => (
          <button
            key={color}
            disabled={busy}
            title={label + ' (' + color + ')'}
            aria-label={label + ' (' + color + ')'}
            aria-pressed={current?.color === color}
            data-ink={color}
            onClick={() => save(menu.target, color)}
          >
            <span>{current?.color === color && <Check size={10} />}</span>
            {label}
          </button>
        ))}
        {current && (
          <button
            disabled={busy}
            title="Remove highlight"
            aria-label="Remove highlight"
            onClick={() => save(menu.target)}
          >
            <Eraser size={14} />
          </button>
        )}
        <button title="Close" aria-label="Close highlighter" onClick={() => setMenu(null)}>
          <X size={14} />
        </button>
      </div>,
      document.body,
    );
  return { tools, palette, list, count: rows.length };
}
