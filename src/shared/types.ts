export type ProjectStage =
  | 'exploring'
  | 'planning'
  | 'executing'
  | 'watching'
  | 'reviewing'
  | 'paused';

export type HarnessType = 'droid' | 'codex' | 'mock';

export type AgentStatus =
  | 'sleeping'
  | 'running'
  | 'watching_job'
  | 'waiting_human'
  | 'blocked'
  | 'error';

export type ProposalStatus =
  | 'draft'
  | 'under_review'
  | 'pending_approval'
  | 'frozen'
  | 'completed'
  | 'superseded'
  | 'rejected';

export type AmendmentStatus = 'pending' | 'approved' | 'rejected';

export type TaskStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'watching_job'
  | 'awaiting_review'
  | 'done'
  | 'blocked'
  | 'failed';

export type TaskOutcome = 'positive' | 'negative' | 'inconclusive' | 'error';

export type MessageKind =
  | 'question'
  | 'objection'
  | 'finding'
  | 'handoff'
  | 'note'
  | 'review';

export type ReviewVerdict = 'approve_with_notes' | 'request_changes' | 'object';

export type JobStatus = 'running' | 'completed' | 'failed' | 'timed_out' | 'stopped';

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'aborted';

export interface Project {
  id: string;
  name: string;
  slug: string;
  goal: string;
  workspaceDir: string;
  mirrorInWorkspace: boolean;
  stage: ProjectStage;
  maxAutoHops: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentConfig {
  id: string;
  projectId: string;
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
  updatedAt: string;
}

export interface Proposal {
  id: string;
  projectId: string;
  version: number;
  parentProposalId: string | null;
  title: string;
  hypothesis: string;
  body: string;
  acceptanceCriteria: string;
  scopeBounds: string;
  status: ProposalStatus;
  authorAgentId: string;
  reviewerAgentId: string | null;
  executorAgentId: string | null;
  reviewVerdict: ReviewVerdict | null;
  reviewSummary: string | null;
  objections: string[];
  suggestions: string[];
  frozenAt: string | null;
  frozenBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Amendment {
  id: string;
  projectId: string;
  proposalId: string;
  requestedByAgentId: string;
  reason: string;
  proposedDiff: string;
  status: AmendmentStatus;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resultingProposalId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface Task {
  id: string;
  projectId: string;
  proposalId: string | null;
  title: string;
  description: string;
  acceptanceCriteria: string;
  assigneeAgentId: string | null;
  dependsOn: string[];
  status: TaskStatus;
  outcome: TaskOutcome | null;
  summary: string | null;
  artifactPaths: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface Message {
  id: string;
  projectId: string;
  proposalId: string | null;
  taskId: string | null;
  fromAgentId: string;
  toAgentId: string | null;
  kind: MessageKind;
  outcome: TaskOutcome | null;
  summary: string;
  body: string;
  artifactPaths: string[];
  resolved: boolean;
  createdAt: string;
}

export interface Job {
  id: string;
  projectId: string;
  taskId: string;
  registeredByAgentId: string;
  originHopCount: number;
  pid: number | null;
  command: string | null;
  logPath: string;
  doneMarker: string | null;
  errorPatterns: string[];
  checkIntervalSec: number;
  reportIntervalSec: number;
  maxRuntimeSec: number;
  status: JobStatus;
  matchedError: string | null;
  lastLogTail: string;
  lastLogOffset: number;
  lastReportedAt: string | null;
  lastCheckedAt: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface RunRecord {
  id: string;
  projectId: string;
  agentId: string;
  triggerEvent: string;
  promptSummary: string;
  harness: HarnessType;
  nativeSessionId: string | null;
  status: RunStatus;
  logPath: string;
  outputSummary: string | null;
  error: string | null;
  hopCount: number;
  startedAt: string;
  endedAt: string | null;
}

export interface AuditEvent {
  id: string;
  projectId: string;
  type: string;
  actor: string;
  entityKind: string | null;
  entityId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface HumanRequest {
  id: string;
  projectId: string;
  agentId: string;
  proposalId: string | null;
  taskId: string | null;
  topic: string;
  details: string;
  options: string[];
  status: 'open' | 'resolved';
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ProjectSnapshot {
  project: Project;
  workspaceExists: boolean;
  agents: AgentConfig[];
  proposals: Proposal[];
  amendments: Amendment[];
  tasks: Task[];
  messages: Message[];
  jobs: Job[];
  runs: RunRecord[];
  humanRequests: HumanRequest[];
  events: AuditEvent[];
}
