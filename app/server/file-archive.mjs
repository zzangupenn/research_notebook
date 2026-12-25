import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomicWrite, fail } from './storage.mjs';

const statusHeading = '# File Archive monitoring snapshot\n\n```json\n';
const statusEnding = '\n```\n';
const maxRecord = 1_000_000;
const time = z.iso.datetime({ offset: true });
const count = z.int().nonnegative();
const snapshotId = z.string().regex(/^\d{8}T\d{6}Z$/);
const artifact = z.string().max(500).refine(value => !/[\x00-\x1f\x7f\\]/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..'));
const capacity = z.object({
  filesystem: z.string().max(20),
  totalBytes: count, usedBytes: count, freeBytes: count,
}).nullable();
const snapshot = z.object({
  id: snapshotId, phase: z.string().max(100), startedAt: time.nullable(),
  updatedAt: time.nullable(), completedAt: time.nullable(), verified: count, planned: count,
  logicalBytes: count, compressedBytes: count, error: z.string().max(200).nullable(),
}).refine(row => row.verified <= row.planned);
const comparison = z.object({
  checkedAt: time.nullable(), failedAt: time.nullable(), snapshot: snapshotId.nullable(),
  basis: z.literal('inventory').nullable(),
  counts: z.object({ covered: count, changed: count, removed: count }).nullable(),
  covered: z.array(artifact).max(300), changed: z.array(artifact).max(300), removed: z.array(artifact).max(300),
});
const uploadId = z.string().regex(/^[a-f0-9]{32}$/);
const upload = z.object({
  id: uploadId, batch: uploadId.nullable(), key: artifact,
  source: z.enum(['Primary', 'gateway-a', 'cluster-e']),
  status: z.enum(['queued', 'preparing', 'uploading', 'verifying', 'published', 'paused', 'stopped']),
  updatedAt: time, processedBytes: count.nullable(),
  percent: count.max(100).nullable(),
  totalBytes: count.nullable().optional(),
  rateBytesPerSecond: count.positive().optional(),
  etaSeconds: count.positive().optional(),
  waitFor: z.enum(['Batch1 upload', 'another archive job']).nullable(),
});
const catalogSegment = artifact.refine(value => !value.includes('/'));
const catalog = z.object({
  snapshot: snapshotId,
  revision: z.string().regex(/^[a-f0-9]{18}$/),
  entries: z.array(z.tuple([catalogSegment, catalogSegment, z.string(), count])),
});
const host = z.object({
  reachable: z.boolean(), observedAt: time.nullable(), capacity,
  archiveUsage: z.object({ bytes: count, measuredAt: time }).optional(),
  catalog: catalog.nullable().optional(),
});
const reading = z.object({
  checkedAt: time, cache: capacity, primary: host, uploads: z.array(upload).max(30).optional(),
  backup: host.extend({
    latest: snapshot.nullable().optional(), staged: snapshot.nullable().optional(),
    history: z.array(snapshot).max(6).optional(), comparison: comparison.optional(),
    job: z.enum(['idle', 'running', 'failed', 'unknown']).optional(),
    timer: z.boolean().nullable().optional(), receiptError: z.string().max(200).nullable().optional(),
  }),
});

function readReading(file, mirrored) {
  try {
    if (fs.statSync(file).size > maxRecord) return null;
    let raw = fs.readFileSync(file, 'utf8');
    if (mirrored) {
      if (!raw.startsWith(statusHeading) || !raw.endsWith(statusEnding)) return null;
      raw = raw.slice(statusHeading.length, -statusEnding.length);
    }
    const parsed = reading.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return null;
    throw error;
  }
}

export function mountFileArchive(app, { root, hostId, authenticateCollector }) {
  const authority = hostId === 'linux';
  const folder = path.join(root, '.state/file-archive-monitor');
  const mirrored = path.join(root, 'content/_file-archive.md');
  const owner = req => {
    if (req.actor.role !== 'owner') fail(403, 'Only the owner can view File Archive status.');
  };
  app.get('/api/file-archive/status', (req, res) => {
    owner(req);
    res.json({ authority, reading: readReading(authority ? path.join(folder, 'status.json') : mirrored, !authority) });
  });
  app.post('/api/file-archive/refresh', (req, res) => {
    owner(req);
    if (!authority) fail(409, 'The archive collector runs on Primary.');
    if (Object.keys(req.body || {}).length) fail(400, 'Refresh status takes no parameters.');
    atomicWrite(path.join(folder, 'refresh'), '');
    res.status(202).json({ accepted: true });
  });
  app.post('/api/file-archive/snapshot', (req, res) => {
    owner(req);
    if (!authority || !authenticateCollector(req)) fail(403, 'Only the Primary collector can save status.');
    const parsed = reading.safeParse(req.body);
    if (!parsed.success) fail(422, 'Invalid File Archive status.');
    const previous = readReading(mirrored, true);
    if (previous && Date.parse(previous.checkedAt) >= Date.parse(parsed.data.checkedAt)) {
      return res.json({ saved: false });
    }
    const raw = statusHeading + JSON.stringify(parsed.data) + statusEnding;
    if (Buffer.byteLength(raw) > maxRecord) fail(413, 'File Archive status is too large.');
    atomicWrite(mirrored, raw, 0o644);
    res.json({ saved: true });
  });
}
