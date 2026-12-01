import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import type { WakeRequest } from './router.js';
import type {
  AgentConfig,
  AgentStatus,
  Amendment,
  AmendmentStatus,
  AuditEvent,
  HarnessType,
  HumanRequest,
  Job,
  JobStatus,
  Message,
  MessageKind,
  Project,
  ProjectSnapshot,
  ProjectStage,
  Proposal,
  ProposalStatus,
  ReviewVerdict,
  RunRecord,
  RunStatus,
  Task,
  TaskOutcome,
  TaskStatus,
} from '../shared/types.js';

export function resolveBlackboardHome(override?: string): string {
  if (override && override.trim()) return path.resolve(override.trim());
  if (process.env.BLACKBOARD_HOME && process.env.BLACKBOARD_HOME.trim()) {
    return path.resolve(process.env.BLACKBOARD_HOME.trim());
  }
  return path.join(os.homedir(), '.a2a-blackboard');
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function resolveTaskDependencyRefs(
  rawDeps: string[],
  primaryTasks: Array<{ id: string; title: string }>,
  fallbackTasks: Array<{ id: string; title: string }> = []
): string[] {
  const knownIds = new Set<string>([
    ...primaryTasks.map((t) => t.id),
    ...fallbackTasks.map((t) => t.id),
  ]);
  const seen = new Set<string>();
  const resolved: string[] = [];

  for (const raw of rawDeps) {
    const dep = raw.trim();
    if (!dep) continue;
    let id: string | null = knownIds.has(dep) ? dep : null;
    if (!id) {
      const normalized = dep.toLowerCase();
      const exactTitle = (t: { title: string }) => t.title.trim().toLowerCase() === normalized;
      let matches = primaryTasks.filter(exactTitle);
      if (matches.length === 0) {
        if (/^[a-z]+\d+$/.test(normalized)) {
          matches = primaryTasks.filter(t => t.title.trim().toLowerCase().match(/^([a-z]+\d+)\b/)?.[1] === normalized);
        }
      }
      if (matches.length === 0) matches = fallbackTasks.filter(exactTitle);
      if (matches.length === 1) id = matches[0].id;
    }
    const finalId = id ?? dep;
    if (seen.has(finalId)) continue;
    seen.add(finalId);
    resolved.push(finalId);
  }

  return resolved;
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `project-${Date.now().toString(36)}`;
}

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export class BlackboardDB {
  private runtimeLock?: DatabaseSync;
  public readonly homeDir: string;
  public readonly logsDir: string;
  public readonly mirrorsDir: string;
  public readonly db: DatabaseSync;

  constructor(homeDir?: string) {
    this.homeDir = resolveBlackboardHome(homeDir);
    this.logsDir = path.join(this.homeDir, 'logs');
    this.mirrorsDir = path.join(this.homeDir, 'mirrors');
    fs.mkdirSync(this.homeDir, { recursive: true });
    fs.mkdirSync(this.logsDir, { recursive: true });
    fs.mkdirSync(this.mirrorsDir, { recursive: true });

    const dbPath = path.join(this.homeDir, 'blackboard.db');
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  // SQLite releases this exclusive lock even if the server process crashes.
  acquireRuntimeLock(): void {
    const lock = new DatabaseSync(path.join(this.homeDir, 'runtime.lock'));
    try {
      lock.exec('BEGIN EXCLUSIVE');
      this.runtimeLock = lock;
    } catch (err) {
      lock.close();
      throw new Error('此黑板数据目录已有服务运行，无法同时接管队列。', { cause: err });
    }
  }

  transaction<T>(operation: () => T): T {
    if (this.db.isTransaction) return operation();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.db.close();
    this.runtimeLock?.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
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

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT '',
        permission_mode TEXT NOT NULL DEFAULT '',
        extra_args_json TEXT NOT NULL DEFAULT '[]',
        system_prompt TEXT NOT NULL DEFAULT '',
        native_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'sleeping',
        last_error TEXT,
        last_run_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL DEFAULT 1,
        parent_proposal_id TEXT,
        title TEXT NOT NULL,
        hypothesis TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        scope_bounds TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft',
        author_agent_id TEXT NOT NULL,
        reviewer_agent_id TEXT,
        executor_agent_id TEXT,
        review_verdict TEXT,
        review_summary TEXT,
        objections_json TEXT NOT NULL DEFAULT '[]',
        suggestions_json TEXT NOT NULL DEFAULT '[]',
        frozen_at TEXT,
        frozen_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS amendments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
        requested_by_agent_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        proposed_diff TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        resolution_note TEXT,
        resolved_by TEXT,
        resulting_proposal_id TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        proposal_id TEXT REFERENCES proposals(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        assignee_agent_id TEXT,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        outcome TEXT,
        summary TEXT,
        artifact_paths_json TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        proposal_id TEXT,
        task_id TEXT,
        from_agent_id TEXT NOT NULL,
        to_agent_id TEXT,
        kind TEXT NOT NULL,
        outcome TEXT,
        summary TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        artifact_paths_json TEXT NOT NULL DEFAULT '[]',
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        registered_by_agent_id TEXT NOT NULL,
        pid INTEGER,
        command TEXT,
        log_path TEXT NOT NULL,
        done_marker TEXT,
        error_patterns_json TEXT NOT NULL DEFAULT '[]',
        origin_hop_count INTEGER NOT NULL DEFAULT 1,
        check_interval_sec INTEGER NOT NULL DEFAULT 15,
        report_interval_sec INTEGER NOT NULL DEFAULT 600,
        max_runtime_sec INTEGER NOT NULL DEFAULT 86400,
        status TEXT NOT NULL DEFAULT 'running',
        matched_error TEXT,
        last_log_tail TEXT NOT NULL DEFAULT '',
        last_log_offset INTEGER NOT NULL DEFAULT 0,
        last_reported_at TEXT,
        last_checked_at TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE TABLE IF NOT EXISTS pending_wakes (
        id TEXT PRIMARY KEY,
        request_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        trigger_event TEXT NOT NULL,
        prompt_summary TEXT NOT NULL,
        harness TEXT NOT NULL,
        native_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        log_path TEXT NOT NULL,
        output_summary TEXT,
        error TEXT,
        hop_count INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE TABLE IF NOT EXISTS human_requests (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        proposal_id TEXT,
        task_id TEXT,
        topic TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        options_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'open',
        resolution TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        actor TEXT NOT NULL,
        entity_kind TEXT,
        entity_id TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
    `);

    const jobCols = this.db.prepare('PRAGMA table_info(jobs)').all();
    if (!jobCols.some(c => c.name === 'origin_hop_count')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN origin_hop_count INTEGER NOT NULL DEFAULT 1');
    }
    const agentCols = this.db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
    if (!agentCols.some((c) => c.name === 'reasoning_effort')) {
      this.db.exec("ALTER TABLE agents ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT ''");
    }
  }

  ensureDefaultProject(defaultWorkspaceDir: string): Project {
    const existing = this.listProjects();
    if (existing.length > 0) return existing[0];

    const project = this.createProject({
      name: 'Research Blackboard',
      goal: 'Coordinate multi-agent research discussion, review, frozen execution, and result evaluation.',
      workspaceDir: defaultWorkspaceDir,
    });

    this.createAgent({
      id: `${project.id}_reviewer`,
      projectId: project.id,
      name: 'Reviewer (Droid / Claude)',
      role: 'reviewer',
      harness: 'droid',
      model: 'claude-opus-5-5',
      reasoningEffort: 'high',
      permissionMode: 'medium',
      systemPrompt:
        '你是独立科研审查员。负责审查研究假设与实验设计、提出质疑与改进建议，并在实验完成后独立复核正/负结果与证据文件。绝不越权修改已冻结方案。',
    });

    this.createAgent({
      id: `${project.id}_executor`,
      projectId: project.id,
      name: 'Executor (Codex)',
      role: 'executor',
      harness: 'codex',
      model: '',
      reasoningEffort: 'high',
      permissionMode: 'approve-for-me',
      systemPrompt:
        '你是科研实验执行者。严格按照已冻结方案和授权边界编写代码、运行实验或登记长耗时实验 Job。若低分、空召回或假设被否定，如实标记为 negative 结果交由复审，禁止擅自更改冻结实验设计。',
    });

    return project;
  }

  private mapProject(row: Record<string, unknown>): Project {
    return {
      id: String(row.id),
      name: String(row.name),
      slug: String(row.slug),
      goal: String(row.goal ?? ''),
      workspaceDir: String(row.workspace_dir),
      mirrorInWorkspace: Number(row.mirror_in_workspace) === 1,
      stage: String(row.stage) as ProjectStage,
      maxAutoHops: Number(row.max_auto_hops ?? 2),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapAgent(row: Record<string, unknown>): AgentConfig {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      role: String(row.role),
      harness: String(row.harness) as HarnessType,
      model: String(row.model ?? ''),
      reasoningEffort: String(row.reasoning_effort ?? ''),
      permissionMode: String(row.permission_mode ?? ''),
      extraArgs: parseJsonArray(row.extra_args_json),
      systemPrompt: String(row.system_prompt ?? ''),
      nativeSessionId: row.native_session_id ? String(row.native_session_id) : null,
      status: String(row.status) as AgentStatus,
      lastError: row.last_error ? String(row.last_error) : null,
      lastRunId: row.last_run_id ? String(row.last_run_id) : null,
      updatedAt: String(row.updated_at),
    };
  }

  private mapProposal(row: Record<string, unknown>): Proposal {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      version: Number(row.version),
      parentProposalId: row.parent_proposal_id ? String(row.parent_proposal_id) : null,
      title: String(row.title),
      hypothesis: String(row.hypothesis ?? ''),
      body: String(row.body),
      acceptanceCriteria: String(row.acceptance_criteria ?? ''),
      scopeBounds: String(row.scope_bounds ?? ''),
      status: String(row.status) as ProposalStatus,
      authorAgentId: String(row.author_agent_id),
      reviewerAgentId: row.reviewer_agent_id ? String(row.reviewer_agent_id) : null,
      executorAgentId: row.executor_agent_id ? String(row.executor_agent_id) : null,
      reviewVerdict: row.review_verdict ? (String(row.review_verdict) as ReviewVerdict) : null,
      reviewSummary: row.review_summary ? String(row.review_summary) : null,
      objections: parseJsonArray(row.objections_json),
      suggestions: parseJsonArray(row.suggestions_json),
      frozenAt: row.frozen_at ? String(row.frozen_at) : null,
      frozenBy: row.frozen_by ? String(row.frozen_by) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapAmendment(row: Record<string, unknown>): Amendment {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      proposalId: String(row.proposal_id),
      requestedByAgentId: String(row.requested_by_agent_id),
      reason: String(row.reason),
      proposedDiff: String(row.proposed_diff),
      status: String(row.status) as AmendmentStatus,
      resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
      resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
      resultingProposalId: row.resulting_proposal_id ? String(row.resulting_proposal_id) : null,
      createdAt: String(row.created_at),
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    };
  }

  private mapTask(row: Record<string, unknown>): Task {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      proposalId: row.proposal_id ? String(row.proposal_id) : null,
      title: String(row.title),
      description: String(row.description ?? ''),
      acceptanceCriteria: String(row.acceptance_criteria ?? ''),
      assigneeAgentId: row.assignee_agent_id ? String(row.assignee_agent_id) : null,
      dependsOn: parseJsonArray(row.depends_on_json),
      status: String(row.status) as TaskStatus,
      outcome: row.outcome ? (String(row.outcome) as TaskOutcome) : null,
      summary: row.summary ? String(row.summary) : null,
      artifactPaths: parseJsonArray(row.artifact_paths_json),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapMessage(row: Record<string, unknown>): Message {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      proposalId: row.proposal_id ? String(row.proposal_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      fromAgentId: String(row.from_agent_id),
      toAgentId: row.to_agent_id ? String(row.to_agent_id) : null,
      kind: String(row.kind) as MessageKind,
      outcome: row.outcome ? (String(row.outcome) as TaskOutcome) : null,
      summary: String(row.summary),
      body: String(row.body ?? ''),
      artifactPaths: parseJsonArray(row.artifact_paths_json),
      resolved: Number(row.resolved) === 1,
      createdAt: String(row.created_at),
    };
  }

  private mapJob(row: Record<string, unknown>): Job {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      taskId: String(row.task_id),
      registeredByAgentId: String(row.registered_by_agent_id),
      originHopCount: Number(row.origin_hop_count),
      pid: row.pid !== null && row.pid !== undefined ? Number(row.pid) : null,
      command: row.command ? String(row.command) : null,
      logPath: String(row.log_path),
      doneMarker: row.done_marker ? String(row.done_marker) : null,
      errorPatterns: parseJsonArray(row.error_patterns_json),
      checkIntervalSec: Number(row.check_interval_sec ?? 15),
      reportIntervalSec: Number(row.report_interval_sec ?? 600),
      maxRuntimeSec: Number(row.max_runtime_sec ?? 86400),
      status: String(row.status) as JobStatus,
      matchedError: row.matched_error ? String(row.matched_error) : null,
      lastLogTail: String(row.last_log_tail ?? ''),
      lastLogOffset: Number(row.last_log_offset ?? 0),
      lastReportedAt: row.last_reported_at ? String(row.last_reported_at) : null,
      lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : null,
      startedAt: String(row.started_at),
      endedAt: row.ended_at ? String(row.ended_at) : null,
    };
  }

  private mapRun(row: Record<string, unknown>): RunRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      agentId: String(row.agent_id),
      triggerEvent: String(row.trigger_event),
      promptSummary: String(row.prompt_summary),
      harness: String(row.harness) as HarnessType,
      nativeSessionId: row.native_session_id ? String(row.native_session_id) : null,
      status: String(row.status) as RunStatus,
      logPath: String(row.log_path),
      outputSummary: row.output_summary ? String(row.output_summary) : null,
      error: row.error ? String(row.error) : null,
      hopCount: Number(row.hop_count ?? 0),
      startedAt: String(row.started_at),
      endedAt: row.ended_at ? String(row.ended_at) : null,
    };
  }

  private mapHumanRequest(row: Record<string, unknown>): HumanRequest {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      agentId: String(row.agent_id),
      proposalId: row.proposal_id ? String(row.proposal_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      topic: String(row.topic),
      details: String(row.details ?? ''),
      options: parseJsonArray(row.options_json),
      status: String(row.status) as 'open' | 'resolved',
      resolution: row.resolution ? String(row.resolution) : null,
      createdAt: String(row.created_at),
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    };
  }

  private mapEvent(row: Record<string, unknown>): AuditEvent {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      type: String(row.type),
      actor: String(row.actor),
      entityKind: row.entity_kind ? String(row.entity_kind) : null,
      entityId: row.entity_id ? String(row.entity_id) : null,
      payload: parseJsonObject(row.payload_json),
      createdAt: String(row.created_at),
    };
  }

  // ---- Projects ----
  listProjects(): Project[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as Record<
      string,
      unknown
    >[];
    return rows.map((r) => this.mapProject(r));
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProject(row) : null;
  }

  createProject(input: {
    id?: string;
    name: string;
    goal?: string;
    workspaceDir: string;
    mirrorInWorkspace?: boolean;
    maxAutoHops?: number;
  }): Project {
    const id = input.id ?? newId('proj');
    const baseSlug = slugify(input.name);
    let slug = baseSlug;
    let suffix = 1;
    while (this.db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(slug)) {
      suffix += 1;
      slug = `${baseSlug}-${suffix}`;
    }
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO projects (id, name, slug, goal, workspace_dir, mirror_in_workspace, stage, max_auto_hops, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'exploring', ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        slug,
        input.goal ?? '',
        path.resolve(input.workspaceDir),
        input.mirrorInWorkspace ? 1 : 0,
        input.maxAutoHops ?? 2,
        ts,
        ts
      );
    return this.getProject(id)!;
  }

  updateProject(
    id: string,
    patch: Partial<{
      name: string;
      goal: string;
      workspaceDir: string;
      mirrorInWorkspace: boolean;
      stage: ProjectStage;
      maxAutoHops: number;
    }>
  ): Project | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE projects
         SET name = ?, goal = ?, workspace_dir = ?, mirror_in_workspace = ?, stage = ?, max_auto_hops = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.goal ?? existing.goal,
        patch.workspaceDir ? path.resolve(patch.workspaceDir) : existing.workspaceDir,
        patch.mirrorInWorkspace !== undefined
          ? patch.mirrorInWorkspace
            ? 1
            : 0
          : existing.mirrorInWorkspace
            ? 1
            : 0,
        patch.stage ?? existing.stage,
        patch.maxAutoHops ?? existing.maxAutoHops,
        ts,
        id
      );
    return this.getProject(id);
  }

  // ---- Agents ----
  listAgents(projectId: string): AgentConfig[] {
    const rows = this.db
      .prepare('SELECT * FROM agents WHERE project_id = ? ORDER BY role, name')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapAgent(r));
  }

  getAgent(id: string): AgentConfig | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAgent(row) : null;
  }

  findAgentByRole(projectId: string, role: string): AgentConfig | null {
    const row = this.db
      .prepare('SELECT * FROM agents WHERE project_id = ? AND role = ? LIMIT 1')
      .get(projectId, role) as Record<string, unknown> | undefined;
    return row ? this.mapAgent(row) : null;
  }

  createAgent(input: {
    id?: string;
    projectId: string;
    name: string;
    role: string;
    harness: HarnessType;
    model?: string;
    reasoningEffort?: string;
    permissionMode?: string;
    extraArgs?: string[];
    systemPrompt?: string;
  }): AgentConfig {
    const id = input.id ?? newId('agent');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO agents (id, project_id, name, role, harness, model, reasoning_effort, permission_mode, extra_args_json, system_prompt, native_session_id, status, last_error, last_run_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'sleeping', NULL, NULL, ?)`
      )
      .run(
        id,
        input.projectId,
        input.name,
        input.role,
        input.harness,
        input.model ?? '',
        input.reasoningEffort ?? '',
        input.permissionMode ?? (input.harness === 'droid' ? 'medium' : 'approve-for-me'),
        JSON.stringify(input.extraArgs ?? []),
        input.systemPrompt ?? '',
        ts
      );
    return this.getAgent(id)!;
  }

  updateAgent(
    id: string,
    patch: Partial<{
      name: string;
      role: string;
      harness: HarnessType;
      model: string;
      reasoningEffort: string;
      permissionMode: string;
      extraArgs: string[];
      systemPrompt: string;
      nativeSessionId: string | null;
      status: AgentStatus;
      lastError: string | null;
      lastRunId: string | null;
    }>
  ): AgentConfig | null {
    const existing = this.getAgent(id);
    if (!existing) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE agents
         SET name = ?, role = ?, harness = ?, model = ?, reasoning_effort = ?, permission_mode = ?, extra_args_json = ?, system_prompt = ?, native_session_id = ?, status = ?, last_error = ?, last_run_id = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.role ?? existing.role,
        patch.harness ?? existing.harness,
        patch.model ?? existing.model,
        patch.reasoningEffort ?? existing.reasoningEffort,
        patch.permissionMode ?? existing.permissionMode,
        patch.extraArgs ? JSON.stringify(patch.extraArgs) : JSON.stringify(existing.extraArgs),
        patch.systemPrompt ?? existing.systemPrompt,
        patch.nativeSessionId !== undefined ? patch.nativeSessionId : existing.nativeSessionId,
        patch.status ?? existing.status,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        patch.lastRunId !== undefined ? patch.lastRunId : existing.lastRunId,
        ts,
        id
      );
    return this.getAgent(id);
  }

  // ---- Proposals ----
  listProposals(projectId: string): Proposal[] {
    const rows = this.db
      .prepare('SELECT * FROM proposals WHERE project_id = ? ORDER BY updated_at DESC, version DESC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapProposal(r));
  }

  getProposal(id: string): Proposal | null {
    const row = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProposal(row) : null;
  }

  insertProposal(p: Omit<Proposal, 'createdAt' | 'updatedAt'>): Proposal {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO proposals (
          id, project_id, version, parent_proposal_id, title, hypothesis, body,
          acceptance_criteria, scope_bounds, status, author_agent_id, reviewer_agent_id,
          executor_agent_id, review_verdict, review_summary, objections_json, suggestions_json,
          frozen_at, frozen_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        p.id,
        p.projectId,
        p.version,
        p.parentProposalId,
        p.title,
        p.hypothesis,
        p.body,
        p.acceptanceCriteria,
        p.scopeBounds,
        p.status,
        p.authorAgentId,
        p.reviewerAgentId,
        p.executorAgentId,
        p.reviewVerdict,
        p.reviewSummary,
        JSON.stringify(p.objections),
        JSON.stringify(p.suggestions),
        p.frozenAt,
        p.frozenBy,
        ts,
        ts
      );
    return this.getProposal(p.id)!;
  }

  updateProposalRaw(
    id: string,
    patch: Partial<{
      title: string;
      hypothesis: string;
      body: string;
      acceptanceCriteria: string;
      scopeBounds: string;
      status: ProposalStatus;
      reviewerAgentId: string | null;
      executorAgentId: string | null;
      reviewVerdict: ReviewVerdict | null;
      reviewSummary: string | null;
      objections: string[];
      suggestions: string[];
      frozenAt: string | null;
      frozenBy: string | null;
    }>
  ): Proposal | null {
    const cur = this.getProposal(id);
    if (!cur) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE proposals
         SET title = ?, hypothesis = ?, body = ?, acceptance_criteria = ?, scope_bounds = ?,
             status = ?, reviewer_agent_id = ?, executor_agent_id = ?, review_verdict = ?,
             review_summary = ?, objections_json = ?, suggestions_json = ?, frozen_at = ?,
             frozen_by = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.title ?? cur.title,
        patch.hypothesis ?? cur.hypothesis,
        patch.body ?? cur.body,
        patch.acceptanceCriteria ?? cur.acceptanceCriteria,
        patch.scopeBounds ?? cur.scopeBounds,
        patch.status ?? cur.status,
        patch.reviewerAgentId !== undefined ? patch.reviewerAgentId : cur.reviewerAgentId,
        patch.executorAgentId !== undefined ? patch.executorAgentId : cur.executorAgentId,
        patch.reviewVerdict !== undefined ? patch.reviewVerdict : cur.reviewVerdict,
        patch.reviewSummary !== undefined ? patch.reviewSummary : cur.reviewSummary,
        patch.objections ? JSON.stringify(patch.objections) : JSON.stringify(cur.objections),
        patch.suggestions ? JSON.stringify(patch.suggestions) : JSON.stringify(cur.suggestions),
        patch.frozenAt !== undefined ? patch.frozenAt : cur.frozenAt,
        patch.frozenBy !== undefined ? patch.frozenBy : cur.frozenBy,
        ts,
        id
      );
    return this.getProposal(id);
  }

  // ---- Amendments ----
  listAmendments(projectId: string): Amendment[] {
    const rows = this.db
      .prepare('SELECT * FROM amendments WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapAmendment(r));
  }

  getAmendment(id: string): Amendment | null {
    const row = this.db.prepare('SELECT * FROM amendments WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAmendment(row) : null;
  }

  insertAmendment(input: {
    id?: string;
    projectId: string;
    proposalId: string;
    requestedByAgentId: string;
    reason: string;
    proposedDiff: string;
  }): Amendment {
    const id = input.id ?? newId('amd');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO amendments (id, project_id, proposal_id, requested_by_agent_id, reason, proposed_diff, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        id,
        input.projectId,
        input.proposalId,
        input.requestedByAgentId,
        input.reason,
        input.proposedDiff,
        ts
      );
    return this.getAmendment(id)!;
  }

  resolveAmendmentRaw(
    id: string,
    patch: {
      status: AmendmentStatus;
      resolutionNote: string | null;
      resolvedBy: string;
      resultingProposalId: string | null;
    }
  ): Amendment | null {
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE amendments
         SET status = ?, resolution_note = ?, resolved_by = ?, resulting_proposal_id = ?, resolved_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status,
        patch.resolutionNote,
        patch.resolvedBy,
        patch.resultingProposalId,
        ts,
        id
      );
    return this.getAmendment(id);
  }

  // ---- Tasks ----
  listTasks(projectId: string): Task[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTask(row) : null;
  }

  insertTask(input: {
    id?: string;
    projectId: string;
    proposalId?: string | null;
    title: string;
    description?: string;
    acceptanceCriteria?: string;
    assigneeAgentId?: string | null;
    dependsOn?: string[];
    status?: TaskStatus;
    createdBy: string;
  }): Task {
    const id = input.id ?? newId('task');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, project_id, proposal_id, title, description, acceptance_criteria,
          assignee_agent_id, depends_on_json, status, outcome, summary, artifact_paths_json,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.proposalId ?? null,
        input.title,
        input.description ?? '',
        input.acceptanceCriteria ?? '',
        input.assigneeAgentId ?? null,
        JSON.stringify(input.dependsOn ?? []),
        input.status ?? 'pending',
        input.createdBy,
        ts,
        ts
      );
    return this.getTask(id)!;
  }

  moveOpenTasks(previousId: string, approvedId: string): void {
    this.db.prepare("UPDATE tasks SET proposal_id = ?, updated_at = ? WHERE proposal_id = ? AND status != 'done'")
      .run(approvedId, nowIso(), previousId);
  }

  updateTaskRaw(
    id: string,
    patch: Partial<{
      title: string;
      description: string;
      acceptanceCriteria: string;
      assigneeAgentId: string | null;
      status: TaskStatus;
      outcome: TaskOutcome | null;
      summary: string | null;
      artifactPaths: string[];
    }>
  ): Task | null {
    const cur = this.getTask(id);
    if (!cur) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE tasks
         SET title = ?, description = ?, acceptance_criteria = ?, assignee_agent_id = ?,
             status = ?, outcome = ?, summary = ?, artifact_paths_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.title ?? cur.title,
        patch.description ?? cur.description,
        patch.acceptanceCriteria ?? cur.acceptanceCriteria,
        patch.assigneeAgentId !== undefined ? patch.assigneeAgentId : cur.assigneeAgentId,
        patch.status ?? cur.status,
        patch.outcome !== undefined ? patch.outcome : cur.outcome,
        patch.summary !== undefined ? patch.summary : cur.summary,
        patch.artifactPaths
          ? JSON.stringify(patch.artifactPaths)
          : JSON.stringify(cur.artifactPaths),
        ts,
        id
      );
    return this.getTask(id);
  }

  // ---- Messages ----
  listMessages(projectId: string): Message[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE project_id = ? ORDER BY created_at DESC LIMIT 200')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapMessage(r));
  }

  insertMessage(input: {
    id?: string;
    projectId: string;
    proposalId?: string | null;
    taskId?: string | null;
    fromAgentId: string;
    toAgentId?: string | null;
    kind: MessageKind;
    outcome?: TaskOutcome | null;
    summary: string;
    body?: string;
    artifactPaths?: string[];
  }): Message {
    const id = input.id ?? newId('msg');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO messages (
          id, project_id, proposal_id, task_id, from_agent_id, to_agent_id,
          kind, outcome, summary, body, artifact_paths_json, resolved, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        id,
        input.projectId,
        input.proposalId ?? null,
        input.taskId ?? null,
        input.fromAgentId,
        input.toAgentId ?? null,
        input.kind,
        input.outcome ?? null,
        input.summary,
        input.body ?? '',
        JSON.stringify(input.artifactPaths ?? []),
        ts
      );
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapMessage(row);
  }

  resolveMessage(id: string, resolved = true): Message | null {
    this.db.prepare('UPDATE messages SET resolved = ? WHERE id = ?').run(resolved ? 1 : 0, id);
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMessage(row) : null;
  }

  // ---- Jobs ----
  listJobs(projectId: string): Job[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs WHERE project_id = ? ORDER BY started_at DESC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapJob(r));
  }

  listRunningJobs(): Job[] {
    const rows = this.db
      .prepare("SELECT * FROM jobs WHERE status = 'running' ORDER BY started_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapJob(r));
  }

  getJob(id: string): Job | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapJob(row) : null;
  }

  insertJob(input: {
    id?: string;
    projectId: string;
    taskId: string;
    registeredByAgentId: string;
    originHopCount?: number;
    pid?: number | null;
    command?: string | null;
    logPath: string;
    doneMarker?: string | null;
    errorPatterns?: string[];
    checkIntervalSec?: number;
    reportIntervalSec?: number;
    maxRuntimeSec?: number;
  }): Job {
    const id = input.id ?? newId('job');
    const ts = nowIso();
    const defaultPatterns = [
      'CUDA out of memory',
      'OutOfMemoryError',
      'Traceback (most recent call last)',
      'RuntimeError:',
      'Segmentation fault',
    ];
    this.db
      .prepare(
        `INSERT INTO jobs (
          id, project_id, task_id, registered_by_agent_id, pid, command, log_path,
          done_marker, error_patterns_json, check_interval_sec, report_interval_sec,
          max_runtime_sec, status, matched_error, last_log_tail, last_log_offset,
          last_reported_at, last_checked_at, started_at, ended_at, origin_hop_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, '', 0, ?, NULL, ?, NULL, ?)`
      )
      .run(
        id,
        input.projectId,
        input.taskId,
        input.registeredByAgentId,
        input.pid ?? null,
        input.command ?? null,
        input.logPath,
        input.doneMarker ?? null,
        JSON.stringify(
          input.errorPatterns && input.errorPatterns.length > 0
            ? input.errorPatterns
            : defaultPatterns
        ),
        input.checkIntervalSec ?? 15,
        input.reportIntervalSec ?? 600,
        input.maxRuntimeSec ?? 86400,
        ts,
        ts,
        input.originHopCount ?? 1
      );
    return this.getJob(id)!;
  }

  updateJobRaw(
    id: string,
    patch: Partial<{
      status: JobStatus;
      matchedError: string | null;
      lastLogTail: string;
      lastLogOffset: number;
      lastReportedAt: string | null;
      lastCheckedAt: string | null;
      endedAt: string | null;
    }>
  ): Job | null {
    const cur = this.getJob(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE jobs
         SET status = ?, matched_error = ?, last_log_tail = ?, last_log_offset = ?,
             last_reported_at = ?, last_checked_at = ?, ended_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? cur.status,
        patch.matchedError !== undefined ? patch.matchedError : cur.matchedError,
        patch.lastLogTail ?? cur.lastLogTail,
        patch.lastLogOffset ?? cur.lastLogOffset,
        patch.lastReportedAt !== undefined ? patch.lastReportedAt : cur.lastReportedAt,
        patch.lastCheckedAt !== undefined ? patch.lastCheckedAt : cur.lastCheckedAt,
        patch.endedAt !== undefined ? patch.endedAt : cur.endedAt,
        id
      );
    return this.getJob(id);
  }

  queueWake(request: WakeRequest): string {
    const id = newId('wake');
    this.db.prepare('INSERT INTO pending_wakes (id, request_json) VALUES (?, ?)').run(id, JSON.stringify(request));
    return id;
  }

  listQueuedWakes(): { id: string; request: WakeRequest }[] {
    return this.db.prepare('SELECT id, request_json FROM pending_wakes ORDER BY rowid').all()
      .map(row => ({ id: String(row.id), request: JSON.parse(String(row.request_json)) as WakeRequest }));
  }

  dequeueWake(id: string): boolean {
    return this.db.prepare('DELETE FROM pending_wakes WHERE id = ?').run(id).changes === 1;
  }

  recoverInterruptedRuns(): Set<string> {
    const reason = '黑板服务中断，无法确认上一轮的执行结果。请核对产物和日志。';
    return this.transaction(() => {
      const repaired = new Set<string>();
      // Older boards left unfinished work linked to superseded versions.
      const revisions = this.db.prepare(`SELECT old.id AS previous, next.id AS approved FROM proposals old
        JOIN proposals next ON next.parent_proposal_id = old.id AND next.version = old.version + 1
        WHERE old.status = 'superseded' AND next.status IN ('superseded', 'frozen')
        AND (SELECT count(*) FROM proposals sibling WHERE sibling.parent_proposal_id = old.id) = 1
        ORDER BY next.version`).all();
      for (const row of revisions) this.moveOpenTasks(String(row.previous), String(row.approved));
      this.db.prepare(`UPDATE tasks SET status = 'blocked', updated_at = ?
        WHERE status = 'running' AND EXISTS (
          SELECT 1 FROM runs WHERE runs.status = 'running' AND runs.project_id = tasks.project_id
          AND runs.agent_id = tasks.assignee_agent_id
        ) AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.task_id = tasks.id AND jobs.status = 'running')`)
        .run(nowIso());
      this.db.prepare("UPDATE runs SET status = 'aborted', error = ?, ended_at = ? WHERE status = 'running'")
        .run(reason, nowIso());
      this.db.prepare("UPDATE agents SET status = 'error', last_error = ?, updated_at = ? WHERE status = 'running'")
        .run(reason, nowIso());

      // Repair any legacy title/prefix-based dependsOn entries into concrete task IDs.
      const projectRows = this.db.prepare('SELECT id FROM projects').all() as Array<{ id: string }>;
      const updateDepsStmt = this.db.prepare(
        'UPDATE tasks SET depends_on_json = ?, updated_at = ? WHERE id = ?'
      );
      for (const { id: projectId } of projectRows) {
        const projectTasks = this.listTasks(projectId);
        for (const task of projectTasks) {
          if (task.dependsOn.length === 0) continue;
          const primary = task.proposalId
            ? projectTasks.filter((t) => t.proposalId === task.proposalId)
            : projectTasks;
          const nextDeps = resolveTaskDependencyRefs(task.dependsOn, primary, projectTasks);
          const changed =
            nextDeps.length !== task.dependsOn.length ||
            nextDeps.some((dep, idx) => dep !== task.dependsOn[idx]);
          if (changed) {
            updateDepsStmt.run(JSON.stringify(nextDeps), nowIso(), task.id);
            repaired.add(task.id);
          }
        }
      }
      return repaired;
    });
  }

  // Replay only a handoff that would have fired when the dependency or proposal changed.
  // Old freeze events without a recorded dispatch choice can restore readiness only.
  dependencyRecoveryAction(task: Task, repaired: boolean): 'dispatch' | 'ready' | 'skip' {
    const event = this.db.prepare(`SELECT type, json_extract(payload_json, '$.wakeExecutor') AS wake
      FROM events AS e WHERE project_id = ? AND created_at >= ? AND (
        (entity_kind = 'proposal' AND entity_id = ? AND type IN ('proposal.frozen', 'amendment.approved')) OR
        (entity_kind = 'task' AND entity_id = ? AND type = 'task.pending') OR
        (entity_kind = 'task' AND type = 'task.done' AND entity_id IN (SELECT value FROM json_each(?))
          AND (SELECT previous.type FROM events AS previous
            WHERE previous.entity_kind = 'task' AND previous.entity_id = e.entity_id
            AND previous.type LIKE 'task.%' AND previous.rowid < e.rowid
            ORDER BY previous.rowid DESC LIMIT 1) IS NOT 'task.done')
      ) ORDER BY e.rowid DESC LIMIT 1`).get(task.projectId, task.createdAt, task.proposalId, task.id, JSON.stringify(task.dependsOn));
    if (!event) return repaired ? 'ready' : 'skip';
    if (event.type === 'task.pending') return 'skip';
    return event.type === 'task.done' || event.wake === 1 ? 'dispatch' : 'ready';
  }

  // ---- Runs ----
  listRuns(projectId: string): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC LIMIT 100')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRun(r));
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRun(row) : null;
  }

  insertRun(input: {
    id?: string;
    projectId: string;
    agentId: string;
    triggerEvent: string;
    promptSummary: string;
    harness: HarnessType;
    nativeSessionId?: string | null;
    logPath: string;
    hopCount: number;
  }): RunRecord {
    const id = input.id ?? newId('run');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO runs (id, project_id, agent_id, trigger_event, prompt_summary, harness, native_session_id, status, log_path, hop_count, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.agentId,
        input.triggerEvent,
        input.promptSummary,
        input.harness,
        input.nativeSessionId ?? null,
        input.logPath,
        input.hopCount,
        ts
      );
    return this.getRun(id)!;
  }

  finishRun(
    id: string,
    patch: {
      status: RunStatus;
      nativeSessionId?: string | null;
      outputSummary?: string | null;
      error?: string | null;
    }
  ): RunRecord | null {
    const cur = this.getRun(id);
    if (!cur) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE runs
         SET status = ?, native_session_id = ?, output_summary = ?, error = ?, ended_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status,
        patch.nativeSessionId !== undefined ? patch.nativeSessionId : cur.nativeSessionId,
        patch.outputSummary !== undefined ? patch.outputSummary : cur.outputSummary,
        patch.error !== undefined ? patch.error : cur.error,
        ts,
        id
      );
    return this.getRun(id);
  }

  // ---- Human Requests ----
  listHumanRequests(projectId: string): HumanRequest[] {
    const rows = this.db
      .prepare('SELECT * FROM human_requests WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapHumanRequest(r));
  }

  insertHumanRequest(input: {
    id?: string;
    projectId: string;
    agentId: string;
    proposalId?: string | null;
    taskId?: string | null;
    topic: string;
    details?: string;
    options?: string[];
  }): HumanRequest {
    const id = input.id ?? newId('hreq');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO human_requests (id, project_id, agent_id, proposal_id, task_id, topic, details, options_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
      )
      .run(
        id,
        input.projectId,
        input.agentId,
        input.proposalId ?? null,
        input.taskId ?? null,
        input.topic,
        input.details ?? '',
        JSON.stringify(input.options ?? []),
        ts
      );
    const row = this.db.prepare('SELECT * FROM human_requests WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapHumanRequest(row);
  }

  getHumanRequest(id: string): HumanRequest | null {
    const row = this.db.prepare('SELECT * FROM human_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapHumanRequest(row) : null;
  }

  resolveHumanRequest(id: string, resolution: string): HumanRequest | null {
    const ts = nowIso();
    this.db
      .prepare(`UPDATE human_requests SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ? AND status = 'open'`)
      .run(resolution, ts, id);
    return this.getHumanRequest(id);
  }

  // ---- Events ----
  recordEvent(input: {
    projectId: string;
    type: string;
    actor: string;
    entityKind?: string | null;
    entityId?: string | null;
    payload?: Record<string, unknown>;
  }): AuditEvent {
    const id = newId('evt');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO events (id, project_id, type, actor, entity_kind, entity_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.type,
        input.actor,
        input.entityKind ?? null,
        input.entityId ?? null,
        JSON.stringify(input.payload ?? {}),
        ts
      );
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapEvent(row);
  }

  listEvents(projectId: string, limit = 100): AuditEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE project_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(projectId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapEvent(r));
  }

  getProjectSnapshot(projectId: string): ProjectSnapshot | null {
    const project = this.getProject(projectId);
    if (!project) return null;
    return {
      project,
      workspaceExists: fs.existsSync(project.workspaceDir),
      agents: this.listAgents(projectId),
      proposals: this.listProposals(projectId),
      amendments: this.listAmendments(projectId),
      tasks: this.listTasks(projectId),
      messages: this.listMessages(projectId),
      jobs: this.listJobs(projectId),
      runs: this.listRuns(projectId),
      humanRequests: this.listHumanRequests(projectId),
      events: this.listEvents(projectId),
    };
  }
}
