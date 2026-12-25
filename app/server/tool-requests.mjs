import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, digest, fail } from './storage.mjs';

const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

// A write-ahead receipt prevents repeating a mutation after a lost response or
// process exit. An interrupted write is deliberately left for review, never
// automatically executed again. Receipts remain until explicitly maintained.
export class ToolRequests {
  constructor(state) { this.folder = path.join(state, 'tool-requests'); this.running = new Map(); }
  file(actor, requestId) { return path.join(this.folder, digest(actor.login + ':' + requestId) + '.json'); }
  status(actor, requestId) {
    const file = this.file(actor, requestId);
    if (!fs.existsSync(file)) return { status: 'unknown' };
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  async run(actor, requestId, operation, input, execute, { resumePending = false } = {}) {
    const file = this.file(actor, requestId), fingerprint = digest(canonical({ operation, input }));
    // Wait for an identical in-flight call, then inspect the durable receipt.
    if (this.running.has(file)) await this.running.get(file).catch(() => {});
    const receipt = this.status(actor, requestId);
    if (receipt.status !== 'unknown') {
      if (receipt.fingerprint !== fingerprint) fail(409, 'This requestId was already used for different input. Use a new ID for a new edit.');
      if (receipt.status === 'complete') return { ...receipt.result, replayed: true };
      if (receipt.status === 'failed') fail(receipt.code, receipt.error);
      if (!resumePending) fail(409, 'This request was interrupted and may have saved. Read the note and request status before deciding on a new operation; this ID will not run twice.');
    }
    let finish;
    const pending = new Promise(resolve => { finish = resolve; }); this.running.set(file, pending);
    const record = { status: 'pending', fingerprint, operation, noteId: input.id || null, project: input.project || null, startedAt: new Date().toISOString() };
    try {
      atomicWrite(file, JSON.stringify(record));
      const result = await execute();
      atomicWrite(file, JSON.stringify({ ...record, status: 'complete', completedAt: new Date().toISOString(), result }));
      return result;
    } catch (error) {
      // Validation/permission failures cannot commit. Other errors can occur
      // after persistence; leave the pending receipt to prevent blind retries.
      if ([400, 401, 403, 404, 413, 422, 423, 428].includes(error.status)) atomicWrite(file, JSON.stringify({ ...record, status: 'failed', code: error.status, error: error.message }));
      throw error;
    } finally { this.running.delete(file); finish(); }
  }
}
