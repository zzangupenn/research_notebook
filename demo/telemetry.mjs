import path from 'node:path';
import { atomicWrite } from '../app/server/storage.mjs';
import matter from '../app/server/markdown.mjs';
import { usageFile } from '../app/server/codex-usage.mjs';
import { ResourceStore } from '../app/server/resources.mjs';
import { resourceHosts } from '../app/resources.mjs';
import { normalizeDashboard } from '../app/dashboard.mjs';
import { journalDay } from '../app/experiment-journal.mjs';

const gb = 2 ** 30;
const volume = (total, used) => ({
  filesystem: 'ext4',
  totalBytes: total * gb,
  usedBytes: used * gb,
  freeBytes: (total - used) * gb,
});
export function metrics(root, store, now, slugs) {
  const at = new Date(now).toISOString();
  function put(name, data) {
    atomicWrite(path.join(store.content, name), matter.stringify('', data));
  }
  put(
    '_dashboard.md',
    normalizeDashboard({
      modules: ['todos', 'activity', 'info', 'totals'],
      weather: {
        mode: 'city',
        city: { label: 'New York', timezone: 'America/New_York', latitude: 40.71, longitude: -74.01 },
      },
    }),
  );
  put('_thoughts.md', {
    quotes: [
      {
        text: 'What observation would change the conclusion?',
        author: 'Demo team',
        reference: '01',
        work: 'Field notes',
        source_url: 'https://example.org/',
      },
    ],
  });
  put('_conferences.md', {
    title: 'Sample events',
    source_file: 'Sample calendar',
    source_checked: journalDay(new Date(now)),
    notes: ['Fictional deadlines for this demo.'],
    entries: [
      'Open Sky Symposium',
      'Coastal Imaging Forum',
      'Neural Fields Workshop',
      'Solar Systems Summit',
      'Materials Design Forum',
      'Photometry Roundtable',
    ].map((title, i) => {
      const date = journalDay(new Date(now + (4 + 8 * i) * 86400000));
      return {
        id: 'event-' + i,
        title,
        source_url: 'https://example.org/',
        milestones: [
          { label: i % 2 ? 'Abstract' : 'Full paper', status: 'published', date, time_label: date },
        ],
      };
    }),
  });
  atomicWrite(
    usageFile(store.state),
    matter.stringify('', {
      type: 'codex_usage',
      usedPercent: 32,
      windowDurationMins: 10080,
      fetchedAt: at,
      resetsAt: Math.floor(now / 1000) + 340000,
    }),
  );
  new ResourceStore(root, 'linux').save({
    collector: 'linux',
    results: resourceHosts.map(({ id }, i) => ({
      id,
      status: 'ok',
      checkedAt: at,
      error: '',
      sample: {
        startedAt: new Date(now - 5000).toISOString(),
        durationSeconds: 5,
        sampleCount: 5,
        cpu: {
          model: 'Simulated compute node',
          cores: 16,
          threads: 32,
          usagePercent: [39, 64, 18, 29, 55, 8, 14][i],
        },
        ram: { totalBytes: 128 * gb, usedBytes: (42 + i * 8) * gb, availableBytes: (86 - i * 8) * gb },
        disk: {
          status: 'ok',
          error: '',
          filesystems: ['/', '/mnt/data'].map((mountpoint, j) => ({
            mountpoint,
            filesystem: 'ext4',
            totalBytes: 512 * gb,
            usedBytes: (144 + 124 * j + 9 * i) * gb,
            availableBytes: (368 - 124 * j - 9 * i) * gb,
          })),
        },
        gpu: {
          status: 'ok',
          error: '',
          devices: (i === 1 || i === 4 ? [0] : [0, 1]).map((index) => ({
            index,
            uuid: 'GPU-sim-' + i + '-' + index,
            name: 'Demo GPU',
            sampleCount: 5,
            utilizationPercent: index ? (i === 2 ? 0 : 53) : i === 4 ? 0 : 82 - i * 3,
            thermal: {
              status: 'clear',
              sampleCount: 5,
              activeSamples: 0,
              reasons: [],
              temperatureC: 51 + i + index,
            },
            memoryUsedBytes: (index ? 4 : 15) * gb,
            memoryTotalBytes: 24 * gb,
          })),
        },
      },
    })),
  });
  const entries = slugs.flatMap((slug, i) =>
    Array.from({ length: [24, 14, 10, 6, 8][i] }, (_, j) => [
      slug,
      'Run ' + (j + 1),
      'Simulation ' + (j + 1),
      12 + j,
    ]),
  );
  const id = at.slice(0, 19).replace(/[-:]/g, '') + 'Z';
  const host = (used, archive) => ({
    reachable: true,
    observedAt: at,
    capacity: volume(8192, used),
    archiveUsage: { bytes: archive * gb, measuredAt: at },
    catalog: { snapshot: id, revision: 'a'.repeat(18), entries },
  });
  const covered = entries.map(([project, run]) => project + '/' + run);
  const latest = {
    id,
    phase: 'Complete',
    startedAt: new Date(now - 600000).toISOString(),
    completedAt: at,
    updatedAt: at,
    verified: entries.length,
    planned: entries.length,
    logicalBytes: 3150 * gb,
    compressedBytes: 1750 * gb,
    error: null,
  };
  const status = {
    checkedAt: at,
    cache: volume(1024, 326),
    primary: host(4450, 3150),
    backup: {
      ...host(2450, 1750),
      job: 'idle',
      timer: true,
      latest,
      history: [latest],
      comparison: {
        checkedAt: at,
        failedAt: null,
        snapshot: id,
        basis: 'inventory',
        counts: { covered: covered.length, changed: 0, removed: 0 },
        covered,
        changed: [],
        removed: [],
      },
    },
    uploads: [
      {
        id: 'b'.repeat(32),
        batch: null,
        key: 'deep-space/Photometry',
        source: 'Primary',
        status: 'uploading',
        updatedAt: at,
        processedBytes: 34 * gb,
        totalBytes: 50 * gb,
        percent: 68,
        rateBytesPerSecond: 64 * 2 ** 20,
        etaSeconds: 256,
        waitFor: null,
      },
    ],
  };
  atomicWrite(path.join(store.state, 'file-archive-monitor/status.json'), JSON.stringify(status));
}

export async function weather() {
  return Response.json({
    current: { temperature_2m: 12, apparent_temperature: 11, weather_code: 2, is_day: 1 },
    timezone: 'America/New_York',
    daily: { temperature_2m_max: [16], temperature_2m_min: [8] },
  });
}
