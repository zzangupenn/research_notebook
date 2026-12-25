import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const standalone = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

// Simulated participants, real signed turns. This function only receives an isolated demo instance.
async function review(server, base, id) {
  async function call(action, payload = {}) {
    const res = await fetch(base + '/api/notes/' + id + '/review/' + action, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + server.localKey },
      body: JSON.stringify(action === 'read' ? payload : { ...payload, requestId: randomUUID() }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(action + ': ' + (data.error || res.status));
    return data;
  }
  await call('start', { settings: { maxRounds: 2 } });
  const tokens = {};
  for (const [role, name] of [
    ['reviewer', 'Lyra'],
    ['proposer', 'Orion'],
  ]) {
    const current = await call('read');
    const joined = await call('join', {
      role,
      name,
      provider: 'Simulation',
      capabilities: { wait: true },
      expectedHash: current.hash,
    });
    tokens[role] = joined.participantToken;
  }
  const turns = [
    '**R1 · Stellar brightness.** Does the same radius estimate hold if the star is fainter near the edge? State the model assumption alongside the result.',
    'I added the uniform brightness assumption to the findings. A second fit with limb darkening would test how much the inferred radius changes.',
    '**Resolved.** The brightness assumption is explicit. **R2 · Timing.** Can the duration of this dip tell us the orbital period?',
    'No. I added the timing limit and a follow-up observation to the shared draft.',
    'The radius estimate is supported for a uniformly bright disc. My next test would compare the same crossing against a limb-darkened star.',
    'I qualified the radius estimate and explained why a single dip cannot establish a period. The proposed follow-up is a second observing window.',
  ];
  for (const [i, text] of turns.entries()) {
    const current = await call('read');
    const participantToken = tokens[current.turn.role];
    const signal = await call('wait', { participantToken, cursor: current.cursor, timeoutMs: 0 });
    if (signal.status !== 'ready') throw new Error('Unexpected demo review state');
    const context = async () => {
      const { hash, protocolHash, contextToken } = await call('read', { participantToken });
      return { participantToken, expectedHash: hash, protocolHash, contextToken };
    };
    const { generation } = await call('claim', await context());
    if (i === 1 || i === 3) {
      const before = await call('read', { participantToken });
      const timing =
        i === 3
          ? '\n\nOne crossing cannot determine the orbital period. Observe a second transit to measure the interval between dips.'
          : '';
      await call('edit', {
        ...(await context()),
        generation,
        entryExpectedHash: before.entry.hash,
        operation: 'section',
        section: 'Main findings',
        text:
          'For a uniformly bright star, the 1.00% dip gives a planet-to-star radius ratio of 0.10.' +
          timing +
          '\n\n![Transit profile](../attachments/transit.png)\n\n**Figure 1.** The curve shows the transit model over 440 synthetic measurements.',
      });
    }
    await call('sign', { ...(await context()), generation, text });
    if ((await call('read')).messages.length !== i + 1) throw new Error('Missing signed turn');
  }
}

export async function startDemo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-demo-'));
  // The journal resolves copied file paths at import time. Keep them inside this demo.
  if (standalone) {
    process.env.NOTEBOOK_PRIMARY_ROOT = root;
    delete process.env.NOTEBOOK_JOURNAL_AUTHORITY_URL;
  }
  let server;
  async function close() {
    await server?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  try {
    const { startNotebook } = await import('../app/server/index.mjs');
    const { atomicWrite } = await import('../app/server/storage.mjs');
    const { seed } = await import('./seed.mjs');
    const { weather } = await import('./telemetry.mjs');
    const ids = seed(root);
    const lastCompletedAt = new Date().toISOString();
    const resourceControl = async () => ({ available: true, running: false, lastCompletedAt });
    atomicWrite(
      path.join(root, 'config/access.json'),
      JSON.stringify({ owner: 'owner@demo.invalid', members: {} }),
    );
    server = await startNotebook({
      root,
      host: '127.0.0.1',
      port: 0,
      origins: [],
      resourceControl,
      resourceCollectorId: 'linux',
      dashboardFetch: weather,
    });
    const base = 'http://127.0.0.1:' + server.port;
    server.origins.add(base);
    await review(server, base, ids.note);
    return { ...ids, base, close, login: base + '/#key=' + server.localKey };
  } catch (error) {
    await close();
    throw error;
  }
}

if (standalone) {
  console.log('Creating a temporary notebook with synthetic data…');
  const demo = await startDemo();
  console.log('Open this private demo link locally. Ctrl+C removes the demo and all edits.', demo.login);
  for (const sig of ['SIGINT', 'SIGTERM'])
    process.once(sig, async () => {
      await demo.close();
      process.exit(0);
    });
}
