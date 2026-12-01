import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebSocketServer, WebSocket } from 'ws';
import type { BlackboardDB } from './db.js';
import { newId, resolveTaskDependencyRefs } from './db.js';
import type { BlackboardEngine, BroadcastMessage } from './router.js';
import { createBlackboardMcpServer, executeBlackboardTool } from './mcp.js';
import {
  BlackboardError,
  completeProposal,
  createOrUpdateDraftProposal,
  freezeProposal,
  rejectProposal,
  requestProposalReview,
  requireTaskInputs,
  taskInputsReady,
  resolveAmendment,
  returnProposalToDraft,
  updateTaskState,
  validateTaskDependencies,
} from './state-machine.js';
import type { HarnessType, ProjectStage, TaskOutcome, TaskStatus } from '../shared/types.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const host = hostHeader.toLowerCase();
  return (
    host === 'localhost' ||
    host.startsWith('localhost:') ||
    host === '127.0.0.1' ||
    host.startsWith('127.0.0.1:') ||
    host === '[::1]' ||
    host.startsWith('[::1]:')
  );
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

export interface BlackboardServerHandle {
  server: http.Server;
  port: number;
  broadcast: (msg: BroadcastMessage) => void;
  close: () => Promise<void>;
}

export async function startBlackboardHttpServer(opts: {
  db: BlackboardDB;
  getEngine: () => BlackboardEngine;
  port?: number;
  webDistDir?: string;
}): Promise<BlackboardServerHandle> {
  const { db, getEngine } = opts;
  const wsClients = new Set<WebSocket>();

  const defaultWebDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../web'
  );
  const webDistDir = opts.webDistDir ?? defaultWebDir;

  const broadcast = (msg: BroadcastMessage) => {
    const raw = JSON.stringify(msg);
    for (const client of wsClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Host not allowed' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      // ---- Streamable HTTP MCP Endpoint ----
      if (pathname === '/mcp') {
        const agentId = url.searchParams.get('agent') ?? (req.headers['x-blackboard-agent'] as string | undefined);
        const projectId = url.searchParams.get('project') ?? (req.headers['x-blackboard-project'] as string | undefined);
        const body = method === 'POST' ? await readJsonBody(req) : undefined;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        const mcpServer = createBlackboardMcpServer(db, getEngine(), { agentId, projectId });
        res.on('close', () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      // ---- Internal / Stdio Bridge Tool Endpoint ----
      if (pathname === '/api/mcp-tool' && method === 'POST') {
        const body = await readJsonBody(req);
        const tool = String(body.tool ?? '');
        const args = (body.args && typeof body.args === 'object' ? body.args : {}) as Record<string, unknown>;
        const ctx = (body.context && typeof body.context === 'object' ? body.context : {}) as {
          agentId?: string;
          projectId?: string;
        };
        const result = executeBlackboardTool(db, getEngine(), tool, args, ctx);
        sendJson(res, result.isError ? 400 : 200, result);
        return;
      }

      if (pathname === '/api/health' && method === 'GET') {
        sendJson(res, 200, { ok: true, homeDir: db.homeDir });
        return;
      }

      // ---- Projects ----
      if (pathname === '/api/projects' && method === 'GET') {
        sendJson(res, 200, { projects: db.listProjects() });
        return;
      }

      if (pathname === '/api/projects' && method === 'POST') {
        const body = await readJsonBody(req);
        const name = String(body.name ?? '').trim();
        const workspaceDir = String(body.workspaceDir ?? '').trim();
        if (!name || !workspaceDir) {
          sendJson(res, 400, { error: 'name and workspaceDir are required' });
          return;
        }
        const project = db.createProject({
          name,
          goal: String(body.goal ?? ''),
          workspaceDir,
          mirrorInWorkspace: Boolean(body.mirrorInWorkspace),
          maxAutoHops: typeof body.maxAutoHops === 'number' ? body.maxAutoHops : 2,
        });
        // Create default reviewer & executor for new project
        db.createAgent({
          id: `${project.id}_reviewer`,
          projectId: project.id,
          name: 'Reviewer (Droid / Claude)',
          role: 'reviewer',
          harness: 'droid',
          model: 'claude-opus-5-5',
          reasoningEffort: 'high',
          permissionMode: 'medium',
        });
        db.createAgent({
          id: `${project.id}_executor`,
          projectId: project.id,
          name: 'Executor (Codex)',
          role: 'executor',
          harness: 'codex',
          model: '',
          reasoningEffort: 'high',
          permissionMode: 'approve-for-me',
        });
        getEngine().invalidate(project.id);
        sendJson(res, 201, { project });
        return;
      }

      const projSnapMatch = pathname.match(/^\/api\/projects\/([^/]+)\/snapshot$/);
      if (projSnapMatch && method === 'GET') {
        const snap = db.getProjectSnapshot(projSnapMatch[1]);
        if (!snap) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        sendJson(res, 200, snap);
        return;
      }

      const projMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = db.updateProject(projMatch[1], {
          name: typeof body.name === 'string' ? body.name : undefined,
          goal: typeof body.goal === 'string' ? body.goal : undefined,
          workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
          mirrorInWorkspace:
            typeof body.mirrorInWorkspace === 'boolean' ? body.mirrorInWorkspace : undefined,
          stage: typeof body.stage === 'string' ? (body.stage as ProjectStage) : undefined,
          maxAutoHops: typeof body.maxAutoHops === 'number' ? body.maxAutoHops : undefined,
        });
        if (!updated) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        db.recordEvent({
          projectId: updated.id,
          type: 'project.updated',
          actor: 'human',
          entityKind: 'project',
          entityId: updated.id,
          payload: { workspaceDir: updated.workspaceDir, stage: updated.stage },
        });
        getEngine().invalidate(updated.id);
        sendJson(res, 200, { project: updated, workspaceExists: fs.existsSync(updated.workspaceDir) });
        return;
      }

      // ---- Agents ----
      if (pathname === '/api/agents' && method === 'POST') {
        const body = await readJsonBody(req);
        const projectId = String(body.projectId ?? '');
        const name = String(body.name ?? '').trim();
        const role = String(body.role ?? 'reviewer').trim();
        const harness = String(body.harness ?? 'droid') as HarnessType;
        if (!projectId || !name) {
          sendJson(res, 400, { error: 'projectId and name are required' });
          return;
        }
        const agent = db.createAgent({
          projectId,
          name,
          role,
          harness,
          model: typeof body.model === 'string' ? body.model : '',
          reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : '',
          permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
          systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : '',
        });
        getEngine().invalidate(projectId);
        sendJson(res, 201, { agent });
        return;
      }

      const agentWakeMatch = pathname.match(/^\/api\/agents\/([^/]+)\/wake$/);
      if (agentWakeMatch && method === 'POST') {
        const agent = db.getAgent(agentWakeMatch[1]);
        if (!agent) {
          sendJson(res, 404, { error: 'Agent not found' });
          return;
        }
        const body = await readJsonBody(req);
        const instruction = String(body.instruction ?? 'Check the blackboard via bb_get_brief and handle pending work.');
        void getEngine().wakeAgent({
          projectId: agent.projectId,
          agentId: agent.id,
          triggerEvent: 'human.manual_wake',
          instruction,
          hopCount: 0,
        });
        sendJson(res, 202, { ok: true, agentId: agent.id });
        return;
      }

      const agentAbortMatch = pathname.match(/^\/api\/agents\/([^/]+)\/abort$/);
      if (agentAbortMatch && method === 'POST') {
        const aborted = getEngine().abortAgent(agentAbortMatch[1]);
        sendJson(res, 200, { aborted });
        return;
      }

      const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
      if (agentMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = db.updateAgent(agentMatch[1], {
          name: typeof body.name === 'string' ? body.name : undefined,
          role: typeof body.role === 'string' ? body.role : undefined,
          harness: typeof body.harness === 'string' ? (body.harness as HarnessType) : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          reasoningEffort:
            typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
          permissionMode:
            typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
          systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined,
          nativeSessionId:
            body.nativeSessionId === null || typeof body.nativeSessionId === 'string'
              ? body.nativeSessionId
              : undefined,
        });
        if (!updated) {
          sendJson(res, 404, { error: 'Agent not found' });
          return;
        }
        getEngine().invalidate(updated.projectId);
        sendJson(res, 200, { agent: updated });
        return;
      }

      // ---- Proposals ----
      if (pathname === '/api/proposals' && method === 'POST') {
        const body = await readJsonBody(req);
        const projectId = String(body.projectId ?? '');
        const planBody = String(body.body ?? '').trim();
        const rawTitle = String(body.title ?? '').trim();
        const firstLine =
          planBody
            .split('\n')
            .map((l) => l.replace(/^#+\s*/, '').trim())
            .find(Boolean) ?? '';
        const title = (rawTitle || firstLine).slice(0, 72);
        if (!projectId || !title || !planBody) {
          sendJson(res, 400, { error: 'projectId and body are required' });
          return;
        }
        const { proposal, reviewRequested } = createOrUpdateDraftProposal(db, {
          projectId,
          title,
          hypothesis: typeof body.hypothesis === 'string' ? body.hypothesis : '',
          body: planBody,
          acceptanceCriteria:
            typeof body.acceptanceCriteria === 'string' ? body.acceptanceCriteria : '',
          scopeBounds: typeof body.scopeBounds === 'string' ? body.scopeBounds : '',
          authorAgentId: typeof body.authorAgentId === 'string' ? body.authorAgentId : 'human',
          reviewerAgentId:
            typeof body.reviewerAgentId === 'string' ? body.reviewerAgentId : undefined,
          executorAgentId:
            typeof body.executorAgentId === 'string' ? body.executorAgentId : undefined,
          requestReviewFrom:
            typeof body.requestReviewFrom === 'string' ? body.requestReviewFrom : undefined,
        });
        if (reviewRequested) {
          getEngine().handleProposalReviewRequested(proposal);
        } else {
          getEngine().invalidate(projectId);
        }
        sendJson(res, 201, { proposal, reviewRequested });
        return;
      }

      const propActionMatch = pathname.match(
        /^\/api\/proposals\/([^/]+)\/(request-review|freeze|return-draft|reject|complete)$/
      );
      if (propActionMatch && method === 'POST') {
        const [, propId, action] = propActionMatch;
        const body = await readJsonBody(req);
        if (action === 'request-review') {
          const proposal = requestProposalReview(
            db,
            propId,
            typeof body.reviewerAgentId === 'string' ? body.reviewerAgentId : null,
            'human'
          );
          getEngine().handleProposalReviewRequested(proposal);
          sendJson(res, 200, { proposal });
          return;
        }
        if (action === 'freeze') {
          const resFreeze = db.transaction(() => {
            const frozen = freezeProposal(db, {
              proposalId: propId,
              humanActor: 'human',
              wakeExecutor: body.wakeExecutor !== false,
              executorAgentId:
                typeof body.executorAgentId === 'string' ? body.executorAgentId : undefined,
              autoCreateDefaultTask: body.autoCreateDefaultTask !== false,
            });
            if (body.wakeExecutor !== false) {
              getEngine().handleProposalFrozen(frozen.proposal);
            } else {
              getEngine().invalidate(frozen.proposal.projectId);
            }
            return frozen;
          });
          sendJson(res, 200, resFreeze);
          return;
        }
        if (action === 'return-draft') {
          const proposal = returnProposalToDraft(db, propId, String(body.reason ?? ''), 'human');
          getEngine().invalidate(proposal.projectId);
          sendJson(res, 200, { proposal });
          return;
        }
        if (action === 'reject') {
          const proposal = rejectProposal(db, propId, String(body.reason ?? ''), 'human');
          getEngine().invalidate(proposal.projectId);
          sendJson(res, 200, { proposal });
          return;
        }
        if (action === 'complete') {
          const proposal = completeProposal(db, propId, 'human');
          getEngine().invalidate(proposal.projectId);
          sendJson(res, 200, { proposal });
          return;
        }
      }

      // ---- Amendments ----
      const amdMatch = pathname.match(/^\/api\/amendments\/([^/]+)\/resolve$/);
      if (amdMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const result = db.transaction(() => resolveAmendment(db, {
          amendmentId: amdMatch[1],
          approve: Boolean(body.approve),
          resolutionNote: typeof body.resolutionNote === 'string' ? body.resolutionNote : undefined,
          humanActor: 'human',
        }));
        getEngine().invalidate(result.amendment.projectId);
        sendJson(res, 200, result);
        return;
      }

      // ---- Tasks ----
      if (pathname === '/api/tasks' && method === 'POST') {
        const body = await readJsonBody(req);
        const projectId = String(body.projectId ?? '');
        const title = String(body.title ?? '').trim();
        if (!projectId || !title) {
          sendJson(res, 400, { error: 'projectId and title are required' });
          return;
        }
        const proposalId = typeof body.proposalId === 'string' ? body.proposalId : null;
        if (proposalId && db.getProposal(proposalId)?.projectId !== projectId) {
          throw new BlackboardError('VALIDATION_ERROR', '任务必须与所属方案位于同一项目。');
        }
        const id = newId('task');
        const projectTasks = db.listTasks(projectId);
        const localTasks = projectTasks.filter(t => t.proposalId === proposalId);
        const dependsOn = resolveTaskDependencyRefs(Array.isArray(body.dependsOn) ? body.dependsOn.map(String) : [],
          [...localTasks, { id, title }], projectTasks);
        validateTaskDependencies([{ id, title, dependsOn }], projectTasks);
        const status = (body.status as TaskStatus) ?? 'ready';
        const inputsReady = taskInputsReady(db, { projectId, proposalId, dependsOn });
        const task = db.insertTask({
          id, projectId, proposalId,
          title,
          description: typeof body.description === 'string' ? body.description : '',
          acceptanceCriteria:
            typeof body.acceptanceCriteria === 'string' ? body.acceptanceCriteria : '',
          assigneeAgentId:
            typeof body.assigneeAgentId === 'string' ? body.assigneeAgentId : null,
          dependsOn,
          status: !inputsReady && ['ready', 'running', 'watching_job'].includes(status) ? 'pending' : status,
          createdBy: 'human',
        });
        getEngine().invalidate(projectId);
        sendJson(res, 201, { task });
        return;
      }

      const taskActionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/(update|wake)$/);
      if (taskActionMatch && method === 'POST') {
        const [, taskId, action] = taskActionMatch;
        const body = await readJsonBody(req);
        if (action === 'update') {
          const result = db.transaction(() => {
            const transition = updateTaskState(db, {
              taskId,
              actor: 'human',
              humanDecision: true,
              status: (body.status as TaskStatus) ?? 'done',
              outcome: (body.outcome as TaskOutcome) ?? undefined,
              summary: typeof body.summary === 'string' ? body.summary : undefined,
              artifactPaths: Array.isArray(body.artifactPaths)
                ? body.artifactPaths.map(String)
                : undefined,
            });
            getEngine().dispatchTasks(transition.unlockedTasks, 'task.dependencies_met', 0);
            if (transition.justCompleted) {
              getEngine().handleTaskCompleted(transition.task);
            }
            return transition;
          });
          getEngine().invalidate(result.task.projectId);
          sendJson(res, 200, result);
          return;
        }
        const task = db.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'Task not found' });
          return;
        }
        requireTaskInputs(db, task);
        const agentId =
          (typeof body.agentId === 'string' && body.agentId) ||
          task.assigneeAgentId ||
          db.findAgentByRole(task.projectId, 'executor')?.id;
        if (!agentId) {
          sendJson(res, 400, { error: 'No assignee or executor agent found' });
          return;
        }
        void getEngine().wakeAgent({
          projectId: task.projectId,
          agentId,
          triggerEvent: 'human.task_wake',
          entityKind: 'task',
          entityId: task.id,
          hopCount: 0,
          instruction: `人类要求你处理任务 ${task.id}（${task.title}）。请调用 bb_get_item(kind="task", id="${task.id}") 与相关冻结方案并执行，完成后更新任务状态。`,
        });
        sendJson(res, 202, { ok: true, agentId });
        return;
      }

      // ---- Messages ----
      if (pathname === '/api/messages' && method === 'POST') {
        const body = await readJsonBody(req);
        const projectId = String(body.projectId ?? '');
        const summary = String(body.summary ?? '').trim();
        if (!projectId || !summary) {
          sendJson(res, 400, { error: 'projectId and summary are required' });
          return;
        }
        const msg = db.insertMessage({
          projectId,
          proposalId: typeof body.proposalId === 'string' ? body.proposalId : null,
          taskId: typeof body.taskId === 'string' ? body.taskId : null,
          fromAgentId: 'human',
          toAgentId: typeof body.toAgentId === 'string' ? body.toAgentId : null,
          kind: (body.kind as 'note') ?? 'note',
          summary,
          body: typeof body.body === 'string' ? body.body : '',
          artifactPaths: Array.isArray(body.artifactPaths) ? body.artifactPaths.map(String) : [],
        });
        if (body.wakeTarget && msg.toAgentId) {
          void getEngine().wakeAgent({
            projectId,
            agentId: msg.toAgentId,
            triggerEvent: 'human.message',
            entityKind: 'message',
            entityId: msg.id,
            hopCount: 0,
            instruction: `人类向你发送了黑板消息：「${msg.summary}」\n${msg.body}\n请查看黑板最新状态并回复或处理。`,
          });
        }
        getEngine().invalidate(projectId);
        sendJson(res, 201, { message: msg });
        return;
      }

      const msgResolveMatch = pathname.match(/^\/api\/messages\/([^/]+)\/resolve$/);
      if (msgResolveMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const resolved = body.resolved !== false;
        const msg = db.resolveMessage(msgResolveMatch[1], resolved);
        if (!msg) {
          sendJson(res, 404, { error: 'Message not found' });
          return;
        }
        getEngine().invalidate(msg.projectId);
        sendJson(res, 200, { message: msg });
        return;
      }

      // ---- Human Requests ----
      const hreqMatch = pathname.match(/^\/api\/human-requests\/([^/]+)\/resolve$/);
      if (hreqMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const request = db.getHumanRequest(hreqMatch[1]);
        if (!request) throw new BlackboardError('NOT_FOUND', 'Human request not found');
        const resolution = String(body.resolution ?? '').trim();
        if (!resolution) throw new BlackboardError('VALIDATION_ERROR', '请输入裁决内容。');
        if (request.status === 'resolved') {
          if (request.resolution !== resolution) throw new BlackboardError('INVALID_TRANSITION', '此请求已有裁决。');
          sendJson(res, 200, { humanRequest: request });
          return;
        }
        const resolved = db.transaction(() => {
          const answer = db.resolveHumanRequest(request.id, resolution)!;
          const agent = db.getAgent(answer.agentId);
          if (agent?.projectId === answer.projectId) {
            if (agent.status === 'waiting_human' && !db.listHumanRequests(answer.projectId)
              .some(h => h.agentId === agent.id && h.status === 'open')) {
              db.updateAgent(agent.id, { status: 'sleeping' });
            }
            if (body.resume ?? (resolution !== 'Handled by human')) {
              void getEngine().wakeAgent({
                projectId: answer.projectId, agentId: agent.id, triggerEvent: 'human.decision',
                entityKind: 'human_request', entityId: answer.id, hopCount: 0,
                instruction: [
                  `人类已答复「${answer.topic}」：${resolution}`,
                  answer.details,
                  answer.proposalId && `关联方案：${answer.proposalId}`,
                  answer.taskId && `关联任务：${answer.taskId}`,
                  '请按裁决处理；最近裁决可从 bb_get_brief 的 recentDecisions 读取。',
                ].filter(Boolean).join('\n'),
              });
            }
          }
          return answer;
        });
        getEngine().invalidate(resolved.projectId);
        sendJson(res, 200, { humanRequest: resolved });
        return;
      }

      // ---- Run Logs ----
      const runLogMatch = pathname.match(/^\/api\/runs\/([^/]+)\/log$/);
      if (runLogMatch && method === 'GET') {
        const run = db.getRun(runLogMatch[1]);
        if (!run) {
          sendJson(res, 404, { error: 'Run not found' });
          return;
        }
        const content = fs.existsSync(run.logPath) ? fs.readFileSync(run.logPath, 'utf8') : '';
        sendJson(res, 200, { run, content });
        return;
      }

      // ---- Static Web UI ----
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const candidate = path.resolve(webDistDir, rel);
        if (candidate.startsWith(webDistDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          const ext = path.extname(candidate);
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
          fs.createReadStream(candidate).pipe(res);
          return;
        }
        const fallback = path.join(webDistDir, 'index.html');
        if (fs.existsSync(fallback)) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          fs.createReadStream(fallback).pipe(res);
          return;
        }
        sendJson(res, 404, { error: 'Web UI not built yet. Run pnpm build:web.' });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof BlackboardError) {
        sendJson(res, err.code === 'NOT_FOUND' ? 404 : 409, {
          code: err.code,
          error: err.message,
        });
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    wsClients.add(ws);
    ws.on('close', () => wsClients.delete(ws));
  });

  const desiredPort = opts.port ?? Number(process.env.BLACKBOARD_PORT ?? 4310);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(desiredPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : desiredPort;

  return {
    server,
    port: actualPort,
    broadcast,
    close: async () => {
      for (const ws of wsClients) ws.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
