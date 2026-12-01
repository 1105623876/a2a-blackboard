import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BlackboardDB } from './db.js';
import type { BlackboardEngine } from './router.js';
import {
  BlackboardError,
  createOrUpdateDraftProposal,
  requestAmendment,
  requireTaskInputs,
  submitProposalReview,
  updateTaskState,
} from './state-machine.js';

export interface McpCallerContext {
  agentId?: string;
  projectId?: string;
}

export interface ToolResultPayload {
  isError?: boolean;
  data: Record<string, unknown>;
}

const TOOL_SCHEMAS = {
  bb_get_brief: {
    project_id: z.string().optional().describe('Project ID (defaults to active/configured project)'),
  },
  bb_get_item: {
    kind: z.enum(['proposal', 'task', 'amendment', 'job']).describe('Entity kind to inspect'),
    id: z.string().describe('Entity ID'),
  },
  bb_propose: {
    project_id: z.string().optional().describe('Project ID'),
    proposal_id: z.string().optional().describe('Existing draft proposal ID to update'),
    title: z.string().min(1).describe('Proposal title'),
    hypothesis: z.string().optional().describe('Research hypothesis'),
    body: z.string().min(1).describe('Experimental design / plan body'),
    acceptance_criteria: z.string().optional().describe('Explicit completion criteria'),
    scope_bounds: z.string().optional().describe('Allowed files/scope/budget bounds'),
    request_review_from: z.string().optional().describe('Reviewer agent ID to wake automatically'),
    agent_id: z.string().optional().describe('Calling agent ID override'),
  },
  bb_submit_review: {
    proposal_id: z.string().min(1).describe('Proposal ID under review'),
    verdict: z.enum(['approve_with_notes', 'request_changes', 'object']).describe('Structured review verdict'),
    summary: z.string().min(1).describe('Concise review summary'),
    objections: z.array(z.string()).optional().describe('Specific objections or risks'),
    suggestions: z.array(z.string()).optional().describe('Actionable improvement suggestions'),
    proposed_tasks: z
      .array(
        z.object({
          title: z.string(),
          description: z.string().optional(),
          acceptance_criteria: z.string().optional(),
          assignee_agent_id: z.string().optional(),
          depends_on: z
            .array(z.string())
            .optional()
            .describe('Optional task IDs or batch task titles/prefixes (e.g., T1) that this task depends on'),
        })
      )
      .optional()
      .describe('Optional task breakdown for execution once frozen'),
    agent_id: z.string().optional().describe('Calling reviewer agent ID override'),
  },
  bb_post_message: {
    project_id: z.string().optional().describe('Project ID'),
    kind: z.enum(['question', 'objection', 'finding', 'handoff', 'note', 'review']).describe('Message kind'),
    summary: z.string().min(1).describe('Short summary line'),
    body: z.string().optional().describe('Detailed markdown body'),
    outcome: z.enum(['positive', 'negative', 'inconclusive', 'error']).optional().describe('Optional outcome tag for findings'),
    is_negative_result: z.boolean().optional().describe('Convenience flag marking negative research finding'),
    proposal_id: z.string().optional(),
    task_id: z.string().optional(),
    to_agent_id: z.string().optional(),
    artifact_paths: z.array(z.string()).optional().describe('Local file paths to evidence/code/logs'),
    agent_id: z.string().optional(),
  },
  bb_update_task: {
    task_id: z.string().min(1).describe('Task ID'),
    status: z.enum(['running', 'watching_job', 'awaiting_review', 'done', 'blocked', 'failed']).describe('Target status'),
    outcome: z.enum(['positive', 'negative', 'inconclusive', 'error']).optional().describe('Experimental outcome classification'),
    summary: z.string().optional().describe('Concise execution summary'),
    artifact_paths: z.array(z.string()).optional().describe('Produced code/metric/log file paths'),
    agent_id: z.string().optional(),
  },
  bb_register_job: {
    task_id: z.string().min(1).describe('Task ID associated with this long-running job'),
    pid: z.number().int().positive().optional().describe('OS process ID to monitor'),
    command: z.string().optional().describe('Launched command string for audit'),
    log_path: z.string().min(1).describe('Absolute path to log file'),
    done_marker: z.string().optional().describe('File path created when job finishes cleanly'),
    error_patterns: z.array(z.string()).optional().describe('Log substrings indicating crash/OOM'),
    check_interval_sec: z.number().int().positive().optional(),
    report_interval_sec: z.number().int().positive().optional(),
    max_runtime_sec: z.number().int().positive().optional(),
    agent_id: z.string().optional(),
  },
  bb_request_amendment: {
    proposal_id: z.string().min(1).describe('Frozen proposal ID'),
    reason: z.string().min(1).describe('Why the frozen design needs modification'),
    proposed_diff: z.string().min(1).describe('Proposed changes / delta'),
    agent_id: z.string().optional(),
  },
  bb_request_human: {
    project_id: z.string().optional(),
    topic: z.string().min(1).describe('Decision topic'),
    details: z.string().optional(),
    options: z.array(z.string()).optional(),
    proposal_id: z.string().optional(),
    task_id: z.string().optional(),
    agent_id: z.string().optional(),
  },
} as const;

export const BLACKBOARD_TOOL_NAMES = Object.keys(TOOL_SCHEMAS) as Array<keyof typeof TOOL_SCHEMAS>;

function resolveProjectId(db: BlackboardDB, explicit?: string, ctx?: McpCallerContext): string {
  if (explicit) return explicit;
  if (ctx?.projectId) return ctx.projectId;
  const first = db.listProjects()[0];
  if (!first) throw new BlackboardError('NOT_FOUND', 'No project exists on the blackboard');
  return first.id;
}

function resolveAgentId(explicit?: string, ctx?: McpCallerContext): string {
  return explicit || ctx?.agentId || 'external-agent';
}

export function executeBlackboardTool(
  db: BlackboardDB,
  engine: BlackboardEngine,
  toolName: string,
  rawArgs: Record<string, unknown>,
  ctx: McpCallerContext = {}
): ToolResultPayload {
  try {
    switch (toolName) {
      case 'bb_get_brief': {
        const args = z.object(TOOL_SCHEMAS.bb_get_brief).parse(rawArgs);
        const projectId = resolveProjectId(db, args.project_id, ctx);
        const snap = db.getProjectSnapshot(projectId);
        if (!snap) throw new BlackboardError('NOT_FOUND', `Project not found: ${projectId}`);

        const frozenProposals = snap.proposals.filter(p => p.status === 'frozen').map(p => ({
          id: p.id, version: p.version, title: p.title, acceptanceCriteria: p.acceptanceCriteria, scopeBounds: p.scopeBounds,
        }));
        const activeProposals = snap.proposals
          .filter((p) => ['draft', 'under_review', 'pending_approval', 'frozen'].includes(p.status))
          .slice(0, 5)
          .map((p) => ({
            id: p.id,
            version: p.version,
            title: p.title,
            status: p.status,
            reviewerAgentId: p.reviewerAgentId,
            objectionsCount: p.objections.length,
          }));

        return {
          data: {
            project: {
              id: snap.project.id,
              name: snap.project.name,
              stage: snap.project.stage,
              workspaceDir: snap.project.workspaceDir,
              workspaceExists: snap.workspaceExists,
              goal: snap.project.goal,
            },
            callerAgentId: ctx.agentId ?? null,
            activeFrozenProposal: frozenProposals[0] ?? null,
            frozenProposals,
            activeProposals,
            pendingAmendments: snap.amendments
              .filter((a) => a.status === 'pending')
              .map((a) => ({ id: a.id, proposalId: a.proposalId, reason: a.reason })),
            tasks: snap.tasks.map((t) => ({
              id: t.id,
              title: t.title,
              proposalId: t.proposalId,
              status: t.status,
              outcome: t.outcome,
              assigneeAgentId: t.assigneeAgentId,
              dependsOn: t.dependsOn,
            })),
            runningJobs: snap.jobs
              .filter((j) => j.status === 'running')
              .map((j) => ({ id: j.id, taskId: j.taskId, pid: j.pid, logPath: j.logPath })),
            openHumanRequests: snap.humanRequests
              .filter((h) => h.status === 'open')
              .map((h) => ({ id: h.id, topic: h.topic })),
            recentDecisions: snap.humanRequests
              .filter(h => h.status === 'resolved' && (!ctx.agentId || h.agentId === ctx.agentId))
              .sort((a, b) => (b.resolvedAt ?? '').localeCompare(a.resolvedAt ?? ''))
              .slice(0, 8)
              .map(h => ({ id: h.id, topic: h.topic, resolution: h.resolution, taskId: h.taskId, proposalId: h.proposalId })),
            recentMessages: snap.messages.slice(0, 8).map((m) => ({
              id: m.id,
              from: m.fromAgentId,
              kind: m.kind,
              outcome: m.outcome,
              summary: m.summary,
              artifactPaths: m.artifactPaths,
            })),
          },
        };
      }

      case 'bb_get_item': {
        const args = z.object(TOOL_SCHEMAS.bb_get_item).parse(rawArgs);
        if (args.kind === 'proposal') {
          const item = db.getProposal(args.id);
          if (!item) throw new BlackboardError('NOT_FOUND', `Proposal not found: ${args.id}`);
          return { data: { kind: 'proposal', item } };
        }
        if (args.kind === 'task') {
          const item = db.getTask(args.id);
          if (!item) throw new BlackboardError('NOT_FOUND', `Task not found: ${args.id}`);
          return { data: { kind: 'task', item } };
        }
        if (args.kind === 'amendment') {
          const item = db.getAmendment(args.id);
          if (!item) throw new BlackboardError('NOT_FOUND', `Amendment not found: ${args.id}`);
          return { data: { kind: 'amendment', item } };
        }
        const item = db.getJob(args.id);
        if (!item) throw new BlackboardError('NOT_FOUND', `Job not found: ${args.id}`);
        return { data: { kind: 'job', item } };
      }

      case 'bb_propose': {
        const args = z.object(TOOL_SCHEMAS.bb_propose).parse(rawArgs);
        const projectId = resolveProjectId(db, args.project_id, ctx);
        const agentId = resolveAgentId(args.agent_id, ctx);
        const { proposal, reviewRequested } = createOrUpdateDraftProposal(db, {
          proposalId: args.proposal_id,
          projectId,
          title: args.title,
          hypothesis: args.hypothesis,
          body: args.body,
          acceptanceCriteria: args.acceptance_criteria,
          scopeBounds: args.scope_bounds,
          authorAgentId: agentId,
          requestReviewFrom: args.request_review_from,
        });
        if (reviewRequested) {
          engine.handleProposalReviewRequested(proposal, engine.activeHopCount(ctx.agentId ?? agentId));
        } else {
          engine.invalidate(projectId);
        }
        return { data: { proposal, reviewRequested } };
      }

      case 'bb_submit_review': {
        const args = z.object(TOOL_SCHEMAS.bb_submit_review).parse(rawArgs);
        const agentId = resolveAgentId(args.agent_id, ctx);
        const { proposal, createdTasks } = submitProposalReview(db, {
          proposalId: args.proposal_id,
          reviewerAgentId: agentId,
          verdict: args.verdict,
          summary: args.summary,
          objections: args.objections,
          suggestions: args.suggestions,
          proposedTasks: args.proposed_tasks?.map((t) => ({
            title: t.title,
            description: t.description,
            acceptanceCriteria: t.acceptance_criteria,
            assigneeAgentId: t.assignee_agent_id,
            dependsOn: t.depends_on,
          })),
        });
        engine.handleReviewSubmitted(proposal);
        return { data: { proposal, createdTasks } };
      }

      case 'bb_post_message': {
        const args = z.object(TOOL_SCHEMAS.bb_post_message).parse(rawArgs);
        const projectId = resolveProjectId(db, args.project_id, ctx);
        const agentId = resolveAgentId(args.agent_id, ctx);
        const outcome = args.outcome ?? (args.is_negative_result ? 'negative' : null);
        const msg = db.insertMessage({
          projectId,
          proposalId: args.proposal_id ?? null,
          taskId: args.task_id ?? null,
          fromAgentId: agentId,
          toAgentId: args.to_agent_id ?? null,
          kind: args.kind,
          outcome,
          summary: args.summary,
          body: args.body ?? '',
          artifactPaths: args.artifact_paths ?? [],
        });
        db.recordEvent({
          projectId,
          type: `message.${args.kind}`,
          actor: agentId,
          entityKind: 'message',
          entityId: msg.id,
          payload: { outcome, toAgentId: msg.toAgentId },
        });
        if (args.kind === 'objection' || args.kind === 'question') {
          engine.notifyHuman(projectId, `Agent ${args.kind}`, `${agentId}: ${args.summary}`);
        }
        engine.invalidate(projectId);
        return { data: { message: msg } };
      }

      case 'bb_update_task': {
        const args = z.object(TOOL_SCHEMAS.bb_update_task).parse(rawArgs);
        const agentId = resolveAgentId(args.agent_id, ctx);
        return db.transaction(() => {
          const { task, unlockedTasks, justCompleted } = updateTaskState(db, {
            taskId: args.task_id,
            actor: agentId,
            status: args.status,
            outcome: args.outcome,
            summary: args.summary,
            artifactPaths: args.artifact_paths,
          });
          const parentHops = engine.activeHopCount(ctx.agentId ?? agentId);
          engine.dispatchTasks(unlockedTasks, 'task.dependencies_met', 0);
          if (task.status === 'awaiting_review') {
            engine.handleTaskAwaitingReview(task, parentHops);
          } else {
            if (justCompleted && unlockedTasks.length === 0) {
              engine.handleTaskCompleted(task);
            }
            engine.invalidate(task.projectId);
          }
          return { data: { task, unlockedTasks } };
        });
      }

      case 'bb_register_job': {
        const args = z.object(TOOL_SCHEMAS.bb_register_job).parse(rawArgs);
        const agentId = resolveAgentId(args.agent_id, ctx);
        const task = db.getTask(args.task_id);
        if (!task) throw new BlackboardError('NOT_FOUND', `Task not found: ${args.task_id}`);

        requireTaskInputs(db, task);
        const job = db.insertJob({
          projectId: task.projectId,
          taskId: task.id,
          registeredByAgentId: agentId,
          originHopCount: engine.activeHopCount(ctx.agentId ?? agentId),
          pid: args.pid ?? null,
          command: args.command ?? null,
          logPath: args.log_path,
          doneMarker: args.done_marker ?? null,
          errorPatterns: args.error_patterns,
          checkIntervalSec: args.check_interval_sec,
          reportIntervalSec: args.report_interval_sec,
          maxRuntimeSec: args.max_runtime_sec,
        });

        updateTaskState(db, {
          taskId: task.id,
          actor: agentId,
          status: 'watching_job',
          summary: `Registered background job ${job.id} (pid=${job.pid ?? 'n/a'}) for deterministic watcher.`,
          artifactPaths: [job.logPath],
        });

        const agent = db.getAgent(agentId);
        if (agent) {
          db.updateAgent(agent.id, { status: 'watching_job' });
        }
        db.updateProject(task.projectId, { stage: 'watching' });
        db.recordEvent({
          projectId: task.projectId,
          type: 'job.registered',
          actor: agentId,
          entityKind: 'job',
          entityId: job.id,
          payload: { taskId: task.id, pid: job.pid, logPath: job.logPath },
        });
        engine.invalidate(task.projectId);
        return { data: { job, note: 'Job handed off to deterministic watcher. You may finish your turn and sleep.' } };
      }

      case 'bb_request_amendment': {
        const args = z.object(TOOL_SCHEMAS.bb_request_amendment).parse(rawArgs);
        const agentId = resolveAgentId(args.agent_id, ctx);
        const amendment = requestAmendment(db, {
          proposalId: args.proposal_id,
          requestedByAgentId: agentId,
          reason: args.reason,
          proposedDiff: args.proposed_diff,
        });
        engine.notifyHuman(
          amendment.projectId,
          '冻结方案变更申请',
          `${agentId} 请求变更冻结方案：${args.reason}`
        );
        engine.invalidate(amendment.projectId);
        return { data: { amendment } };
      }

      case 'bb_request_human': {
        const args = z.object(TOOL_SCHEMAS.bb_request_human).parse(rawArgs);
        const projectId = resolveProjectId(db, args.project_id, ctx);
        const agentId = resolveAgentId(args.agent_id, ctx);
        const req = db.insertHumanRequest({
          projectId,
          agentId,
          proposalId: args.proposal_id ?? null,
          taskId: args.task_id ?? null,
          topic: args.topic,
          details: args.details ?? '',
          options: args.options ?? [],
        });
        const agent = db.getAgent(agentId);
        if (agent) db.updateAgent(agent.id, { status: 'waiting_human' });
        db.recordEvent({
          projectId,
          type: 'human.requested',
          actor: agentId,
          entityKind: 'human_request',
          entityId: req.id,
          payload: { topic: req.topic },
        });
        engine.notifyHuman(projectId, '需要人类决策', `${agentId}: ${args.topic}`);
        engine.invalidate(projectId);
        return { data: { humanRequest: req } };
      }

      default:
        return { isError: true, data: { error: `Unknown tool: ${toolName}` } };
    }
  } catch (err) {
    if (err instanceof BlackboardError) {
      return { isError: true, data: { code: err.code, error: err.message } };
    }
    return {
      isError: true,
      data: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

export function createBlackboardMcpServer(
  db: BlackboardDB,
  engine: BlackboardEngine,
  ctx: McpCallerContext = {}
): McpServer {
  const server = new McpServer({
    name: 'a2a-blackboard',
    version: '0.1.0',
  });

  const descriptions: Record<keyof typeof TOOL_SCHEMAS, string> = {
    bb_get_brief: 'Fetch concise project state, active frozen proposal, pending tasks, and recent handoffs.',
    bb_get_item: 'Fetch full details for one proposal, task, amendment, or job by ID.',
    bb_propose: 'Create or update a draft proposal (rejected if frozen). Optionally request review to wake reviewer.',
    bb_submit_review: 'Submit structured review verdict, objections, suggestions, and optional task breakdown.',
    bb_post_message: 'Post a question, objection, finding (positive/negative), handoff, or review note with artifact paths.',
    bb_update_task: 'Update task status, outcome classification (positive/negative/inconclusive/error), summary, and artifacts.',
    bb_register_job: 'Hand off a long-running background experiment (PID/log/doneMarker/errorPatterns) to deterministic watcher and sleep.',
    bb_request_amendment: 'Request human-approved amendment to a frozen proposal (never edits frozen proposal directly).',
    bb_request_human: 'Escalate a decision or blocker to the human researcher and wait.',
  };

  for (const name of BLACKBOARD_TOOL_NAMES) {
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: TOOL_SCHEMAS[name] as unknown as z.ZodRawShape,
      },
      async (args: Record<string, unknown>) => {
        const res = executeBlackboardTool(db, engine, name, args, ctx);
        return {
          isError: res.isError,
          content: [{ type: 'text' as const, text: JSON.stringify(res.data, null, 2) }],
        };
      }
    );
  }

  return server;
}
