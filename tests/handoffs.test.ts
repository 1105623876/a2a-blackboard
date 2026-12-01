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
  function review(id: string, tasks: {title: string; depends_on?: string[]}[]) {
    return tool(reviewer.id, 'bb_submit_review', {
      proposal_id: id, summary: 'review', verdict: 'approve_with_notes', proposed_tasks: tasks,
    });
  }
  return { app, db, engine, project, mock, reviewer, executor, post, tool, propose, review, options };
}

test('only the human update endpoint can release negative or inconclusive results', async t => {
  const { project, db, mock, reviewer, executor, tool, post, propose, review } = await board(t);
  for (const outcome of ['negative', 'inconclusive']) {
    const id = await propose(outcome);
    assert(!review(id, [{ title: 'T1 study' }, { title: 'T2 analyze', depends_on: ['T1'] }]).isError);
    await post('/api/proposals/' + id + '/freeze', { wakeExecutor: false });
    const [parent, child] = db.listTasks(project.id).filter(task => task.proposalId === id);
    const update = (args: Record<string, unknown>) => tool(reviewer.id, 'bb_update_task', { task_id: parent.id, ...args });
    assert(update({ status: 'done', outcome }).isError);
    assert(!tool(executor.id, 'bb_update_task', {task_id: parent.id, status: 'awaiting_review', outcome}).isError);
    await waitUntil(() => db.getAgent(reviewer.id)?.status === 'sleeping' && mock.calls.some(c => c.prompt.includes(parent.id)));
    for (const args of [{ status: 'done' }, { status: 'done', agent_id: 'human' }, { status: 'awaiting_review', outcome: 'positive' }]) {
      assert(update(args).isError);
    }
    assert.equal(db.getTask(parent.id)?.status, 'awaiting_review');
    assert.equal(db.getTask(child.id)?.status, 'pending');
    assert(!mock.calls.some(c => c.prompt.includes(child.id)));
    assert((await post('/api/tasks/' + parent.id + '/update', { status: 'done' })).ok);
    await waitUntil(() => mock.calls.some(c => c.prompt.includes(child.id)));
    assert.equal(db.getTask(parent.id)?.outcome, outcome);
  }
});

test('a task prefix in this batch wins over an archived exact title', async t => {
  const { project, db, mock, post, propose, review } = await board(t);
  const old = await propose('Old plan');
  assert(!review(old, [{ title: 'T1' }]).isError);
  await post('/api/proposals/' + old + '/freeze', { wakeExecutor: false });
  const historical = db.listTasks(project.id)[0];
  await post('/api/tasks/' + historical.id + '/update', { status: 'done' });
  await post('/api/proposals/' + old + '/complete');
  const id = await propose('New plan');
  assert(!review(id, [{ title: 'T1 Gather data' }, { title: 'T2 Analyze', depends_on: ['T1'] }]).isError);
  await post('/api/proposals/' + id + '/freeze');
  const [first, second] = db.listTasks(project.id).filter(task => task.proposalId === id);
  assert.deepEqual(second.dependsOn, [first.id]);
  assert.equal(second.status, 'pending');
  await waitUntil(() => mock.calls.length > 0);
  assert.equal(mock.calls.length, 1);
  assert(mock.calls[0].prompt.includes(first.id));
});

test('archiving suppresses queued reviews and late Watcher handoffs while retaining job results', async t => {
  const { app, project, db, engine, mock, executor, reviewer, tool, post, propose, options } = await board(t);
  const id = await propose('Archive during work');
  const res = await post('/api/proposals/' + id + '/freeze', { wakeExecutor: false });
  const task = (await res.json()).unlockedTasks[0];
  const log = path.join(options.homeDir, 'job.log');
  assert(!tool(executor.id, 'bb_register_job', {
    task_id: task.id, log_path: log, done_marker: path.join(options.homeDir, 'blackboard.db'),
  }).isError);
  // Hold a review in the reviewer's queue until the human has archived the proposal.
  let release!: () => void;
  mock.setHandler(async req => {
    if (req.triggerEvent === 'human.manual_wake') await new Promise<void>(resolve => { release = resolve; });
    return { success: true, nativeSessionId: 'review', outputSummary: '', exitCode: 0 };
  });
  const active = engine.wakeAgent({ agentId: reviewer.id, projectId: project.id, triggerEvent: 'human.manual_wake', instruction: 'hold' });
  await waitUntil(() => mock.calls.length === 1);
  const queued = engine.wakeAgent({ agentId: reviewer.id, projectId: project.id, triggerEvent: 'task.awaiting_review', entityKind: 'task', entityId: task.id, instruction: 'review' });
  assert((await post('/api/proposals/' + id + '/complete')).ok);
  const stage = db.getProject(project.id)?.stage;
  const job = app.watcher.inspectJob(db.listJobs(project.id)[0]);
  assert.equal(job.status, 'completed');
  assert(db.getTask(task.id)?.artifactPaths.includes(log));
  assert.equal(db.getProject(project.id)?.stage, stage);
  assert.equal(db.listQueuedWakes().length, 1);
  release();
  await Promise.all([active, queued]);
  assert.equal(mock.calls.length, 1);
  assert.equal(db.listQueuedWakes().length, 0);
});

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

test('bb_submit_review resolves title/prefix depends_on refs and unlocks T1 -> T2 -> T3 sequentially', async t => {
  const { project, db, mock, reviewer, executor, tool, post, propose } = await board(t);
  const propId = await propose('Three-step workflow');
  const reviewRes = tool(reviewer.id, 'bb_submit_review', {
    proposal_id: propId,
    summary: 'Three sequential tasks',
    verdict: 'approve_with_notes',
    proposed_tasks: [
      { title: 'T1 Prepare comparison set' },
      { title: 'T2 Summarize metrics', depends_on: ['T1 Prepare comparison set'] },
      { title: 'T3 Publish findings', depends_on: ['T2'] },
    ],
  });
  assert.equal(Boolean(reviewRes.isError), false);

  const tasks = db.listTasks(project.id);
  const t1 = tasks.find(task => task.title.startsWith('T1'))!;
  const t2 = tasks.find(task => task.title.startsWith('T2'))!;
  const t3 = tasks.find(task => task.title.startsWith('T3'))!;
  assert.deepEqual(t1.dependsOn, []);
  assert.deepEqual(t2.dependsOn, [t1.id]);
  assert.deepEqual(t3.dependsOn, [t2.id]);

  await post('/api/proposals/' + propId + '/freeze', { wakeExecutor: true });
  await waitUntil(() => mock.calls.length === 1);
  assert(mock.calls[0].prompt.includes(t1.id));
  assert.equal(db.getTask(t2.id)?.status, 'pending');
  assert.equal(db.getTask(t3.id)?.status, 'pending');

  assert(!tool(executor.id, 'bb_update_task', { task_id: t1.id, status: 'done' }).isError);
  await waitUntil(() => mock.calls.length === 2);
  assert(mock.calls[1].prompt.includes(t2.id));
  assert.equal(db.getTask(t3.id)?.status, 'pending');

  assert(!tool(executor.id, 'bb_update_task', { task_id: t2.id, status: 'done' }).isError);
  await waitUntil(() => mock.calls.length === 3);
  assert(mock.calls[2].prompt.includes(t3.id));
});

test('recoverInterruptedRuns repairs legacy title-based dependsOn references into task IDs', async t => {
  const { project, db, propose } = await board(t);
  const propId = await propose('Repair legacy task deps');
  const t1 = db.insertTask({ projectId: project.id, proposalId: propId, title: 'T1 First step', createdBy: 'reviewer' });
  const t2 = db.insertTask({
    projectId: project.id,
    proposalId: propId,
    title: 'T2 Second step',
    dependsOn: ['T1 First step'],
    createdBy: 'reviewer',
  });
  const t3 = db.insertTask({
    projectId: project.id,
    proposalId: propId,
    title: 'T3 Third step',
    dependsOn: ['T2'],
    createdBy: 'reviewer',
  });

  db.recoverInterruptedRuns();

  assert.deepEqual(db.getTask(t2.id)?.dependsOn, [t1.id]);
  assert.deepEqual(db.getTask(t3.id)?.dependsOn, [t2.id]);
});

test('invalid dependency graphs fail before saving the review or freezing legacy tasks', async t => {
  const { project, db, mock, post, propose, review } = await board(t);
  const id = await propose('Validate before freeze');
  const cases = [
    [{ title: 'A1 one', depends_on: ['A2'] }, { title: 'A2 two', depends_on: ['A1'] }],
    [{ title: 'B1 typo', depends_on: ['B9'] }],
    [{ title: 'C1 self', depends_on: ['C1'] }],
    [{ title: 'D1 first' }, { title: 'D1 second' }, { title: 'D2 ambiguous', depends_on: ['D1'] }],
    [{ title: 'E1 gather' }, { title: 'E2 typo', depends_on: ['E1 wrong title'] }],
  ];
  for (const tasks of cases) {
    const result = review(id, tasks);
    assert(result.isError);
    assert.match(JSON.stringify(result.data), /VALIDATION_ERROR/);
    assert(JSON.stringify(result.data).includes(tasks.at(-1)!.title));
    assert.equal(db.listTasks(project.id).length, 0);
    assert.equal(db.getProposal(id)?.status, 'draft');
  }
  assert(!review(id, [{ title: 'Valid retry' }]).isError);
  db.insertTask({ projectId: project.id, proposalId: id, title: 'Legacy typo', dependsOn: ['missing'], createdBy: 'reviewer' });
  const frozen = await post('/api/proposals/' + id + '/freeze');
  assert.equal(frozen.status, 409);
  assert.match((await frozen.json()).error, /Legacy typo.*missing/);
  assert.equal(db.getProposal(id)?.status, 'pending_approval');
  const invalidTask = await post('/api/tasks', { projectId: project.id, title: 'Standalone', dependsOn: ['missing'] });
  assert.equal(invalidTask.status, 409);
  assert.equal(mock.calls.length, 0);
});

test('restart restores eligible legacy work once and respects a freeze without dispatch', async t => {
  const { app, project, db, mock, post, propose, review, options } = await board(t);
  const prepare = async (title: string) => {
    const id = await propose(title);
    assert(!review(id, [{title: 'T1 Gather'}, {title: 'T2 Score', depends_on: ['T1']}]).isError);
    const [parent, child] = db.listTasks(project.id).filter(task => task.proposalId === id);
    db.db.prepare('UPDATE tasks SET depends_on_json=? WHERE id=?').run('["T1 Gather"]', child.id);
    return { id, parent, child };
  };
  // Simulate pre-validation boards. Historically freezing did not reject raw titles.
  function freezeLegacy(id: string, wakeExecutor?: boolean) {
    db.updateProposalRaw(id, { status: 'frozen' });
    db.recordEvent({ projectId: project.id, type: 'proposal.frozen', actor: 'human',
      entityKind: 'proposal', entityId: id, payload: { wakeExecutor } });
  }
  const running = await prepare('Parent finishes after freeze');
  freezeLegacy(running.id);
  await post('/api/tasks/' + running.parent.id + '/update', { status: 'done' });
  const manual = await prepare('Frozen without dispatch');
  await post('/api/tasks/' + manual.parent.id + '/update', { status: 'done' });
  freezeLegacy(manual.id, false);
  // A repeated completion is idempotent, including when recovering from old event history.
  await post('/api/tasks/' + manual.parent.id + '/update', { status: 'done' });
  const unknown = await prepare('Legacy freeze with unknown dispatch intent');
  await post('/api/tasks/' + unknown.parent.id + '/update', { status: 'done' });
  freezeLegacy(unknown.id);
  const started = await prepare('Known freeze and already queued wake');
  await post('/api/tasks/' + started.parent.id + '/update', { status: 'done' });
  freezeLegacy(started.id, true);
  db.queueWake({projectId: project.id, agentId: started.child.assigneeAgentId!, triggerEvent: 'proposal.frozen',
    entityKind: 'task', entityId: started.child.id, instruction: 'Resume ' + started.child.id});
  const draft = await prepare('Draft with completed parent');
  await post('/api/tasks/' + draft.parent.id + '/update', { status: 'done' });
  assert.equal(mock.calls.length, 0);
  await app.close();
  for (let i = 0; i < 2; i++) {
    const resumed = await startBlackboardApp(options);
    try {
      await waitUntil(() => resumed.db.listQueuedWakes().length === 0 && resumed.db.getAgent(running.child.assigneeAgentId!)?.status === 'sleeping');
      for (const { parent, child } of [running, manual, unknown, started]) {
        assert.deepEqual(resumed.db.getTask(child.id)?.dependsOn, [parent.id]);
        assert.equal(resumed.db.getTask(child.id)?.status, 'ready');
      }
      assert.equal(resumed.db.getTask(draft.child.id)?.status, 'pending');
      assert.deepEqual(mock.calls.map(c => c.triggerEvent), ['proposal.frozen', 'task.dependencies_met']);
      assert(mock.calls[0].prompt.includes(started.child.id));
      assert(mock.calls[1].prompt.includes(running.child.id));
    } finally { await resumed.close(); }
  }
});

test('finishing one proposal notifies once even when it dispatches work in another', async t => {
  const { project, db, mock, engine, reviewer, tool, post, propose, review } = await board(t);
  const notices = t.mock.method(engine, 'notifyHuman');
  for (const source of ['HTTP', 'MCP']) {
    const a = await propose('Upstream ' + source);
    const first = (await (await post('/api/proposals/' + a + '/freeze', { wakeExecutor: false })).json()).unlockedTasks[0];
    const b = await propose('Downstream ' + source);
    assert(!review(b, [{ title: 'Analyze', depends_on: [first.id] }]).isError);
    await post('/api/proposals/' + b + '/freeze', { wakeExecutor: false });
    notices.mock.resetCalls();
    for (let i = 0; i < 2; i++) {
      if (source === 'HTTP') assert((await post('/api/tasks/' + first.id + '/update', { status: 'done' })).ok);
      else assert(!tool(reviewer.id, 'bb_update_task', { task_id: first.id, status: 'done' }).isError);
    }
    const task = db.listTasks(project.id).find(t => t.proposalId === b)!;
    await waitUntil(() => mock.calls.some(c => c.prompt.includes(task.id)));
    assert.equal(db.getTask(task.id)?.status, 'ready');
    const completed = notices.mock.calls.filter(c => c.arguments[1] === '冻结方案全部任务已完成');
    assert.equal(completed.length, 1);
    assert(completed[0].arguments[2].includes('Upstream ' + source));
  }
});

test('frozen 3-task DAG completes T1 -> T2 -> T3 autonomously under maxAutoHops=2', async t => {
  const { project, db, mock, reviewer, executor, tool, post, propose } = await board(t);
  assert.equal(project.maxAutoHops, 2);
  const propId = await propose('Autonomous 3-step pipeline');
  const reviewRes = tool(reviewer.id, 'bb_submit_review', {
    proposal_id: propId,
    summary: 'Three sequential tasks ready after freeze',
    verdict: 'approve_with_notes',
    proposed_tasks: [
      { title: 'T1 Gather evidence' },
      { title: 'T2 Compare metrics', depends_on: ['T1'] },
      { title: 'T3 Post conclusions', depends_on: ['T2'] },
    ],
  });
  assert.equal(Boolean(reviewRes.isError), false);

  mock.setHandler(async req => {
    const taskId = req.prompt.match(/task_[a-f0-9]+/)![0];
    if (req.triggerEvent === 'proposal.frozen' || req.triggerEvent === 'task.dependencies_met') {
      const updated = tool(executor.id, 'bb_update_task', {
        task_id: taskId,
        status: 'awaiting_review',
        outcome: 'positive',
        summary: 'Executed ' + taskId,
      });
      assert.equal(Boolean(updated.isError), false);
    } else if (req.triggerEvent === 'task.awaiting_review') {
      assert(req.prompt.includes('status="done"'));
      tool(reviewer.id, 'bb_post_message', {
        kind: 'review',
        task_id: taskId,
        summary: 'Verified ' + taskId,
      });
      const done = tool(reviewer.id, 'bb_update_task', { task_id: taskId, status: 'done' });
      assert.equal(Boolean(done.isError), false);
    }
    return { success: true, nativeSessionId: req.agent.id, outputSummary: 'ok', exitCode: 0 };
  });

  await post('/api/proposals/' + propId + '/freeze', { wakeExecutor: true });
  await waitUntil(() =>
    db.listTasks(project.id).every(task => task.status === 'done') &&
    db.getAgent(executor.id)?.status === 'sleeping' &&
    db.getAgent(reviewer.id)?.status === 'sleeping'
  );

  assert.equal(db.listHumanRequests(project.id).length, 0);
  assert.equal(mock.calls.length, 6);
  assert.deepEqual(mock.calls.map(c => db.getRun(c.runId)?.hopCount), [1, 2, 1, 2, 1, 2]);
});
