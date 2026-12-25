import { setImmediate as yieldToServer } from 'node:timers/promises';

// Keep identifiers only. Resolve them against the current project's visible rows
// on every request so new rows and removed rows don't leave stale edges.
export function journalReferences(text) {
  const ids = new Set();
  for (const match of text.matchAll(/(?<![\w])(?:[a-z][a-z0-9]{0,31}_)?j[1-9][0-9]{0,15}(?![\w])/gi)) {
    ids.add(match[0].toLowerCase());
  }
  for (const match of text.matchAll(
    /(?:#\/journal\/report|\/api\/experiment-journal)\/([a-z0-9_-]+\/[a-f0-9-]{36})(?=\/|[?#)\s]|$)/gi,
  )) {
    ids.add(match[1].toLowerCase());
  }
  return [...ids];
}

export function createOrbitReader(journal, authority) {
  const archived = new WeakMap();
  const pending = new Map();
  function reportIds(row) {
    if (archived.has(row)) return archived.get(row);
    const tokens = new Set();
    let readable = true;
    const parts =
      row.reportFormat === 'combined'
        ? [['report', row.reportArchive]]
        : [['progress', row.progressArchive], ...(row.analysis ? [['analysis', row.analysisArchive]] : [])];
    for (const [kind, pointer] of parts) {
      try {
        if (!pointer && !authority) {
          readable = false;
          continue;
        }
        const raw = pointer
          ? journal.archive.markdown(journal.archive.bundle(row, kind, pointer))
          : kind === 'report'
            ? journal.combinedRaw(row)
            : journal.readMarkdown(row, kind === 'progress' ? 'live' : kind);
        for (const token of journalReferences(raw)) tokens.add(token);
      } catch (error) {
        // A pending sync, missing live report or damaged archive must not hide the rest of the project.
        if (!error.status && !error.code) throw error;
        readable = false;
      }
    }
    const result = { tokens, readable };
    if (readable && parts.every(([, pointer]) => pointer)) archived.set(row, result);
    return result;
  }
  async function build(project) {
    const records = journal.index.rows([project]);
    const lookup = new Map();
    for (const { row } of records) {
      lookup.set(project + '/' + row.id, row.id);
      if (!row.journalId) continue;
      const key = row.journalId.toLowerCase();
      for (const name of [key, key.split('_').at(-1)]) {
        lookup.set(name, lookup.has(name) ? null : row.id);
      }
    }
    const graph = [];
    for (const { row } of records) {
      if (graph.length % 8 === 0) await yieldToServer();
      const { tokens, readable } = reportIds(row);
      const links = new Set();
      for (const token of [...journalReferences(row.title), ...tokens]) {
        const id = lookup.get(token);
        if (id && id !== row.id) links.add(id);
      }
      graph.push({ row, readable, links: [...links] });
    }
    return graph;
  }
  return (project) => {
    if (!pending.has(project))
      pending.set(
        project,
        build(project).finally(() => pending.delete(project)),
      );
    return pending.get(project);
  };
}
