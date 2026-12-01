import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startBlackboardApp } from '../src/server/index.js';
import { MockDriver } from '../src/server/drivers/mock.js';
import { executeBlackboardTool } from '../src/server/mcp.js';

process.env.BLACKBOARD_DISABLE_NOTIFY = '1';

async function waitUntil(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert(Date.now() < deadline, 'timed out waiting for mock workflow');
    await delay(10);
  }
}

async function board(t: TestContext) {
  const home = mkdtempSync(path.join(tmpdir(), 'bb-handoffs-'));
  const mock = new MockDriver();
  const options = { homeDir: home, defaultWorkspaceDir: home, drivers: [mock], port: 0 };
  const app = await startBlackboardApp(options);
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { db, engine } = app;
  const project = db.listProjects()[0];
  for (const agent of db.listAgents(project.id)) db.updateAgent(agent.id, { harness: 'mock' });
  const reviewer = db.findAgentByRole(project.id, 'reviewer')!;
  const executor = db.findAgentByRole(project.id, 'executor')!;
  function tool(agentId: string, name: string, args: Record<string, unknown>) {
    return executeBlackboardTool(db, engine, name, args, { projectId: project.id, agentId });
  }
  async function post(route: string, body: Record<string, unknown> = {}) {
    return fetch('http://127.0.0.1:' + app.port + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }
  async function propose(title: string) {
    const res = await post('/api/proposals', { projectId: project.id, body: title });
    assert.equal(res.status, 201);
    return (await res.json()).proposal.id as string;
  }
  return { app, db, engine, project, mock, reviewer, executor, post, tool, propose, options };
}

test('completing A cannot release or dispatch the unapproved tasks of B', async t => {
  const { db, project, mock, reviewer, executor, post, tool, propose } = await board(t);
  const a = await propose('A'), b = await propose('B');
  tool(reviewer.id, 'bb_submit_review', { proposal_id: b, summary: 'review', verdict: 'approve_with_notes', proposed_tasks: [{ title: 'B1' }] });
  const pending = db.listTasks(project.id)[0];
  const frozen = await post('/api/proposals/' + a + '/freeze', { wakeExecutor: false });
  const first = (await frozen.json()).unlockedTasks[0];
  await post('/api/tasks/' + first.id + '/update', { status: 'done' });
  assert.equal(db.getTask(pending.id)?.status, 'pending');
  assert.equal((await post('/api/tasks/' + pending.id + '/wake')).status, 409);
  // Also reject a prematurely ready task stored by an older version.
  db.updateTaskRaw(pending.id, { status: 'ready' });
  assert.equal((await post('/api/tasks/' + pending.id + '/wake')).status, 409);
  assert.equal(tool(executor.id, 'bb_register_job', { task_id: pending.id, log_path: '/tmp/unused' }).isError, true);
  assert.equal(db.listJobs(project.id).length, 0);
  assert.equal(mock.calls.length, 0);
});

test('review requests from a running agent inherit the automatic hop budget', async t => {
  const { db, project, mock, reviewer, tool } = await board(t);
  mock.setHandler(async () => {
    assert(mock.calls.length <= 3, 'automatic handoff loop');
    tool(reviewer.id, 'bb_propose', { title: 'followup', body: 'check', request_review_from: reviewer.id });
    return { success: true, nativeSessionId: 'mock', outputSummary: 'review', exitCode: 0 };
  });
  tool('external', 'bb_propose', { title: 'start', body: 'check', request_review_from: reviewer.id });
  await waitUntil(() => db.listHumanRequests(project.id).length > 0);
  assert.deepEqual(mock.calls.map(c => db.getRun(c.runId)?.hopCount), [1, 2]);
  assert.equal(db.getAgent(reviewer.id)?.status, 'waiting_human');
});

test('both HTTP and MCP completion hand off only newly eligible tasks once', async t => {
  const { project, db, mock, executor, reviewer, tool, post, propose } = await board(t);
  const id = await propose('Three steps');
  tool(reviewer.id, 'bb_submit_review', { proposal_id: id, summary: 'review', verdict: 'approve_with_notes', proposed_tasks: [{ title: 'first' }, { title: 'independent' }] });
  const first = db.listTasks(project.id).find(task => task.title === 'first')!;
  const insert = (title: string, dependency: string) => db.insertTask({
    projectId: project.id, proposalId: id, title, createdBy: 'human', dependsOn: [dependency], status: 'pending', assigneeAgentId: executor.id,
  });
  const second = insert('second', first.id);
  const third = insert('third', second.id);
  await post('/api/proposals/' + id + '/freeze', { wakeExecutor: true });
  await waitUntil(() => mock.calls.length === 2);
  assert(mock.calls.every(call => call.triggerEvent === 'proposal.frozen'));
  const complete = () => post('/api/tasks/' + first.id + '/update', { status: 'done' });
  assert.equal((await complete()).status, 200);
  await complete();
  await waitUntil(() => mock.calls.length === 3);
  assert(mock.calls[2].prompt.includes(second.id));
  assert.equal(db.getTask(third.id)?.status, 'pending');
  for (let i = 0; i < 2; i++) {
    assert(!tool(executor.id, 'bb_update_task', { task_id: second.id, status: 'done' }).isError);
  }
  await waitUntil(() => mock.calls.length === 4);
  assert(mock.calls[3].prompt.includes(third.id));
  assert.equal(db.listQueuedWakes().length, 0);
});

test('a human decision reaches the requester once and remains readable in its brief', async t => {
  const { db, project, mock, executor, tool, post } = await board(t);
  const ask = () => {
    tool(executor.id, 'bb_request_human', { topic: 'Which dataset?', options: ['A', 'B'] });
    return db.listHumanRequests(project.id).find(r => r.status === 'open')!;
  };
  const request = ask();
  const url = '/api/human-requests/' + request.id + '/resolve';
  const answers = await Promise.all([post(url, { resolution: 'B' }), post(url, { resolution: 'B' })]);
  assert(answers.every(r => r.ok));
  await waitUntil(() => mock.calls.length === 1);
  assert.equal(mock.calls[0].triggerEvent, 'human.decision');
  assert(mock.calls[0].prompt.includes('Which dataset?'));
  assert(mock.calls[0].prompt.includes('B'));
  assert.equal((await post(url, { resolution: 'A' })).status, 409);
  const brief = tool(executor.id, 'bb_get_brief', {}).data as { recentDecisions: {id: string; resolution: string}[] };
  assert(brief.recentDecisions.some(d => d.id === request.id && d.resolution === 'B'));
  const ack = ask();
  await post('/api/human-requests/' + ack.id + '/resolve', { resolution: '已处理', resume: false });
  assert.equal(mock.calls.length, 1);
});

test('restart interrupts an in-flight run and recovers accepted wakes in order, exactly once', async t => {
  const { app, db, engine, mock, executor, project, options } = await board(t);
  const activeTask = db.insertTask({ projectId: project.id, title: 'in progress', createdBy: 'human', status: 'running', assigneeAgentId: executor.id });
  let finish!: () => void;
  mock.setHandler(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { success: true, nativeSessionId: 'original', outputSummary: '', exitCode: 0 };
  });
  const wake = (instruction: string) => engine.wakeAgent({
    projectId: project.id, agentId: executor.id, triggerEvent: 'human.manual_wake', instruction,
  });
  const first = wake('already started');
  await waitUntil(() => mock.calls.length === 1);
  const second = wake('queued two');
  const third = wake('queued three');
  assert.equal(db.listQueuedWakes().length, 2);
  await assert.rejects(startBlackboardApp(options), /已有服务运行/);
  assert.equal(db.getRun(mock.calls[0].runId)?.status, 'running');
  await app.close();
  const recoveredMock = new MockDriver();
  const recovered = await startBlackboardApp({ ...options, drivers: [recoveredMock] });
  try {
    await waitUntil(() => recoveredMock.calls.length === 2 && recovered.db.getAgent(executor.id)?.status === 'sleeping');
    assert.deepEqual(recoveredMock.calls.map(c => c.prompt.split('Task Instruction:\n')[1]), ['queued two', 'queued three']);
    assert.equal(recovered.db.getTask(activeTask.id)?.status, 'blocked');
    const interrupted = recovered.db.getRun(mock.calls[0].runId)!;
    assert.equal(interrupted.status, 'aborted');
    assert(interrupted.endedAt);
    assert.equal(recovered.db.listQueuedWakes().length, 0);
    assert.equal(recovered.db.listRuns(project.id).length, 3);
    finish();
    await Promise.all([first, second, third]);
  } finally {
    await recovered.close();
  }
  const again = await startBlackboardApp({ ...options, drivers: [recoveredMock] });
  await again.close();
  assert.equal(recoveredMock.calls.length, 2);
});

test('a killed process releases ownership and an accepted wake survives without replaying its predecessor', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'bb-crash-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-'], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, BB_TEST_DIR: home },
    input: `
      import { startBlackboardApp } from './src/server/index.ts';
      import { MockDriver } from './src/server/drivers/mock.ts';
      const mock = new MockDriver(() => new Promise(() => {}));
      const app = await startBlackboardApp({ homeDir: process.env.BB_TEST_DIR,
        defaultWorkspaceDir: process.env.BB_TEST_DIR, port: 0, drivers: [mock] });
      const project = app.db.listProjects()[0];
      const agent = app.db.findAgentByRole(project.id, 'executor');
      app.db.updateAgent(agent.id, { harness: 'mock' });
      for (const instruction of ['in flight', 'queued']) {
        const res = await fetch('http://127.0.0.1:' + app.port + '/api/agents/' + agent.id + '/wake', {
          method: 'POST', body: JSON.stringify({ instruction })
        });
        if (res.status !== 202) process.exit(1);
      }
      if (mock.calls.length !== 1) process.exit(1);
      process.kill(process.pid, 'SIGKILL');
    `,
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const mock = new MockDriver();
  const recovered = await startBlackboardApp({ homeDir: home, defaultWorkspaceDir: home, port: 0, drivers: [mock] });
  try {
    const project = recovered.db.listProjects()[0];
    await waitUntil(() => recovered.db.listRuns(project.id).some(r => r.status === 'succeeded'));
    assert.deepEqual(mock.calls.map(c => c.prompt.split('Task Instruction:\n')[1]), ['queued']);
    assert.equal(recovered.db.listRuns(project.id).find(r => r.promptSummary === 'in flight')?.status, 'aborted');
  } finally { await recovered.close(); }
});

test('Watcher preserves the registering turn’s hop count across a delayed handoff', async t => {
  const { app, db, project, executor, engine, tool, mock, options } = await board(t);
  const task = db.insertTask({ projectId: project.id, title: 'delayed job', createdBy: 'human' });
  mock.setHandler(async () => {
    assert(!tool(executor.id, 'bb_register_job', {
      task_id: task.id, log_path: path.join(options.homeDir, 'job.log'), done_marker: path.join(options.homeDir, 'blackboard.db'),
    }).isError);
    return { success: true, nativeSessionId: 'mock', outputSummary: '', exitCode: 0 };
  });
  await engine.wakeAgent({ projectId: project.id, agentId: executor.id, triggerEvent: 'test-job', instruction: 'register', hopCount: 2 });
  const job = db.listJobs(project.id)[0];
  assert.equal(job.originHopCount, 2);
  app.watcher.inspectJob(job);
  await waitUntil(() => db.listHumanRequests(project.id).length === 1);
  assert.equal(mock.calls.length, 1);
  assert.equal(db.listHumanRequests(project.id)[0].taskId, task.id);
});
