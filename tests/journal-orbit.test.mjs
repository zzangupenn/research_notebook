import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createOrbitReader } from '../app/server/journal-orbit.mjs';
import { layoutOrbit } from '../app/client/orbit-layout.mjs';
import { startNotebook } from '../app/server/index.mjs';
import { atomicWrite } from '../app/server/storage.mjs';

test('orbit is project-scoped and reads current reports, including incoming references to unavailable reports', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-orbit-'));
  const owner = 'owner@fixture',
    reader = 'reader@fixture';
  atomicWrite(
    path.join(root, 'config/access.json'),
    JSON.stringify({ owner, members: { [reader]: { role: 'reader', projects: ['inbox'] } } }),
  );
  const app = await startNotebook({ root, port: 0 });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + app.port;
  app.origins.add(base);
  const url = base + '/api/experiment-journal/';
  const get = (project, as = owner) =>
    fetch(url + project + '/orbit', { headers: { 'Tailscale-User-Login': as } });
  async function write(action, body) {
    const response = await fetch(url + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Tailscale-User-Login': owner },
      body: JSON.stringify({ ...body, requestId: action === 'publish' ? undefined : randomUUID() }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result;
  }
  assert.deepEqual(await (await get('general')).json(), []);
  assert.equal((await get('general', reader)).status, 403);
  assert.equal((await get('does-not-exist')).status, 404);
  const ids = [];
  for (const title of ['First controller', 'Second controller', 'Third controller']) {
    const { runId } = await write('reserve', { project: 'general', title });
    await write('status', { title, runId, status: 'running', eventAt: new Date().toISOString() });
    ids.push(runId);
  }
  const publish = (text) =>
    write('publish', {
      title: 'Third controller',
      runId: ids[2],
      markdown: '# Third controller\n\nComplete/total: 1/3\n\n' + text,
    });
  await publish('J1, general_J1, J3, Foreign_J2, J99, xJ2. Private result.');
  const rows = await (await get('general')).json();
  assert.equal(rows.length, 3);
  await write('star', { title: 'First controller', mark: 'check' });
  assert.equal((await (await get('general')).json()).find((r) => r.id === ids[0]).mark, 'check');
  assert.deepEqual(rows.find((r) => r.id === ids[2]).links, [ids[0]]);
  assert(!JSON.stringify(rows).includes('Private result'));
  assert.deepEqual(await (await get('inbox', reader)).json(), []);
  await publish('Changed [reference](/#/journal/report/general/' + ids[1] + '/report).');
  assert.deepEqual((await (await get('general')).json()).find((r) => r.id === ids[2]).links, [ids[1]]);
});

test('orbit caches references only for verified archives and reads both parts of legacy reports', async () => {
  let hits = 0;
  const rows = [
    {
      id: 'a',
      journalId: 'Demo_J1',
      title: 'One',
      progressArchive: {},
      analysis: 'hash',
      analysisArchive: {},
    },
    { id: 'b', journalId: 'Demo_J2', title: 'Two', reportFormat: 'combined' },
    { id: 'c', journalId: 'Demo_J3', title: 'Three', reportFormat: 'combined' },
  ];
  const read = createOrbitReader(
    {
      index: { rows: () => rows.map((row) => ({ row })) },
      archive: {
        bundle: (_, kind) => kind,
        markdown: (kind) => {
          hits++;
          return kind === 'progress' ? 'J2' : 'J3';
        },
      },
    },
    false,
  );
  assert.deepEqual((await read('demo'))[0].links, ['b', 'c']);
  assert.equal((await read('demo'))[1].readable, false);
  assert.equal(hits, 2);
  rows[0] = { ...rows[0], analysisArchive: { revision: 'next' } };
  rows.pop();
  assert.deepEqual((await read('demo'))[0].links, ['b']);
  assert.equal(hits, 4);
});

test('orbit places every experiment, including disconnected nodes, with deterministic 3D coordinates', () => {
  assert.deepEqual(layoutOrbit([]), []);
  assert.deepEqual(layoutOrbit([{ id: 'a', links: [] }]), [[0, 0, 0]]);
  const rows = Array.from({ length: 650 }, (_, index) => ({
    id: index,
    links: index % 3 ? [index - 1] : [],
  }));
  const positions = layoutOrbit(rows);
  assert.deepEqual(positions, layoutOrbit(rows));
  assert.equal(new Set(positions.map((p) => p.join(','))).size, rows.length);
  assert(positions.every((p) => p.length === 3 && p.every(Number.isFinite)));
});

test('constellation stars reserve reference and selection colors, and mutual links count once as mentions', async () => {
  const { makeGraph, roleColors, clusterColors, constellations } = await import(
    '../app/client/orbit-layout.mjs'
  );
  for (const c of Object.values(roleColors)) assert(!clusterColors.includes(c));
  const rows = [
    { id: 'a', links: ['b', 'c'], mark: 'star' },
    { id: 'b', links: ['a'] },
    { id: 'c', links: [] },
    { id: 'd', links: ['a'] },
  ];
  const graph = makeGraph(rows, constellations(rows));
  assert.equal(graph.edges.length, 3);
  const star = graph.byId.get('a');
  assert.equal(star.mark, 'star');
  assert.deepEqual([...star.incoming], ['d']);
  assert.deepEqual([...star.out], ['b', 'c']);
  assert.equal(star.adj.length, 3);
  assert.deepEqual([...graph.byId.get('b').incoming], []);
  assert.equal(graph.byId.get('b').out.size, 1);
  assert(star.r > graph.byId.get('b').r);
});
