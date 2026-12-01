import { BlackboardDB } from './db.js';
import { CodexDriver } from './drivers/codex.js';
import { DroidDriver } from './drivers/droid.js';
import { MockDriver } from './drivers/mock.js';
import { startBlackboardHttpServer } from './http.js';
import { syncProjectMirror } from './mirror.js';
import { BlackboardEngine } from './router.js';
import { JobWatcher } from './watcher.js';
import type { HarnessDriver } from './drivers/types.js';

export interface AppRuntime {
  db: BlackboardDB;
  engine: BlackboardEngine;
  watcher: JobWatcher;
  port: number;
  close: () => Promise<void>;
}

export async function startBlackboardApp(opts?: {
  homeDir?: string;
  defaultWorkspaceDir?: string;
  port?: number;
  drivers?: HarnessDriver[];
  watcherTickMs?: number;
  webDistDir?: string;
}): Promise<AppRuntime> {
  const db = new BlackboardDB(opts?.homeDir);

  let engineRef!: BlackboardEngine;
  let httpHandle: Awaited<ReturnType<typeof startBlackboardHttpServer>>;
  try {
    db.acquireRuntimeLock();
    const project = db.ensureDefaultProject(opts?.defaultWorkspaceDir ?? process.cwd());
    syncProjectMirror(db, project.id);
    httpHandle = await startBlackboardHttpServer({
      db, getEngine: () => engineRef, port: opts?.port, webDistDir: opts?.webDistDir,
    });
  } catch (err) {
    db.close();
    throw err;
  }

  const drivers = opts?.drivers ?? [new DroidDriver(), new CodexDriver(), new MockDriver()];
  engineRef = new BlackboardEngine({
    db,
    drivers,
    getPort: () => httpHandle.port,
    broadcast: httpHandle.broadcast,
  });

  const watcher = new JobWatcher(
    db,
    {
      onJobTerminal: (job, reason) => engineRef.handleJobTerminal(job, reason),
      onJobProgressReport: (job) => engineRef.handleJobProgressReport(job),
      onJobUpdated: (job) => httpHandle.broadcast({ type: 'snapshot_invalidated', projectId: job.projectId }),
    },
    opts?.watcherTickMs ?? 5000
  );
  engineRef.recover();
  watcher.start();
  let closed = false;

  return {
    db,
    engine: engineRef,
    watcher,
    port: httpHandle.port,
    close: async () => {
      if (closed) return;
      closed = true;
      engineRef.stop();
      watcher.stop();
      await httpHandle.close();
      db.close();
    },
  };
}

const isDirectEntry =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('index.ts') ||
  process.argv[1]?.endsWith('index.js');

if (isDirectEntry) {
  const runtime = await startBlackboardApp();
  const url = `http://127.0.0.1:${runtime.port}`;
  console.log(`[a2a-blackboard] listening on ${url}`);
  console.log(`[a2a-blackboard] home: ${runtime.db.homeDir}`);
  console.log(`[a2a-blackboard] mcp:  ${url}/mcp`);

  const shutdown = async () => {
    console.log('\n[a2a-blackboard] shutting down...');
    await runtime.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
