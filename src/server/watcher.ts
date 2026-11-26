import fs from 'node:fs';
import type { BlackboardDB } from './db.js';
import type { Job } from '../shared/types.js';
import { nowIso } from './db.js';

export interface WatcherCallbacks {
  onJobTerminal: (job: Job, reason: 'completed' | 'failed' | 'timed_out') => void;
  onJobProgressReport?: (job: Job) => void;
  onJobUpdated?: (job: Job) => void;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but owned by another user; ESRCH means no such process.
    return code === 'EPERM';
  }
}

function readIncrementalLog(
  logPath: string,
  prevOffset: number
): { chunk: string; tail: string; nextOffset: number } {
  if (!logPath || !fs.existsSync(logPath)) {
    return { chunk: '', tail: '', nextOffset: prevOffset };
  }
  const stat = fs.statSync(logPath);
  const offset = stat.size < prevOffset ? 0 : prevOffset;
  const fd = fs.openSync(logPath, 'r');
  try {
    const bytesToRead = stat.size - offset;
    let chunk = '';
    if (bytesToRead > 0) {
      const cap = Math.min(bytesToRead, 256 * 1024);
      const buf = Buffer.alloc(cap);
      fs.readSync(fd, buf, 0, cap, stat.size - cap);
      chunk = buf.toString('utf8');
    }
    const tailLen = Math.min(stat.size, 4096);
    const tailBuf = Buffer.alloc(tailLen);
    if (tailLen > 0) {
      fs.readSync(fd, tailBuf, 0, tailLen, stat.size - tailLen);
    }
    return {
      chunk,
      tail: tailBuf.toString('utf8'),
      nextOffset: stat.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export class JobWatcher {
  private timer: NodeJS.Timeout | null = null;
  private readonly db: BlackboardDB;
  private readonly callbacks: WatcherCallbacks;
  private readonly tickMs: number;

  constructor(db: BlackboardDB, callbacks: WatcherCallbacks, tickMs = 5000) {
    this.db = db;
    this.callbacks = callbacks;
    this.tickMs = tickMs;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick();
    }, this.tickMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  tick(nowMs = Date.now()): void {
    const runningJobs = this.db.listRunningJobs();
    for (const job of runningJobs) {
      this.inspectJob(job, nowMs);
    }
  }

  inspectJob(job: Job, nowMs = Date.now()): Job {
    if (job.status !== 'running') return job;

    const checkedAt = new Date(nowMs).toISOString();
    const { chunk, tail, nextOffset } = readIncrementalLog(job.logPath, job.lastLogOffset);

    // 1. Check error patterns in newly written log chunk.
    for (const pat of job.errorPatterns) {
      if (pat && chunk.includes(pat)) {
        const failed = this.db.updateJobRaw(job.id, {
          status: 'failed',
          matchedError: `Matched pattern: ${pat}`,
          lastLogTail: tail || job.lastLogTail,
          lastLogOffset: nextOffset,
          lastCheckedAt: checkedAt,
          endedAt: nowIso(),
        })!;
        this.callbacks.onJobUpdated?.(failed);
        this.callbacks.onJobTerminal(failed, 'failed');
        return failed;
      }
    }

    // 2. Check done marker file.
    if (job.doneMarker && fs.existsSync(job.doneMarker)) {
      const completed = this.db.updateJobRaw(job.id, {
        status: 'completed',
        lastLogTail: tail || job.lastLogTail,
        lastLogOffset: nextOffset,
        lastCheckedAt: checkedAt,
        endedAt: nowIso(),
      })!;
      this.callbacks.onJobUpdated?.(completed);
      this.callbacks.onJobTerminal(completed, 'completed');
      return completed;
    }

    // 3. Check PID liveness.
    if (job.pid !== null && job.pid > 0 && !isPidAlive(job.pid)) {
      const doneOk = job.doneMarker ? fs.existsSync(job.doneMarker) : true;
      const terminalStatus = doneOk ? 'completed' : 'failed';
      const updated = this.db.updateJobRaw(job.id, {
        status: terminalStatus,
        matchedError: doneOk ? null : `Process ${job.pid} exited before doneMarker appeared`,
        lastLogTail: tail || job.lastLogTail,
        lastLogOffset: nextOffset,
        lastCheckedAt: checkedAt,
        endedAt: nowIso(),
      })!;
      this.callbacks.onJobUpdated?.(updated);
      this.callbacks.onJobTerminal(updated, terminalStatus);
      return updated;
    }

    // 4. Check max runtime timeout.
    const startedMs = Date.parse(job.startedAt);
    if (!Number.isNaN(startedMs) && (nowMs - startedMs) / 1000 >= job.maxRuntimeSec) {
      const timedOut = this.db.updateJobRaw(job.id, {
        status: 'timed_out',
        matchedError: `Exceeded maxRuntimeSec (${job.maxRuntimeSec}s)`,
        lastLogTail: tail || job.lastLogTail,
        lastLogOffset: nextOffset,
        lastCheckedAt: checkedAt,
        endedAt: nowIso(),
      })!;
      this.callbacks.onJobUpdated?.(timedOut);
      this.callbacks.onJobTerminal(timedOut, 'timed_out');
      return timedOut;
    }

    // 5. Periodic progress report check.
    let lastReportedAt = job.lastReportedAt;
    const lastReportMs = lastReportedAt ? Date.parse(lastReportedAt) : startedMs;
    const shouldReport =
      job.reportIntervalSec > 0 &&
      !Number.isNaN(lastReportMs) &&
      (nowMs - lastReportMs) / 1000 >= job.reportIntervalSec;

    if (shouldReport) {
      lastReportedAt = checkedAt;
    }

    const refreshed = this.db.updateJobRaw(job.id, {
      lastLogTail: tail || job.lastLogTail,
      lastLogOffset: nextOffset,
      lastCheckedAt: checkedAt,
      lastReportedAt,
    })!;
    this.callbacks.onJobUpdated?.(refreshed);
    if (shouldReport) {
      this.callbacks.onJobProgressReport?.(refreshed);
    }
    return refreshed;
  }
}
