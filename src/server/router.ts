import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { BlackboardDB } from './db.js';
import { newId, nowIso } from './db.js';
import { syncProjectMirror } from './mirror.js';
import type { DriverTurnRequest, HarnessDriver } from './drivers/types.js';
import type { AgentConfig, HarnessType, Job, Project, Proposal, Task } from '../shared/types.js';
import { outcomeNeedsHumanDecision, taskInputsReady, taskProposalActive, updateTaskState } from './state-machine.js';

export interface BroadcastMessage {
  type: 'snapshot_invalidated' | 'run_log' | 'notification';
  projectId: string;
  payload?: Record<string, unknown>;
}

export interface WakeRequest {
  projectId: string;
  agentId: string;
  triggerEvent: string;
  instruction: string;
  hopCount?: number;
  entityKind?: string;
  entityId?: string;
}

export class BlackboardEngine {
  private readonly db: BlackboardDB;
  private readonly drivers = new Map<HarnessType, HarnessDriver>();
  private stopping = false;
  private readonly agentQueues = new Map<string, Promise<void>>();
  private readonly activeRunIds = new Map<string, string>(); // agentId -> runId
  private readonly serverPortGetter: () => number;
  private readonly broadcaster: (msg: BroadcastMessage) => void;
  private readonly mcpStdioEntryPath: string;

  constructor(opts: {
    db: BlackboardDB;
    drivers: HarnessDriver[];
    getPort: () => number;
    broadcast: (msg: BroadcastMessage) => void;
  }) {
    this.db = opts.db;
    for (const d of opts.drivers) {
      this.drivers.set(d.kind, d);
    }
    this.serverPortGetter = opts.getPort;
    this.broadcaster = opts.broadcast;

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const adjacent = path.resolve(currentDir, 'mcp-stdio.js');
    const distFallback = path.resolve(currentDir, '../../dist/server/mcp-stdio.js');
    this.mcpStdioEntryPath = fs.existsSync(adjacent) ? adjacent : distFallback;
  }

  invalidate(projectId: string, extra?: Record<string, unknown>): void {
    syncProjectMirror(this.db, projectId);
    this.broadcaster({
      type: 'snapshot_invalidated',
      projectId,
      payload: extra,
    });
  }

  notifyHuman(projectId: string, title: string, message: string): void {
    this.broadcaster({
      type: 'notification',
      projectId,
      payload: { title, message, ts: nowIso() },
    });

    if (process.env.BLACKBOARD_DISABLE_NOTIFY === '1' || process.platform !== 'darwin') {
      return;
    }
    const safeTitle = title.replace(/["\\]/g, ' ');
    const safeMsg = message.replace(/["\\]/g, ' ').slice(0, 200);
    execFile(
      'osascript',
      ['-e', `display notification "${safeMsg}" with title "A2A Blackboard" subtitle "${safeTitle}"`],
      () => {
        // Best-effort macOS desktop notification; ignore failures in headless environments.
      }
    );
  }

  abortAgent(agentId: string): boolean {
    const runId = this.activeRunIds.get(agentId);
    if (!runId) return false;
    const agent = this.db.getAgent(agentId);
    if (!agent) return false;
    const driver = this.drivers.get(agent.harness);
    if (!driver) return false;
    return driver.abort(runId);
  }

  activeHopCount(agentId: string): number {
    const runId = this.activeRunIds.get(agentId);
    return runId ? this.db.getRun(runId)?.hopCount ?? 0 : 0;
  }

  wakeAgent(req: WakeRequest): Promise<void> {
    return this.scheduleWake(this.db.queueWake(req), req);
  }

  recover(): void {
    this.db.transaction(() => {
      const repaired = this.db.recoverInterruptedRuns();
      const queued = this.db.listQueuedWakes();
      const queuedTasks = new Set(queued.filter(({ request }) =>
        request.entityKind === 'task' && request.triggerEvent !== 'task.awaiting_review'
      ).map(({ request }) => request.entityId));
      for (const { id, request } of queued) void this.scheduleWake(id, request);
      for (const project of this.db.listProjects()) {
        for (const task of this.db.listTasks(project.id)) {
          if (task.status !== 'pending' || !task.dependsOn.length || !taskInputsReady(this.db, task)) continue;
          const action = this.db.dependencyRecoveryAction(task, repaired.has(task.id));
          if (action === 'skip') continue;
          const ready = this.db.updateTaskRaw(task.id, { status: 'ready' })!;
          if (action === 'dispatch' && !queuedTasks.has(task.id)) {
            this.dispatchTasks([ready], 'task.dependencies_met', 0);
          }
        }
      }
    });
  }

  stop(): void {
    this.stopping = true;
    for (const id of this.activeRunIds.keys()) this.abortAgent(id);
  }

  private scheduleWake(queueId: string, req: WakeRequest): Promise<void> {
    const prev = this.agentQueues.get(req.agentId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.executeAgentWake(queueId, req));
    this.agentQueues.set(req.agentId, next);
    return next;
  }

  private async executeAgentWake(queueId: string, req: WakeRequest): Promise<void> {
    if (this.stopping) return;
    const dequeue = () => this.db.dequeueWake(queueId);
    const project = this.db.getProject(req.projectId);
    const agent = this.db.getAgent(req.agentId);
    if (!project || !agent || agent.projectId !== req.projectId) {
      dequeue();
      return;
    }
    if (req.triggerEvent === 'proposal.review_requested' && req.entityId &&
        this.db.getProposal(req.entityId)?.status !== 'under_review') {
      dequeue();
      return;
    }
    if (req.entityKind === 'task' && req.entityId) {
      const task = this.db.getTask(req.entityId);
      const expectedStatus = req.triggerEvent === 'task.awaiting_review' ? 'awaiting_review' : 'ready';
      if (!task || !taskInputsReady(this.db, task) || task.status === 'done' ||
          (req.triggerEvent !== 'human.task_wake' && task.status !== expectedStatus)) {
        dequeue();
        return;
      }
    }

    const hopCount = req.hopCount ?? 0;
    if (hopCount > project.maxAutoHops) {
      this.db.transaction(() => {
        if (!dequeue()) return;
        this.db.updateAgent(agent.id, { status: 'waiting_human' });
        this.db.insertHumanRequest({
          projectId: project.id,
          agentId: agent.id,
          proposalId: req.entityKind === 'proposal' ? req.entityId : undefined,
          taskId: req.entityKind === 'task' ? req.entityId : undefined,
          topic: `Auto-handoff hop limit reached (${hopCount}/${project.maxAutoHops})`,
          details: `自动交接已暂停（${req.triggerEvent}）。请决定是否继续原任务：${req.instruction}`,
        });
        this.db.recordEvent({
          projectId: project.id,
          type: 'router.max_hops_exceeded',
          actor: 'router',
          entityKind: 'agent',
          entityId: agent.id,
          payload: { hopCount, maxAutoHops: project.maxAutoHops, triggerEvent: req.triggerEvent },
        });
      });
      this.notifyHuman(
        project.id,
        '需要人类裁决',
        `${agent.name} 自动交接已达上限 (${project.maxAutoHops} 跳)，已暂停等待你的指示。`
      );
      this.invalidate(project.id);
      return;
    }

    const driver = this.drivers.get(agent.harness);
    if (!driver) {
      dequeue();
      this.db.updateAgent(agent.id, {
        status: 'error',
        lastError: `No driver registered for harness '${agent.harness}'`,
      });
      this.invalidate(project.id);
      return;
    }

    const runId = newId('run');
    const logPath = path.join(this.db.logsDir, `${runId}.jsonl`);
    const prompt = this.buildWakePrompt(project, agent, req);

    const claimed = this.db.transaction(() => {
      if (!dequeue()) return false;
      this.db.insertRun({
        id: runId,
        projectId: project.id,
        agentId: agent.id,
        triggerEvent: req.triggerEvent,
        promptSummary: req.instruction.slice(0, 240),
        harness: agent.harness,
        nativeSessionId: agent.nativeSessionId,
        logPath,
        hopCount,
      });

      this.db.updateAgent(agent.id, {
        status: 'running',
        lastError: null,
        lastRunId: runId,
      });
      return true;
    });
    if (!claimed) return;
    this.activeRunIds.set(agent.id, runId);
    this.invalidate(project.id);

    const port = this.serverPortGetter();
    const turnReq: DriverTurnRequest = {
      runId,
      projectId: project.id,
      triggerEvent: req.triggerEvent,
      agent,
      workspaceDir: project.workspaceDir,
      prompt,
      mcpHttpUrl: `http://127.0.0.1:${port}/mcp?agent=${encodeURIComponent(agent.id)}`,
      mcpStdioEntryPath: this.mcpStdioEntryPath,
      serverPort: port,
      logPath,
      onLogLine: (line) => {
        this.broadcaster({
          type: 'run_log',
          projectId: project.id,
          payload: { runId, agentId: agent.id, line },
        });
      },
    };

    try {
      const result = await driver.runTurn(turnReq);
      if (this.stopping) return;
      this.activeRunIds.delete(agent.id);

      const latestAgent = this.db.getAgent(agent.id);
      const nextStatus = result.success
        ? latestAgent?.status === 'waiting_human' || latestAgent?.status === 'watching_job'
          ? latestAgent.status
          : 'sleeping'
        : 'error';

      this.db.finishRun(runId, {
        status: result.success ? 'succeeded' : 'failed',
        nativeSessionId: result.nativeSessionId,
        outputSummary: result.outputSummary,
        error: result.error ?? null,
      });

      this.db.updateAgent(agent.id, {
        nativeSessionId: result.nativeSessionId ?? agent.nativeSessionId,
        status: nextStatus,
        lastError: result.success ? null : result.error ?? 'Unknown error',
      });

      this.db.recordEvent({
        projectId: project.id,
        type: result.success ? 'agent.turn_finished' : 'agent.turn_failed',
        actor: agent.id,
        entityKind: 'run',
        entityId: runId,
        payload: {
          nativeSessionId: result.nativeSessionId,
          hopCount,
          error: result.error ?? null,
        },
      });

      if (!result.success) {
        this.notifyHuman(
          project.id,
          `${agent.name} 执行异常`,
          result.error ?? 'Agent run failed'
        );
      }
      this.invalidate(project.id);
    } catch (err) {
      if (this.stopping) return;
      this.activeRunIds.delete(agent.id);
      const message = err instanceof Error ? err.message : String(err);
      this.db.finishRun(runId, { status: 'failed', error: message });
      this.db.updateAgent(agent.id, { status: 'error', lastError: message });
      this.notifyHuman(project.id, `${agent.name} 异常退出`, message);
      this.invalidate(project.id);
    }
  }

  private buildWakePrompt(project: Project, agent: AgentConfig, req: WakeRequest): string {
    const lines = [
      `[A2A Blackboard Wakeup]`,
      `Project: ${project.name} (${project.id})`,
      `Stage: ${project.stage}`,
      `Workspace Directory: ${project.workspaceDir}`,
      `Your Agent ID: ${agent.id} | Role: ${agent.role}`,
      `Trigger: ${req.triggerEvent}`,
      req.entityKind && req.entityId ? `Focus Entity: ${req.entityKind}:${req.entityId}` : '',
      '',
      'Rules:',
      '1. First call MCP tool `bb_get_brief` (and `bb_get_item` if you need entity details). Do NOT assume stale state.',
      '2. Frozen proposals are strictly read-only. Never alter a frozen design on your own; use `bb_request_amendment` if a change is truly necessary.',
      '3. Low scores, empty recall, or falsified hypotheses are valid research findings (`outcome: "negative"`). Report them honestly via `bb_update_task` / `bb_post_message` and stop.',
      '4. Record your structured result back to the blackboard via MCP before ending this turn so you can return to sleep cleanly.',
      '',
      `Task Instruction:`,
      req.instruction,
    ];
    return lines.filter((l) => l !== '').join('\n');
  }

  // ---- Deterministic Event Routes (Zero LLM) ----

  handleProposalReviewRequested(proposal: Proposal, hopCount = 0): void {
    this.invalidate(proposal.projectId);
    const reviewerId =
      proposal.reviewerAgentId ??
      this.db.findAgentByRole(proposal.projectId, 'reviewer')?.id ??
      null;
    if (!reviewerId) {
      this.notifyHuman(
        proposal.projectId,
        '缺少 Reviewer',
        `方案「${proposal.title}」请求审核，但未指定 Reviewer Agent。`
      );
      return;
    }
    void this.wakeAgent({
      projectId: proposal.projectId,
      agentId: reviewerId,
      triggerEvent: 'proposal.review_requested',
      entityKind: 'proposal',
      entityId: proposal.id,
      hopCount: hopCount + 1,
      instruction: `请审查提案 ${proposal.id}（${proposal.title}），调用 bb_get_item(kind="proposal", id="${proposal.id}") 查看详情，然后调用 bb_submit_review 提交你的独立评审意见、异议与建议（可选拆分任务）。提交后即可结束本轮进入休眠。`,
    });
  }

  handleReviewSubmitted(proposal: Proposal): void {
    this.invalidate(proposal.projectId);
    this.notifyHuman(
      proposal.projectId,
      '方案待人类审批',
      `${proposal.reviewerAgentId ?? 'Reviewer'} 已完成「${proposal.title}」审核（${proposal.reviewVerdict ?? 'done'}），请在黑板查看异议并决定是否批准冻结。`
    );
  }

  handleProposalFrozen(proposal: Proposal): void {
    this.invalidate(proposal.projectId);
    const ready = this.db.listTasks(proposal.projectId).filter(t => t.proposalId === proposal.id && t.status === 'ready');
    if (ready.length === 0) {
      this.notifyHuman(proposal.projectId, '方案已冻结', `方案「${proposal.title}」目前没有就绪的任务。`);
    }
    this.dispatchTasks(ready, 'proposal.frozen', 0);
  }

  dispatchTasks(tasks: Task[], triggerEvent: string, previousHops: number): void {
    for (const task of tasks) {
      const proposal = task.proposalId ? this.db.getProposal(task.proposalId) : null;
      const agentId = task.assigneeAgentId ?? proposal?.executorAgentId ??
        this.db.findAgentByRole(task.projectId, 'executor')?.id;
      if (!agentId) {
        this.notifyHuman(task.projectId, '缺少 Executor', `请为就绪任务「${task.title}」指定执行 Agent。`);
        continue;
      }
      void this.wakeAgent({
        projectId: task.projectId, agentId, triggerEvent, entityKind: 'task', entityId: task.id,
        hopCount: previousHops + 1,
        instruction: `任务 ${task.id}（${task.title}）已就绪。请用 bb_get_item 读取任务及其所属方案并执行。长实验用 bb_register_job 登记，短任务完成后用 bb_update_task 提交 awaiting_review、结果与产物。`,
      });
    }
  }

  handleJobTerminal(job: Job, reason: 'completed' | 'failed' | 'timed_out'): void {
    const task = this.db.getTask(job.taskId);
    const project = this.db.getProject(job.projectId);
    if (!task || !project) return;

    const regAgent = this.db.getAgent(job.registeredByAgentId);
    if (regAgent && regAgent.status === 'watching_job') {
      this.db.updateAgent(regAgent.id, { status: 'sleeping' });
    }

    if (reason === 'completed') {
      const { task: updated } = updateTaskState(this.db, {
        taskId: task.id,
        actor: 'watcher',
        status: 'awaiting_review',
        summary: `Watched job ${job.id} completed cleanly.`,
        artifactPaths: [job.logPath],
      });
      this.db.recordEvent({
        projectId: project.id,
        type: 'watcher.job_completed',
        actor: 'watcher',
        entityKind: 'job',
        entityId: job.id,
        payload: { taskId: task.id },
      });
      this.handleTaskAwaitingReview(updated, job.originHopCount);
      return;
    }

    const nextTaskStatus = reason === 'timed_out' ? 'blocked' : 'failed';
    updateTaskState(this.db, {
      taskId: task.id,
      actor: 'watcher',
      status: nextTaskStatus,
      outcome: outcomeNeedsHumanDecision(task.outcome) ? task.outcome : 'error',
      summary: `Watched job ${job.id} ${reason}: ${job.matchedError ?? 'see log'}`,
      artifactPaths: [job.logPath],
    });
    this.db.recordEvent({
      projectId: project.id,
      type: `watcher.job_${reason}`,
      actor: 'watcher',
      entityKind: 'job',
      entityId: job.id,
      payload: { taskId: task.id, error: job.matchedError },
    });
    if (!taskProposalActive(this.db, task)) {
      this.invalidate(project.id);
      return;
    }
    this.db.updateProject(project.id, { stage: 'paused' });
    this.db.insertHumanRequest({
      projectId: project.id,
      agentId: job.registeredByAgentId,
      taskId: task.id,
      topic: `实验 Job ${job.id} 异常 (${reason})`,
      details: `${job.matchedError ?? ''}\n\nLog tail:\n${job.lastLogTail.slice(-800)}`,
    });
    this.notifyHuman(
      project.id,
      `实验异常 (${reason})`,
      `${task.title}: ${job.matchedError ?? '请查看黑板日志尾行'}`
    );
    this.invalidate(project.id);
  }

  handleJobProgressReport(job: Job): void {
    const task = this.db.getTask(job.taskId);
    this.db.recordEvent({
      projectId: job.projectId,
      type: 'watcher.job_progress_report',
      actor: 'watcher',
      entityKind: 'job',
      entityId: job.id,
      payload: { taskId: job.taskId },
    });
    this.notifyHuman(
      job.projectId,
      '实验定时进度同步',
      `${task?.title ?? job.taskId} 运行中（PID ${job.pid ?? 'n/a'}），可打开黑板查看最新日志。`
    );
    this.invalidate(job.projectId);
  }

  handleTaskAwaitingReview(task: Task, hopCount = 0): void {
    this.invalidate(task.projectId);
    if (!taskProposalActive(this.db, task)) return;
    const proposal = task.proposalId ? this.db.getProposal(task.proposalId) : null;
    const reviewerId =
      proposal?.reviewerAgentId ??
      this.db.findAgentByRole(task.projectId, 'reviewer')?.id ??
      null;

    if (!reviewerId) {
      this.notifyHuman(
        task.projectId,
        '任务待复核',
        `任务「${task.title}」已完成 (${task.outcome ?? 'n/a'})，请人类复核。`
      );
      return;
    }

    // Reviewer verifies the task; if it passes within frozen bounds, mark done to advance DAG.
    void this.wakeAgent({
      projectId: task.projectId,
      agentId: reviewerId,
      triggerEvent: 'task.awaiting_review',
      entityKind: 'task',
      entityId: task.id,
      hopCount: hopCount + 1,
      instruction: `任务 ${task.id}（${task.title}）已进入 awaiting_review（结果标记: ${task.outcome ?? '未标记'}）。请调用 bb_get_item(kind="task", id="${task.id}") 独立核查产物与日志，先通过 bb_post_message(kind="review", ...) 发布复审结论。若核查通过（未偏离冻结方案、无阻塞异议且结果不是 negative/inconclusive），请再调用 bb_update_task(task_id="${task.id}", status="done") 自动放行下游任务；若存在跑偏、缺少权限/外部信息、需修订冻结方案，或出现需人类定夺的负/不确定结果，请勿标 done，改用 bb_request_human（或 bb_request_amendment）暂停等待人类指示。复审完成后停止，不要擅自开启新一轮代码修改。`,
    });
  }

  handleTaskCompleted(task: Task): void {
    if (!task.proposalId || !taskProposalActive(this.db, task)) return;
    const proposalTasks = this.db
      .listTasks(task.projectId)
      .filter((t) => t.proposalId === task.proposalId);
    if (proposalTasks.length === 0 || !proposalTasks.every((t) => t.status === 'done')) {
      return;
    }
    const proposal = this.db.getProposal(task.proposalId);
    this.notifyHuman(
      task.projectId,
      '冻结方案全部任务已完成',
      `方案「${proposal?.title ?? task.proposalId}」的 ${proposalTasks.length} 项任务已全部完成，请前往黑板验收最终结论。`
    );
  }
}
