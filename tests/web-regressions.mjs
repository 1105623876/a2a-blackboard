// Build first. Set PLAYWRIGHT_MODULE when using a separately installed Playwright runtime.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import { startBlackboardApp } from '../dist/server/index.js';
import { MockDriver } from '../dist/server/drivers/mock.js';
import { executeBlackboardTool } from '../dist/server/mcp.js';

process.env.BLACKBOARD_DISABLE_NOTIFY = '1';

test('offline board keeps project writes, proposal tasks and the agent toolbar correctly scoped', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bb-web-'));
  const mock = new MockDriver();
  const app = await startBlackboardApp({ homeDir: dir, defaultWorkspaceDir: dir, port: 0, drivers: [mock], watcherTickMs: 60000 });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
  try {
    const { db } = app;
    const primary = db.listProjects()[0];
    const secondary = db.createProject({ name: 'Secondary', workspaceDir: dir });
    for (const a of db.listAgents(primary.id)) db.updateAgent(a.id, { harness: 'mock' });
    for (let i = 0; i < 4; i++) {
      db.createAgent({ projectId: primary.id, name: 'Research reviewer ' + i, role: 'observer', harness: 'mock' });
    }
    const base = 'http://127.0.0.1:' + app.port;
    async function post(route, body) {
      const res = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert(res.ok);
      return res.json();
    }
    const plans = [];
    for (const title of ['First plan', 'Second plan']) {
      const { proposal } = await post('/api/proposals', { projectId: primary.id, body: title });
      plans.push(proposal);
      await post('/api/proposals/' + proposal.id + '/freeze', { wakeExecutor: false });
    }
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    page.setDefaultTimeout(5000);
    const external = [];
    await page.route(/^https?:/, route => {
      if (new URL(route.request().url()).origin === base) return route.continue();
      external.push(route.request().url());
      return route.abort();
    });
    await page.goto(base);
    const picker = page.getByRole('combobox', { name: '选择项目' });
    await picker.selectOption(primary.id);
    await page.getByRole('heading', { name: primary.name, exact: true }).waitFor();
    assert.deepEqual(external, []);
    assert.equal(await page.locator('.frozen-sheet').count(), 2);
    const group = page.locator('section').filter({ has: page.getByRole('heading', { name: 'First plan', exact: true }) });
    await group.getByRole('button', { name: '+ 加任务', exact: true }).click();
    await group.getByPlaceholder('添加一项待执行任务').fill('Only in first');
    await group.getByRole('button', { name: '添加', exact: true }).click();
    await group.getByText('Only in first', { exact: true }).waitFor();
    assert.equal(db.listTasks(primary.id).find(task => task.title === 'Only in first').proposalId, plans[0].id);
    assert.equal(await group.getByText('Execute: Second plan', { exact: true }).count(), 0);
    for (const width of [1024, 390]) {
      await page.setViewportSize({ width, height: 768 });
      const layout = await page.evaluate(() => {
        const history = document.querySelector('.tray-right button:last-child').getBoundingClientRect();
        const brand = document.querySelector('.brand-mark').getBoundingClientRect();
        const agent = document.querySelector('.agent-btn').getBoundingClientRect();
        return { width: innerWidth, trayWidth: document.querySelector('header').scrollWidth, historyRight: history.right,
          overlap: agent.left < brand.right && agent.right > brand.left && agent.top < brand.bottom && agent.bottom > brand.top };
      });
      assert(layout.historyRight <= width && layout.trayWidth <= width && !layout.overlap, JSON.stringify(layout));
    }
    const received = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/projects/' + secondary.id + '/snapshot', async route => {
      const response = await route.fetch();
      received.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    await picker.selectOption(secondary.id);
    await received.promise;
    assert.equal(await page.getByRole('button', { name: '仅贴上黑板' }).count(), 0);
    await picker.selectOption(primary.id);
    await page.getByRole('heading', { name: primary.name, exact: true }).waitFor();
    const late = page.waitForResponse(r => r.url().endsWith('/' + secondary.id + '/snapshot'));
    release.resolve();
    await (await late).finished();
    await page.getByPlaceholder('在黑板上写下一个想法', { exact: false }).fill('Primary submission');
    await page.getByRole('button', { name: '仅贴上黑板' }).click();
    await page.getByRole('heading', { name: 'Primary submission', exact: true }).waitFor();
    assert(db.listProposals(primary.id).some(p => p.title === 'Primary submission'));
    assert(!db.listProposals(secondary.id).some(p => p.title === 'Primary submission'));

    const running = db.listTasks(primary.id).find(task => task.proposalId === plans[0].id);
    const result = executeBlackboardTool(db, app.engine, 'bb_register_job', {
      task_id: running.id, log_path: path.join(dir, 'job.log'), done_marker: path.join(dir, 'blackboard.db'),
    }, { projectId: primary.id, agentId: running.assigneeAgentId });
    assert(!result.isError);
    await group.getByRole('button', { name: '提前归档整个方案' }).click();
    await group.getByText(/归档方案将停止后续自动派发/).waitFor();
    const archived = page.waitForResponse(r => r.url().endsWith('/' + plans[0].id + '/complete'));
    await group.getByRole('button', { name: '确认归档方案' }).click();
    assert((await archived).ok());
    assert.equal(db.getProposal(plans[0].id).status, 'completed');
    const stage = db.getProject(primary.id).stage;
    assert.equal(app.watcher.inspectJob(db.listJobs(primary.id)[0]).status, 'completed');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(db.getProject(primary.id).stage, stage);
    assert.equal(mock.calls.length, 0);
  } finally {
    await browser.close();
  }
});
