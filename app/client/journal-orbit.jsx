import React, { useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react';
import {
  CircleCheck,
  CircleX,
  CircleMinus,
  Star,
  ArrowUpRight,
  Maximize,
  Minimize,
  Minus,
  Orbit,
  Plus,
  Scan,
  Search,
  X,
} from 'lucide-react';
import { mountOrbit } from './orbit-scene.mjs';
import './journal-orbit.css';

import { makeGraph, roleColors } from './orbit-layout.mjs';

function ExperimentInfo({ node }) {
  const [Icon, description] = {
    star: [Star, 'Starred'],
    check: [CircleCheck, 'Green check'],
    minus: [CircleMinus, 'Yellow minus'],
    cross: [CircleX, 'Red cross'],
  }[node.mark] || [Star, 'Unrated'];
  return (
    <>
      <span className="orbit-ref" style={{ color: roleColors.focus }}>
        {node.label}
        <Icon role="img" aria-label={description} data-mark={node.mark} size={16} />
      </span>
      <span style={{ color: node.clusterColor }}>{node.cluster}</span>
      <span className="orbit-counts">
        <span>Mentions {node.out.size}</span>
        <span>Mentioned by {node.incoming.size}</span>
      </span>
    </>
  );
}

function HoverCard({ node }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const tip = ref.current,
      gap = node.screenR + 12,
      w = tip.offsetWidth,
      h = tip.offsetHeight;
    const { clientWidth: W, clientHeight: H } = tip.parentElement;
    const x = node.u + gap + w < W - 6 ? node.u + gap : node.u - gap - w;
    tip.style.left = Math.max(6, Math.min(x, W - w - 6)) + 'px';
    tip.style.top =
      Math.max(6, Math.min(node.v > h + gap ? node.v - h - gap : node.v + gap, H - h - 6)) + 'px';
  }, [node]);
  return (
    <div className="orbit-tip" ref={ref}>
      <div className="orbit-info">
        <ExperimentInfo node={node} />
      </div>
      {node.title}
    </div>
  );
}

function FindExperiment({ nodes, onSelect }) {
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const results = useMemo(() => {
    if (!term) return [];
    const words = term.split(/\s+/);
    const match = (n) => [n.label, n.journalId, n.label.slice(1)].some((s) => s?.toLowerCase() === term);
    return nodes
      .filter((n) => words.every((w) => (n.journalId + ' ' + n.title).toLowerCase().includes(w)))
      .sort((a, b) => Number(match(b)) - Number(match(a)))
      .slice(0, 12);
  }, [nodes, term]);
  function pick(node) {
    setQuery('');
    onSelect(node);
  }
  return (
    <div
      className="orbit-search"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setQuery('');
      }}
    >
      <label>
        <Search size={16} />
        <input
          type="search"
          value={query}
          aria-label="Find experiment by ID or title"
          placeholder="Find ID or title"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && results.length) pick(results[0]);
            if (e.key === 'Escape' && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery('');
            }
          }}
        />
      </label>
      {term && (
        <div className="orbit-results">
          {results.length
            ? results.map((n) => (
                <button key={n.id} onClick={() => pick(n)} onMouseDown={(e) => e.preventDefault()}>
                  <span>{n.label}</span>
                  {n.title}
                </button>
              ))
            : 'No matching experiments'}
        </div>
      )}
    </div>
  );
}

export function JournalOrbit({ project, api }) {
  const root = useRef(null),
    scene = useRef(null),
    [graph, setGraph] = useState(null);
  const [selection, setSelection] = useState(null),
    [error, setError] = useState(''),
    [attempt, retry] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [hover, setHover] = useState(null);
  const ready = Boolean(graph?.nodes.length);
  const selected = graph?.byId.get(selection);
  const back = '/#/project/' + project.slug;
  useEffect(() => {
    const controller = new AbortController();
    let worker, previous, timer;
    async function load() {
      try {
        const rows = await api('/api/experiment-journal/' + project.slug + '/orbit', {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const key = JSON.stringify(rows);
        if (previous !== key) {
          worker?.terminate();
          worker = new Worker(new URL('./orbit-worker.mjs', import.meta.url), { type: 'module' });
          worker.onmessage = (e) => {
            if (controller.signal.aborted) return;
            const next = makeGraph(rows, e.data);
            setSelection((id) => (next.byId.has(id) ? id : null));
            setGraph(next);
            previous = key;
            setError('');
            worker.terminate();
          };
          worker.onerror = () => setError('Could not arrange the experiment map.');
          worker.postMessage(rows.map(({ id, links, title }) => ({ id, links, title })));
        } else setError('');
      } catch (err) {
        if (err.name !== 'AbortError') {
          if ([401, 403, 404].includes(err.status)) {
            setGraph(null);
            previous = null;
          }
          setError(err.message);
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(load, 30000);
      }
    }
    load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      worker?.terminate();
    };
  }, [project.slug, api, attempt]);

  useEffect(() => {
    const change = () => setFullscreen(document.fullscreenElement === root.current);
    const key = (e) => {
      if (e.key === 'Escape' && !document.fullscreenElement && !e.defaultPrevented)
        location.hash = back.slice(1);
    };
    document.addEventListener('fullscreenchange', change);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('fullscreenchange', change);
    };
  }, [back]);
  useEffect(() => {
    if (!graph?.nodes.length) return;
    scene.current = mountOrbit(root.current, graph, setSelection, setHover);
    return () => {
      scene.current.destroy();
      scene.current = null;
      setHover(null);
    };
  }, [Boolean(graph?.nodes.length)]);
  useEffect(() => {
    if (graph?.nodes.length) scene.current?.replace(graph);
  }, [graph]);

  const choose = (n) => scene.current?.choose(n);
  return (
    <section className="journal-orbit" ref={root} aria-label="Experiment navigator">
      <canvas aria-label="Drag with one finger to pan, two fingers to orbit, pinch to zoom, and twist to rotate. With a mouse, left-drag to pan, Ctrl+drag or right-drag to rotate, scroll to zoom. Use search to select an experiment." />
      <div className="orbit-space">
        <header>
          <div className="orbit-project">
            <Orbit size={33} />
            <div>
              <h1>{project.title}</h1>
              {graph && (
                <small>
                  {graph.nodes.length} experiments · {graph.edges.length.toLocaleString('en-US')} links
                </small>
              )}
            </div>
          </div>
          {ready && <FindExperiment nodes={graph.nodes} onSelect={choose} />}
          <a className="orbit-close" href={back} title="Back to project (Esc)" aria-label="Back to project">
            <X size={19} />
          </a>
        </header>
        {error && (
          <div role="alert">
            {error} <button onClick={() => retry((a) => a + 1)}>Retry</button>
          </div>
        )}
        {!ready && !error && (
          <div className="orbit-empty">
            {graph ? (
              <>
                No experiments yet. <a href={back + '/journal'}>Open journal</a>
              </>
            ) : (
              'Mapping experiments…'
            )}
          </div>
        )}
        {ready && (
          <div className="orbit-tools">
            <span className="mouse-guide">Drag to pan · Ctrl+drag or right-drag to rotate · Scroll to zoom</span>
            <span className="touch-guide">One finger to pan · Two to orbit, pinch or twist</span>
            <button aria-label="Zoom out" title="Zoom out" onClick={() => scene.current.magnify(0.8)}>
              <Minus size={17} />
            </button>
            <button aria-label="Zoom in" title="Zoom in" onClick={() => scene.current.magnify(1.25)}>
              <Plus size={17} />
            </button>
            <button aria-label="Fit project" title="Fit project" onClick={() => scene.current.fit()}>
              <Scan size={17} />
            </button>
            {document.fullscreenEnabled && (
              <button
                aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                onClick={() =>
                  (fullscreen ? document.exitFullscreen() : root.current.requestFullscreen()).catch(() =>
                    setError('Fullscreen unavailable in this browser.'),
                  )
                }
              >
                {fullscreen ? <Minimize size={17} /> : <Maximize size={17} />}
              </button>
            )}
          </div>
        )}
      </div>
      <footer hidden={!selected}>
        {selected && (
          <>
            <div className="orbit-info">
              <ExperimentInfo node={selected} />
              {selected.readable || selected.reportUrl.startsWith('https://') ? (
                <a href={selected.reportUrl} target="_blank" rel="noopener noreferrer">
                  Open report <ArrowUpRight size={15} />
                </a>
              ) : (
                <small>Report unavailable</small>
              )}
              {graph.missing > 0 && (
                <small title="References in unavailable reports are omitted until the reports are accessible.">
                  {graph.missing} {graph.missing === 1 ? 'report' : 'reports'} unavailable locally
                </small>
              )}
            </div>
            <h2 aria-live="polite">{selected.title}</h2>
          </>
        )}
      </footer>
      {hover && <HoverCard node={hover} />}
    </section>
  );
}
