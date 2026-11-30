'use strict';
// Small worker-thread pool for the CPU-bound formatted-xlsx builds (buildTemplateWorkbook).
// N persistent workers; run(src, fy, which, outPath?) → Promise<Buffer|bytesWritten>.
// Tasks queue when all workers are busy. A crashed worker rejects its in-flight task and is replaced.
//
// `src` is either { csvPath } (preferred — the worker reads the file itself, so an 18-33 MB CSV is
// never materialised in the main thread nor structured-cloned across the thread boundary) or
// { csvText } (the legacy row-stream dump path only has the CSV in memory, never on disk).
//
// `outPath` (optional) makes the worker write the .xlsx itself and resolve to the byte count instead
// of transferring a 4-10 MB Buffer back. Both directions of file IO then happen off the main thread,
// which matters: planning-service serves the whole app from that event loop.
//
// Two memory guards, both learned the hard way — an unbounded pool OOM-killed the service mid-dump:
//   * resourceLimits — without it a worker INHERITS the parent's --max-old-space-size (8 GB), so
//     main + N workers could each claim 8 GB on a 19.8 GB box. Now a runaway build kills only its
//     own task (surfaced via the existing 'error' handler) instead of the process.
//   * recycling — a persistent worker's V8 old space never shrinks back below its all-time
//     high-water mark, so one huge group permanently inflated the floor for every later build.
const path = require('path');
const { Worker } = require('worker_threads');

const MAX_OLD_MB = Math.max(256, Number(process.env.XLSX_WORKER_HEAP_MB) || 2048);
const MAX_TASKS = Math.max(1, Number(process.env.XLSX_WORKER_MAX_TASKS) || 50);

class XlsxWorkerPool {
  constructor(size) {
    this.size = Math.max(1, size | 0);
    this.workers = [];
    this.idle = [];
    this.queue = [];              // [{ id, src, fy, which, outPath }]
    this.pending = new Map();     // id -> { resolve, reject }
    this.seq = 0;
    this.destroyed = false;
  }

  _spawn() {
    const w = new Worker(path.join(__dirname, 'xlsxWorker.js'), {
      resourceLimits: { maxOldGenerationSizeMb: MAX_OLD_MB, maxYoungGenerationSizeMb: 64 },
    });
    w._task = null;
    w._tasks = 0;
    w.on('message', (msg) => {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (!msg.ok) p.reject(new Error(msg.error));
        else p.resolve(msg.bytes != null ? msg.bytes : Buffer.from(msg.buf));
      }
      w._task = null;
      if (this.destroyed) return;
      // Retire the worker once it has done enough builds — reclaims its V8 high-water mark.
      // Only ever here, never mid-task, so no task can be lost.
      if (++w._tasks >= MAX_TASKS) { this._retire(w); this._drain(); return; }
      this.idle.push(w);
      this._drain();
    });
    w.on('error', (err) => {
      if (w._task != null) { const p = this.pending.get(w._task); if (p) { this.pending.delete(w._task); p.reject(err); } }
      this.workers = this.workers.filter(x => x !== w);
      this.idle = this.idle.filter(x => x !== w);
      w.terminate().catch(() => {});
      if (!this.destroyed) this._drain();   // _ensure() respawns to keep the pool at size
    });
    this.workers.push(w);
    this.idle.push(w);
  }

  // Drop a healthy worker from the pool; _ensure() spawns a replacement on the next _drain().
  _retire(w) {
    this.workers = this.workers.filter(x => x !== w);
    this.idle = this.idle.filter(x => x !== w);
    w.removeAllListeners('error');          // a terminate() race must not reject someone else's task
    w.terminate().catch(() => {});
  }

  _ensure() { while (!this.destroyed && this.workers.length < this.size) this._spawn(); }

  _drain() {
    this._ensure();
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop();
      const task = this.queue.shift();
      w._task = task.id;
      w.postMessage(task);
    }
  }

  // src: { csvPath } | { csvText } (a bare string is accepted as csvText for older callers)
  run(src, fy, which, outPath) {
    if (this.destroyed) return Promise.reject(new Error('pool destroyed'));
    const payload = typeof src === 'string' ? { csvText: src } : (src || {});
    if (!payload.csvPath && payload.csvText == null) return Promise.reject(new Error('run() needs csvPath or csvText'));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.queue.push({ id, ...payload, fy, which, outPath: outPath || null });
      this._drain();
    });
  }

  async destroy() {
    this.destroyed = true;
    const ws = this.workers.slice();
    this.workers = []; this.idle = []; this.queue = [];
    await Promise.all(ws.map(w => w.terminate().catch(() => {})));
  }
}

module.exports = { XlsxWorkerPool };
