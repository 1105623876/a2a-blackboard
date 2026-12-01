import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BlackboardDB } from '../src/server/db.js';
import { buildCodexArgs } from '../src/server/drivers/codex.js';
import { buildDroidArgs, hasDroidMcpServer } from '../src/server/drivers/droid.js';
import { MockDriver } from '../src/server/drivers/mock.js';
import { startBlackboardApp } from '../src/server/index.js';
import {
  BlackboardError,
  createOrUpdateDraftProposal,
  freezeProposal,
  requestAmendment,
  resolveAmendment,
  submitProposalReview,
  updateTaskState,
} from '../src/server/state-machine.js';
import { JobWatcher } from '../src/server/watcher.js';

process.env.BLACKBOARD_DISABLE_NOTIFY = '1';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

test('proposal freeze locks mutations and amendment creates v+1 superseding old version', () => {
  const home = makeTempDir('bb-sm-');
  const workspace = makeTempDir('bb-ws-');
  const db = new BlackboardDB(home);
  try {
    const project = db.createProject({ name: 'SciEvoBench', workspaceDir: workspace });
    const { proposal } = createOrUpdateDraftProposal(db, {
      projectId: project.id,
      title: 'Reranker Experiment',
      hypothesis: 'Cross-encoder improves top-5 recall.',
      body: 'Run eval on SciEvoBench split A.',
      acceptanceCriteria: 'Record Recall@5 and MRR.',
      authorAgentId: 'human',
    });

    submitProposalReview(db, {
      proposalId: proposal.id,
      reviewerAgentId: 'rev-1',
      verdict: 'approve_with_notes',
      summary: 'Looks sound; track latency too.',
      objections: ['Check memory cap on 24GB GPU'],
    });

    const { proposal: frozen, unlockedTasks } = freezeProposal(db, {
      proposalId: proposal.id,
      humanActor: 'human',
    });
    assert.equal(frozen.status, 'frozen');
    assert.equal(unlockedTasks.length, 1);
    assert.equal(unlockedTasks[0].status, 'ready');

    assert.throws(
      () =>
        createOrUpdateDraftProposal(db, {
          proposalId: frozen.id,
          projectId: project.id,
          title: 'Sneaky Edit',
          body: 'Mutated body',
          authorAgentId: 'exec-1',
        }),
      (err: unknown) => err instanceof BlackboardError && err.code === 'FROZEN_PROPOSAL_READONLY'
    );

    const amd = requestAmendment(db, {
      proposalId: frozen.id,
      requestedByAgentId: 'exec-1',
      reason: 'Need batch_size=8 instead of 16 due to VRAM limit',
      proposedDiff: 'Set batch_size=8',
    });
    assert.equal(amd.status, 'pending');

    const { amendment: resolvedAmd, newProposal } = resolveAmendment(db, {
      amendmentId: amd.id,
      approve: true,
      resolutionNote: 'Approved',
    });
    assert.equal(resolvedAmd.status, 'approved');
    assert.ok(newProposal);
    assert.equal(newProposal.version, 2);
    assert.equal(newProposal.status, 'frozen');
    assert.equal(newProposal.parentProposalId, frozen.id);
    assert.equal(db.getProposal(frozen.id)?.status, 'superseded');
    assert.equal(db.getTask(unlockedTasks[0].id)?.proposalId, newProposal.id);
  } finally {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('negative research outcome transitions to awaiting_review and never auto-requeues', () => {
  const home = makeTempDir('bb-neg-');
  const workspace = makeTempDir('bb-ws-');
  const db = new BlackboardDB(home);
  try {
    const project = db.createProject({ name: 'SII', workspaceDir: workspace });
    const task = db.insertTask({
      projectId: project.id,
      title: 'Evaluate Zero-Shot Hypothesis',
      status: 'running',
      createdBy: 'human',
    });

    const { task: updated } = updateTaskState(db, {
      taskId: task.id,
      actor: 'exec-1',
      status: 'running',
      outcome: 'negative',
      summary: 'Recall@5 was 0.00; hypothesis falsified.',
      artifactPaths: ['/tmp/metrics.json'],
    });
    assert.equal(updated.status, 'awaiting_review');
    assert.equal(updated.outcome, 'negative');
  } finally {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('JobWatcher detects error pattern, done_marker, and real child process exit', async () => {
  const home = makeTempDir('bb-watch-');
  const workspace = makeTempDir('bb-ws-');
  const db = new BlackboardDB(home);
  const terminals: Array<{ jobId: string; reason: string }> = [];

  try {
    const project = db.createProject({ name: 'WatcherTest', workspaceDir: workspace });
    const t1 = db.insertTask({ projectId: project.id, title: 'T1', status: 'watching_job', createdBy: 'exec' });
    const t2 = db.insertTask({ projectId: project.id, title: 'T2', status: 'watching_job', createdBy: 'exec' });
    const t3 = db.insertTask({ projectId: project.id, title: 'T3', status: 'watching_job', createdBy: 'exec' });

    const log1 = path.join(workspace, 'job1.log');
    fs.writeFileSync(log1, 'epoch 1 ok\nCUDA out of memory while allocating\n', 'utf8');
    const j1 = db.insertJob({
      projectId: project.id,
      taskId: t1.id,
      registeredByAgentId: 'exec',
      logPath: log1,
    });

    const log2 = path.join(workspace, 'job2.log');
    const done2 = path.join(workspace, 'job2.done');
    fs.writeFileSync(log2, 'epoch 1 ok\n', 'utf8');
    fs.writeFileSync(done2, 'ok', 'utf8');
    const j2 = db.insertJob({
      projectId: project.id,
      taskId: t2.id,
      registeredByAgentId: 'exec',
      logPath: log2,
      doneMarker: done2,
    });

    const log3 = path.join(workspace, 'job3.log');
    fs.writeFileSync(log3, 'running\n', 'utf8');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 60)'], {
      stdio: 'ignore',
    });
    const j3 = db.insertJob({
      projectId: project.id,
      taskId: t3.id,
      registeredByAgentId: 'exec',
      pid: child.pid,
      logPath: log3,
    });

    const watcher = new JobWatcher(db, {
      onJobTerminal: (job, reason) => terminals.push({ jobId: job.id, reason }),
    });

    watcher.inspectJob(j1);
    watcher.inspectJob(j2);
    assert.deepEqual(
      terminals.find((t) => t.jobId === j1.id),
      { jobId: j1.id, reason: 'failed' }
    );
    assert.deepEqual(
      terminals.find((t) => t.jobId === j2.id),
      { jobId: j2.id, reason: 'completed' }
    );

    // Wait for child process to exit, then inspect j3.
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
    watcher.inspectJob(j3);
    assert.deepEqual(
      terminals.find((t) => t.jobId === j3.id),
      { jobId: j3.id, reason: 'completed' }
    );
  } finally {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('E2E mocked workflow via HTTP + Streamable HTTP MCP + Watcher + maxAutoHops + serial queue', async () => {
  const home = makeTempDir('bb-e2e-home-');
  const workspace = makeTempDir('bb-e2e-ws-');
  const mockDriver = new MockDriver();

  const runtime = await startBlackboardApp({
    homeDir: home,
    defaultWorkspaceDir: workspace,
    port: 0,
    drivers: [mockDriver],
    watcherTickMs: 60,
  });

  const baseUrl = `http://127.0.0.1:${runtime.port}`;
  const callTool = async (agentId: string, tool: string, args: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/api/mcp-tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool, args, context: { agentId } }),
    });
    const json = (await res.json()) as { isError?: boolean; data: Record<string, unknown> };
    assert.ok(res.ok && !json.isError, `Tool ${tool} failed: ${JSON.stringify(json)}`);
    return { ok: res.ok, ...json };
  };

  try {
    const project = runtime.db.listProjects()[0];
    // Configure both agents to use 'mock' harness for zero-token E2E.
    const reviewer = runtime.db.findAgentByRole(project.id, 'reviewer')!;
    const executor = runtime.db.findAgentByRole(project.id, 'executor')!;
    runtime.db.updateAgent(reviewer.id, { harness: 'mock' });
    runtime.db.updateAgent(executor.id, { harness: 'mock' });

    // Verify Streamable HTTP MCP endpoint works with an actual MCP client.
    const mcpClient = new Client({ name: 'test-client', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`${baseUrl}/mcp?agent=${encodeURIComponent(reviewer.id)}`)
    );
    await mcpClient.connect(transport);
    const briefRes = await mcpClient.callTool({ name: 'bb_get_brief', arguments: {} });
    const briefText = (briefRes.content as Array<{ text: string }>)[0]?.text ?? '';
    assert.ok(briefText.includes(workspace));
    await mcpClient.close();

    // Script MockDriver behavior per trigger event.
    const jobLog = path.join(workspace, 'exp.log');
    const doneFile = path.join(workspace, 'exp.done');
    fs.writeFileSync(jobLog, 'started\n', 'utf8');

    let activeOverlap = 0;
    let maxOverlap = 0;

    mockDriver.setHandler(async (req) => {
      if (req.agent.id === reviewer.id) {
        activeOverlap += 1;
        maxOverlap = Math.max(maxOverlap, activeOverlap);
        await new Promise((r) => setTimeout(r, 20));
        activeOverlap -= 1;
      }

      if (req.triggerEvent === 'proposal.review_requested') {
        const propId = runtime.db.listProposals(project.id)[0].id;
        await callTool(req.agent.id, 'bb_submit_review', {
          proposal_id: propId,
          verdict: 'approve_with_notes',
          summary: 'Mock Claude reviewed and added task.',
          objections: ['Verify seed determinism'],
          proposed_tasks: [
            {
              title: 'Run SciEvoBench baseline',
              description: 'Launch baseline script and register watcher job.',
              acceptance_criteria: 'metrics.json exists',
            },
          ],
        });
        return {
          success: true,
          nativeSessionId: 'mock_rev_sess_1',
          outputSummary: 'Review submitted',
          exitCode: 0,
        };
      }

      if (req.triggerEvent === 'proposal.frozen') {
        const task = runtime.db.listTasks(project.id)[0];
        await callTool(req.agent.id, 'bb_register_job', {
          task_id: task.id,
          log_path: jobLog,
          done_marker: doneFile,
        });
        return {
          success: true,
          nativeSessionId: 'mock_exec_sess_1',
          outputSummary: 'Registered job and went to sleep',
          exitCode: 0,
        };
      }

      if (req.triggerEvent === 'task.awaiting_review') {
        const task = runtime.db.listTasks(project.id)[0];
        await callTool(req.agent.id, 'bb_post_message', {
          kind: 'review',
          task_id: task.id,
          outcome: 'negative',
          summary: 'Independent post-run review complete (negative result confirmed).',
          artifact_paths: [jobLog],
        });
        return {
          success: true,
          nativeSessionId: req.agent.nativeSessionId,
          outputSummary: 'Final review done; waiting human.',
          exitCode: 0,
        };
      }

      return {
        success: true,
        nativeSessionId: req.agent.nativeSessionId ?? 'mock_other',
        outputSummary: 'ok',
        exitCode: 0,
      };
    });

    // 1. Create proposal & auto-wake reviewer.
    const propRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Test SciEvoBench Hypothesis',
        hypothesis: 'Method X improves F1',
        body: 'Evaluate Method X',
        acceptanceCriteria: 'Log produced',
        requestReviewFrom: reviewer.id,
      }),
    });
    assert.equal(propRes.status, 201);
    const { proposal } = (await propRes.json()) as { proposal: { id: string } };

    await waitFor(() => runtime.db.getProposal(proposal.id)?.status === 'pending_approval' &&
      runtime.db.getAgent(reviewer.id)?.status === 'sleeping');
    assert.equal(runtime.db.getAgent(reviewer.id)?.nativeSessionId, 'mock_rev_sess_1');

    // 2. Human freezes proposal -> auto-wakes executor -> registers job -> sleeps.
    const freezeRes = await fetch(`${baseUrl}/api/proposals/${proposal.id}/freeze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wakeExecutor: true }),
    });
    assert.equal(freezeRes.status, 200);

    await waitFor(() => runtime.db.listJobs(project.id).length === 1);
    await waitFor(() => runtime.db.getAgent(executor.id)?.status === 'watching_job');

    // 3. Job completes via done_marker -> Watcher moves task to awaiting_review -> wakes reviewer -> stops.
    fs.writeFileSync(doneFile, 'finished\n', 'utf8');
    await waitFor(() =>
      runtime.db
        .listMessages(project.id)
        .some((m) => m.kind === 'review' && m.outcome === 'negative')
    );

    // 4. Verify serial queue lock & maxAutoHops circuit breaker.
    await Promise.all([
      runtime.engine.wakeAgent({
        projectId: project.id,
        agentId: reviewer.id,
        triggerEvent: 'concurrent.1',
        instruction: 'one',
        hopCount: 0,
      }),
      runtime.engine.wakeAgent({
        projectId: project.id,
        agentId: reviewer.id,
        triggerEvent: 'concurrent.2',
        instruction: 'two',
        hopCount: 0,
      }),
    ]);
    assert.equal(maxOverlap, 1);

    await runtime.engine.wakeAgent({
      projectId: project.id,
      agentId: reviewer.id,
      triggerEvent: 'runaway.loop',
      instruction: 'should stop',
      hopCount: 3, // > maxAutoHops (2)
    });
    assert.equal(runtime.db.getAgent(reviewer.id)?.status, 'waiting_human');
    assert.ok(
      runtime.db.listHumanRequests(project.id).some((h) => h.topic.includes('hop limit reached'))
    );

    // 5. Verify chalkboard write-freely (auto-derived title), complete proposal, and erase/restore message.
    const freePropRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.id,
        body: '# Chalkboard Quick Idea\nRun lightweight ablation on SII.',
      }),
    });
    assert.equal(freePropRes.status, 201);
    const freePropJson = (await freePropRes.json()) as { proposal: { id: string; title: string } };
    assert.equal(freePropJson.proposal.title, 'Chalkboard Quick Idea');

    const completeRes = await fetch(`${baseUrl}/api/proposals/${proposal.id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(completeRes.status, 200);
    assert.equal(runtime.db.getProposal(proposal.id)?.status, 'completed');

    const firstMsg = runtime.db.listMessages(project.id)[0];
    assert.ok(firstMsg);
    const eraseMsgRes = await fetch(`${baseUrl}/api/messages/${firstMsg.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolved: true }),
    });
    assert.equal(eraseMsgRes.status, 200);
    assert.equal(runtime.db.listMessages(project.id).find((m) => m.id === firstMsg.id)?.resolved, true);

    // 6. Verify PATCH /api/agents/:id persists model, reasoningEffort, and systemPrompt.
    const patchRes = await fetch(`${baseUrl}/api/agents/${executor.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-6.2-astra',
        reasoningEffort: 'max',
        systemPrompt: 'Follow frozen protocol strictly.',
      }),
    });
    assert.equal(patchRes.status, 200);
    const updatedExec = runtime.db.getAgent(executor.id)!;
    assert.equal(updatedExec.model, 'gpt-6.2-astra');
    assert.equal(updatedExec.reasoningEffort, 'max');
    assert.equal(updatedExec.systemPrompt, 'Follow frozen protocol strictly.');
  } finally {
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('legacy SQLite DB migrates reasoning_effort and default seeded agents use expected profiles', () => {
  const home = makeTempDir('bb-mig-');
  const workspace = makeTempDir('bb-mig-ws-');
  try {
    const rawDb = new DatabaseSync(path.join(home, 'blackboard.db'));
    rawDb.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        goal TEXT NOT NULL DEFAULT '',
        workspace_dir TEXT NOT NULL,
        mirror_in_workspace INTEGER NOT NULL DEFAULT 0,
        stage TEXT NOT NULL DEFAULT 'exploring',
        max_auto_hops INTEGER NOT NULL DEFAULT 2,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        permission_mode TEXT NOT NULL DEFAULT '',
        extra_args_json TEXT NOT NULL DEFAULT '[]',
        system_prompt TEXT NOT NULL DEFAULT '',
        native_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'sleeping',
        last_error TEXT,
        last_run_id TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    rawDb.close();

    const db = new BlackboardDB(home);
    const cols = db.db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === 'reasoning_effort'));

    const project = db.ensureDefaultProject(workspace);
    const reviewer = db.findAgentByRole(project.id, 'reviewer')!;
    const executor = db.findAgentByRole(project.id, 'executor')!;
    assert.equal(reviewer.model, 'claude-opus-5-5');
    assert.equal(reviewer.reasoningEffort, 'high');
    assert.equal(reviewer.permissionMode, 'medium');
    assert.equal(executor.model, '');
    assert.equal(executor.reasoningEffort, 'high');
    assert.equal(executor.permissionMode, 'approve-for-me');
    db.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('buildDroidArgs and buildCodexArgs inject model, reasoningEffort, and systemPrompt cleanly', () => {
  const baseReq = {
    runId: 'run_1',
    projectId: 'proj_1',
    triggerEvent: 'test',
    workspaceDir: '/tmp/ws',
    prompt: 'hello',
    mcpHttpUrl: 'http://127.0.0.1:4310/mcp',
    mcpStdioEntryPath: '/tmp/mcp-stdio.js',
    serverPort: 4310,
    logPath: '/tmp/run.jsonl',
  };

  const droidFresh = buildDroidArgs({
    ...baseReq,
    agent: {
      id: 'rev',
      projectId: 'proj_1',
      name: 'Reviewer',
      role: 'reviewer',
      harness: 'droid',
      model: 'claude-opus-5-5',
      reasoningEffort: 'high',
      permissionMode: 'medium',
      extraArgs: [],
      systemPrompt: 'Independent reviewer',
      nativeSessionId: null,
      status: 'sleeping',
      lastError: null,
      lastRunId: null,
      updatedAt: '',
    },
  });
  assert.deepEqual(droidFresh, [
    'exec',
    '--cwd',
    '/tmp/ws',
    '-o',
    'stream-json',
    '--auto',
    'medium',
    '-m',
    'claude-opus-5-5',
    '-r',
    'high',
    '--append-system-prompt',
    'Independent reviewer',
  ]);

  const droidResume = buildDroidArgs({
    ...baseReq,
    agent: {
      id: 'rev',
      projectId: 'proj_1',
      name: 'Reviewer',
      role: 'reviewer',
      harness: 'droid',
      model: 'claude-opus-5-5',
      reasoningEffort: 'high',
      permissionMode: 'medium',
      extraArgs: [],
      systemPrompt: 'Independent reviewer',
      nativeSessionId: 'sess_abc',
      status: 'sleeping',
      lastError: null,
      lastRunId: null,
      updatedAt: '',
    },
  });
  assert.ok(droidResume.includes('-s'));
  assert.ok(droidResume.includes('sess_abc'));
  assert.ok(!droidResume.includes('--append-system-prompt'));

  const codexFresh = buildCodexArgs({
    ...baseReq,
    agent: {
      id: 'exec',
      projectId: 'proj_1',
      name: 'Executor',
      role: 'executor',
      harness: 'codex',
      model: '',
      reasoningEffort: 'high',
      permissionMode: 'approve-for-me',
      extraArgs: [],
      systemPrompt: 'Strict research executor',
      nativeSessionId: null,
      status: 'sleeping',
      lastError: null,
      lastRunId: null,
      updatedAt: '',
    },
  });
  assert.ok(codexFresh.includes('--approve-for-me'));
  assert.ok(!codexFresh.includes('-m'));
  assert.ok(codexFresh.includes('model_reasoning_effort="high"'));
  assert.ok(codexFresh.includes('developer_instructions="Strict research executor"'));
  assert.ok(!codexFresh.includes('resume'));

  const codexResumeAstra = buildCodexArgs({
    ...baseReq,
    agent: {
      id: 'exec',
      projectId: 'proj_1',
      name: 'Executor',
      role: 'executor',
      harness: 'codex',
      model: 'gpt-6.2-astra',
      reasoningEffort: 'max',
      permissionMode: 'approve-for-me',
      extraArgs: [],
      systemPrompt: 'Strict research executor',
      nativeSessionId: 'thr_xyz',
      status: 'sleeping',
      lastError: null,
      lastRunId: null,
      updatedAt: '',
    },
  });
  assert.ok(codexResumeAstra.includes('-m'));
  assert.ok(codexResumeAstra.includes('gpt-6.2-astra'));
  assert.ok(codexResumeAstra.includes('model_reasoning_effort="max"'));
  assert.ok(codexResumeAstra.includes('developer_instructions="Strict research executor"'));
  assert.ok(codexResumeAstra.includes('resume'));
  assert.ok(codexResumeAstra.includes('thr_xyz'));

  const droidWithMcp = buildDroidArgs(
    {
      ...baseReq,
      agent: {
        id: 'rev',
        projectId: 'proj_1',
        name: 'Reviewer',
        role: 'reviewer',
        harness: 'droid',
        model: 'claude-opus-5-5',
        reasoningEffort: 'high',
        permissionMode: 'medium',
        extraArgs: [],
        systemPrompt: '',
        nativeSessionId: null,
        status: 'sleeping',
        lastError: null,
        lastRunId: null,
        updatedAt: '',
      },
    },
    { addBlackboardMcp: true }
  );
  const addToolsIdx = droidWithMcp.indexOf('--add-tools');
  assert.notEqual(addToolsIdx, -1);
  assert.equal(droidWithMcp[addToolsIdx + 1], 'MCP:blackboard');

  const droidWithCustomSelector = buildDroidArgs(
    {
      ...baseReq,
      agent: {
        id: 'rev',
        projectId: 'proj_1',
        name: 'Reviewer',
        role: 'reviewer',
        harness: 'droid',
        model: 'claude-opus-5-5',
        reasoningEffort: 'high',
        permissionMode: 'medium',
        extraArgs: ['--only-tools', 'Read,Grep'],
        systemPrompt: '',
        nativeSessionId: null,
        status: 'sleeping',
        lastError: null,
        lastRunId: null,
        updatedAt: '',
      },
    },
    { addBlackboardMcp: true }
  );
  assert.ok(!droidWithCustomSelector.includes('--add-tools'));

  const factoryDir = makeTempDir('bb-factory-mcp-');
  try {
    assert.equal(hasDroidMcpServer('blackboard', factoryDir), false);
    fs.writeFileSync(
      path.join(factoryDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { blackboard: { type: 'stdio', command: 'node' } } }),
      'utf8'
    );
    assert.equal(hasDroidMcpServer('blackboard', factoryDir), true);
    fs.writeFileSync(
      path.join(factoryDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { blackboard: { type: 'stdio', disabled: true } } }),
      'utf8'
    );
    assert.equal(hasDroidMcpServer('blackboard', factoryDir), false);
  } finally {
    fs.rmSync(factoryDir, { recursive: true, force: true });
  }
});
