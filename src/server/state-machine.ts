import type { BlackboardDB } from './db.js';
import { newId, nowIso, resolveTaskDependencyRefs } from './db.js';
import type {
  Amendment,
  Proposal,
  ReviewVerdict,
  Task,
  TaskOutcome,
  TaskStatus,
} from '../shared/types.js';

export type BlackboardErrorCode =
  | 'NOT_FOUND'
  | 'FROZEN_PROPOSAL_READONLY'
  | 'INVALID_TRANSITION'
  | 'MAX_HOPS_EXCEEDED'
  | 'VALIDATION_ERROR';

export class BlackboardError extends Error {
  public readonly code: BlackboardErrorCode;
  constructor(code: BlackboardErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'BlackboardError';
  }
}

const IMMUTABLE_PROPOSAL_STATUSES = new Set(['frozen', 'completed', 'superseded', 'rejected']);

export interface ProposedTaskInput {
  title: string;
  description?: string;
  acceptanceCriteria?: string;
  assigneeAgentId?: string | null;
  dependsOn?: string[];
}

export function createOrUpdateDraftProposal(
  db: BlackboardDB,
  input: {
    proposalId?: string;
    projectId: string;
    title: string;
    hypothesis?: string;
    body: string;
    acceptanceCriteria?: string;
    scopeBounds?: string;
    authorAgentId: string;
    reviewerAgentId?: string | null;
    executorAgentId?: string | null;
    requestReviewFrom?: string | null;
  }
): { proposal: Proposal; reviewRequested: boolean } {
  const project = db.getProject(input.projectId);
  if (!project) {
    throw new BlackboardError('NOT_FOUND', `Project not found: ${input.projectId}`);
  }

  let proposal: Proposal;
  if (input.proposalId) {
    const existing = db.getProposal(input.proposalId);
    if (!existing) {
      throw new BlackboardError('NOT_FOUND', `Proposal not found: ${input.proposalId}`);
    }
    if (IMMUTABLE_PROPOSAL_STATUSES.has(existing.status)) {
      throw new BlackboardError(
        'FROZEN_PROPOSAL_READONLY',
        `Proposal ${existing.id} is '${existing.status}' and read-only. Use bb_request_amendment instead.`
      );
    }
    proposal = db.updateProposalRaw(existing.id, {
      title: input.title,
      hypothesis: input.hypothesis ?? existing.hypothesis,
      body: input.body,
      acceptanceCriteria: input.acceptanceCriteria ?? existing.acceptanceCriteria,
      scopeBounds: input.scopeBounds ?? existing.scopeBounds,
      reviewerAgentId:
        input.requestReviewFrom ?? input.reviewerAgentId ?? existing.reviewerAgentId,
      executorAgentId: input.executorAgentId ?? existing.executorAgentId,
    })!;
  } else {
    const reviewer =
      input.requestReviewFrom ??
      input.reviewerAgentId ??
      db.findAgentByRole(input.projectId, 'reviewer')?.id ??
      null;
    const executor =
      input.executorAgentId ?? db.findAgentByRole(input.projectId, 'executor')?.id ?? null;

    proposal = db.insertProposal({
      id: newId('prop'),
      projectId: input.projectId,
      version: 1,
      parentProposalId: null,
      title: input.title,
      hypothesis: input.hypothesis ?? '',
      body: input.body,
      acceptanceCriteria: input.acceptanceCriteria ?? '',
      scopeBounds: input.scopeBounds ?? '',
      status: 'draft',
      authorAgentId: input.authorAgentId,
      reviewerAgentId: reviewer,
      executorAgentId: executor,
      reviewVerdict: null,
      reviewSummary: null,
      objections: [],
      suggestions: [],
      frozenAt: null,
      frozenBy: null,
    });
  }

  const targetReviewer = input.requestReviewFrom ?? (input.requestReviewFrom === null ? null : undefined);
  let reviewRequested = false;
  if (targetReviewer || (input.requestReviewFrom && proposal.reviewerAgentId)) {
    const reviewerId = input.requestReviewFrom || proposal.reviewerAgentId;
    proposal = db.updateProposalRaw(proposal.id, {
      status: 'under_review',
      reviewerAgentId: reviewerId ?? proposal.reviewerAgentId,
    })!;
    db.updateProject(input.projectId, { stage: 'planning' });
    db.recordEvent({
      projectId: input.projectId,
      type: 'proposal.review_requested',
      actor: input.authorAgentId,
      entityKind: 'proposal',
      entityId: proposal.id,
      payload: { reviewerAgentId: proposal.reviewerAgentId },
    });
    reviewRequested = true;
  } else {
    db.recordEvent({
      projectId: input.projectId,
      type: 'proposal.draft_saved',
      actor: input.authorAgentId,
      entityKind: 'proposal',
      entityId: proposal.id,
    });
  }

  return { proposal, reviewRequested };
}

export function requestProposalReview(
  db: BlackboardDB,
  proposalId: string,
  reviewerAgentId: string | null,
  actor: string
): Proposal {
  const proposal = db.getProposal(proposalId);
  if (!proposal) {
    throw new BlackboardError('NOT_FOUND', `Proposal not found: ${proposalId}`);
  }
  if (IMMUTABLE_PROPOSAL_STATUSES.has(proposal.status)) {
    throw new BlackboardError(
      'FROZEN_PROPOSAL_READONLY',
      `Proposal ${proposal.id} is '${proposal.status}' and cannot be re-sent for draft review.`
    );
  }
  const resolvedReviewer =
    reviewerAgentId ??
    proposal.reviewerAgentId ??
    db.findAgentByRole(proposal.projectId, 'reviewer')?.id ??
    null;

  const updated = db.updateProposalRaw(proposal.id, {
    status: 'under_review',
    reviewerAgentId: resolvedReviewer,
  })!;
  db.updateProject(proposal.projectId, { stage: 'planning' });
  db.recordEvent({
    projectId: proposal.projectId,
    type: 'proposal.review_requested',
    actor,
    entityKind: 'proposal',
    entityId: updated.id,
    payload: { reviewerAgentId: resolvedReviewer },
  });
  return updated;
}

export function submitProposalReview(
  db: BlackboardDB,
  input: {
    proposalId: string;
    reviewerAgentId: string;
    verdict: ReviewVerdict;
    summary: string;
    objections?: string[];
    suggestions?: string[];
    proposedTasks?: ProposedTaskInput[];
  }
): { proposal: Proposal; createdTasks: Task[] } {
  const proposal = db.getProposal(input.proposalId);
  if (!proposal) {
    throw new BlackboardError('NOT_FOUND', `Proposal not found: ${input.proposalId}`);
  }
  if (IMMUTABLE_PROPOSAL_STATUSES.has(proposal.status)) {
    throw new BlackboardError(
      'FROZEN_PROPOSAL_READONLY',
      `Proposal ${proposal.id} is '${proposal.status}' and cannot be overwritten by a review.`
    );
  }

  const updated = db.updateProposalRaw(proposal.id, {
    status: 'pending_approval',
    reviewerAgentId: input.reviewerAgentId,
    reviewVerdict: input.verdict,
    reviewSummary: input.summary,
    objections: input.objections ?? [],
    suggestions: input.suggestions ?? [],
  })!;

  const createdTasks: Task[] = [];
  if (input.proposedTasks && input.proposedTasks.length > 0) {
    const defaultExec =
      proposal.executorAgentId ?? db.findAgentByRole(proposal.projectId, 'executor')?.id ?? null;
    const existingTasks = db.listTasks(proposal.projectId);
    const prepared = input.proposedTasks.map((pt) => ({
      id: newId('task'),
      input: pt,
    }));
    const batchRefs = prepared.map((item) => ({ id: item.id, title: item.input.title }));
    for (const item of prepared) {
      const pt = item.input;
      const resolvedDeps = resolveTaskDependencyRefs(
        pt.dependsOn ?? [],
        item.id,
        batchRefs,
        existingTasks
      );
      createdTasks.push(
        db.insertTask({
          id: item.id,
          projectId: proposal.projectId,
          proposalId: proposal.id,
          title: pt.title,
          description: pt.description ?? '',
          acceptanceCriteria: pt.acceptanceCriteria ?? '',
          assigneeAgentId: pt.assigneeAgentId ?? defaultExec,
          dependsOn: resolvedDeps,
          status: 'pending',
          createdBy: input.reviewerAgentId,
        })
      );
    }
  }

  db.insertMessage({
    projectId: proposal.projectId,
    proposalId: proposal.id,
    fromAgentId: input.reviewerAgentId,
    toAgentId: 'human',
    kind: input.verdict === 'object' ? 'objection' : 'review',
    summary: `[${input.verdict}] ${input.summary}`,
    body: [
      input.objections?.length ? `Objections:\n- ${input.objections.join('\n- ')}` : '',
      input.suggestions?.length ? `Suggestions:\n- ${input.suggestions.join('\n- ')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
  });

  db.recordEvent({
    projectId: proposal.projectId,
    type: 'review.submitted',
    actor: input.reviewerAgentId,
    entityKind: 'proposal',
    entityId: updated.id,
    payload: { verdict: input.verdict, objectionsCount: (input.objections ?? []).length },
  });

  return { proposal: updated, createdTasks };
}

export function freezeProposal(
  db: BlackboardDB,
  input: {
    proposalId: string;
    humanActor?: string;
    executorAgentId?: string | null;
    autoCreateDefaultTask?: boolean;
  }
): { proposal: Proposal; unlockedTasks: Task[] } {
  const proposal = db.getProposal(input.proposalId);
  if (!proposal) {
    throw new BlackboardError('NOT_FOUND', `Proposal not found: ${input.proposalId}`);
  }
  if (!['draft', 'under_review', 'pending_approval'].includes(proposal.status)) {
    throw new BlackboardError(
      'INVALID_TRANSITION',
      `Cannot freeze proposal in status '${proposal.status}'.`
    );
  }

  const executorId =
    input.executorAgentId ??
    proposal.executorAgentId ??
    db.findAgentByRole(proposal.projectId, 'executor')?.id ??
    null;

  const frozen = db.updateProposalRaw(proposal.id, {
    status: 'frozen',
    executorAgentId: executorId,
    frozenAt: nowIso(),
    frozenBy: input.humanActor ?? 'human',
  })!;

  let tasks = db.listTasks(proposal.projectId).filter((t) => t.proposalId === proposal.id);
  if (tasks.length === 0 && input.autoCreateDefaultTask !== false) {
    const created = db.insertTask({
      projectId: proposal.projectId,
      proposalId: proposal.id,
      title: `Execute: ${proposal.title}`,
      description: proposal.body,
      acceptanceCriteria: proposal.acceptanceCriteria,
      assigneeAgentId: executorId,
      dependsOn: [],
      status: 'pending',
      createdBy: input.humanActor ?? 'human',
    });
    tasks = [created];
  }

  const unlockedTasks = unlockDependentTasks(db, proposal.projectId, proposal.id);

  // Reviewer returns to sleeping after planning/review phase until execution produces artifacts.
  if (frozen.reviewerAgentId) {
    const rev = db.getAgent(frozen.reviewerAgentId);
    if (rev && rev.status !== 'running') {
      db.updateAgent(rev.id, { status: 'sleeping' });
    }
  }

  db.updateProject(proposal.projectId, { stage: 'executing' });
  db.recordEvent({
    projectId: proposal.projectId,
    type: 'proposal.frozen',
    actor: input.humanActor ?? 'human',
    entityKind: 'proposal',
    entityId: frozen.id,
    payload: { unlockedTaskIds: unlockedTasks.map((t) => t.id), executorAgentId: executorId },
  });

  return { proposal: frozen, unlockedTasks };
}

export function returnProposalToDraft(
  db: BlackboardDB,
  proposalId: string,
  reason: string,
  humanActor = 'human'
): Proposal {
  const proposal = db.getProposal(proposalId);
  if (!proposal) {
    throw new BlackboardError('NOT_FOUND', `Proposal not found: ${proposalId}`);
  }
  if (IMMUTABLE_PROPOSAL_STATUSES.has(proposal.status)) {
    throw new BlackboardError(
      'FROZEN_PROPOSAL_READONLY',
      `Proposal ${proposal.id} is '${proposal.status}' and cannot return to draft directly.`
    );
  }
  const updated = db.updateProposalRaw(proposal.id, { status: 'draft' })!;
  db.insertMessage({
    projectId: proposal.projectId,
    proposalId: proposal.id,
    fromAgentId: humanActor,
    kind: 'note',
    summary: `Returned proposal to draft: ${reason || 'needs revision'}`,
    body: reason,
  });
  db.recordEvent({
    projectId: proposal.projectId,
    type: 'proposal.returned_to_draft',
    actor: humanActor,
    entityKind: 'proposal',
    entityId: proposal.id,
    payload: { reason },
  });
  return updated;
}

export function rejectProposal(
  db: BlackboardDB,
  proposalId: string,
  reason: string,
  humanActor = 'human'
): Proposal {
  const proposal = db.getProposal(proposalId);
  if (!proposal) {
    throw new BlackboardError('NOT_FOUND', `Proposal not found: ${proposalId}`);
  }
  if (['completed', 'superseded'].includes(proposal.status)) {
    throw new BlackboardError(
      'INVALID_TRANSITION',
      `Cannot reject proposal in status '${proposal.status}'.`
    );
  }
  const updated = db.updateProposalRaw(proposal.id, { status: 'rejected' })!;
  db.recordEvent({
    projectId: proposal.projectId,
    type: 'proposal.rejected',
    actor: humanActor,
    entityKind: 'proposal',
    entityId: proposal.id,
    payload: { reason },
  });
  return updated;
}

export function completeProposal(
  db: BlackboardDB,
  proposalId: string,
  humanActor = 'human'
): Proposal {
  const proposal = db.getProposal(proposalId);
  if (!proposal) {
    throw new BlackboardError('NOT_FOUND', `Proposal not found: ${proposalId}`);
  }
  if (proposal.status !== 'frozen') {
    throw new BlackboardError(
      'INVALID_TRANSITION',
      `Only frozen proposals can be marked completed (current: '${proposal.status}').`
    );
  }
  const updated = db.updateProposalRaw(proposal.id, { status: 'completed' })!;
  if (!db.listProposals(proposal.projectId).some(p => p.status === 'frozen')) {
    db.updateProject(proposal.projectId, { stage: 'exploring' });
  }
  db.recordEvent({
    projectId: proposal.projectId,
    type: 'proposal.completed',
    actor: humanActor,
    entityKind: 'proposal',
    entityId: proposal.id,
  });
  return updated;
}

export function requestAmendment(
  db: BlackboardDB,
  input: {
    proposalId: string;
    requestedByAgentId: string;
    reason: string;
    proposedDiff: string;
  }
): Amendment {
  const proposal = db.getProposal(input.proposalId);
  if (!proposal) {
    throw new BlackboardError('NOT_FOUND', `Proposal not found: ${input.proposalId}`);
  }
  if (proposal.status !== 'frozen') {
    throw new BlackboardError(
      'INVALID_TRANSITION',
      `Amendments apply only to frozen proposals (current status: '${proposal.status}').`
    );
  }
  const amendment = db.insertAmendment({
    projectId: proposal.projectId,
    proposalId: proposal.id,
    requestedByAgentId: input.requestedByAgentId,
    reason: input.reason,
    proposedDiff: input.proposedDiff,
  });

  db.insertMessage({
    projectId: proposal.projectId,
    proposalId: proposal.id,
    fromAgentId: input.requestedByAgentId,
    toAgentId: 'human',
    kind: 'question',
    summary: `Amendment requested for frozen proposal v${proposal.version}: ${input.reason}`,
    body: input.proposedDiff,
  });

  db.recordEvent({
    projectId: proposal.projectId,
    type: 'amendment.requested',
    actor: input.requestedByAgentId,
    entityKind: 'amendment',
    entityId: amendment.id,
    payload: { proposalId: proposal.id },
  });

  return amendment;
}

export function resolveAmendment(
  db: BlackboardDB,
  input: {
    amendmentId: string;
    approve: boolean;
    resolutionNote?: string;
    humanActor?: string;
  }
): { amendment: Amendment; newProposal: Proposal | null } {
  const amendment = db.getAmendment(input.amendmentId);
  if (!amendment) {
    throw new BlackboardError('NOT_FOUND', `Amendment not found: ${input.amendmentId}`);
  }
  if (amendment.status !== 'pending') {
    throw new BlackboardError(
      'INVALID_TRANSITION',
      `Amendment ${amendment.id} is already '${amendment.status}'.`
    );
  }
  const oldProposal = db.getProposal(amendment.proposalId);
  if (!oldProposal) {
    throw new BlackboardError('NOT_FOUND', `Proposal not found: ${amendment.proposalId}`);
  }

  const actor = input.humanActor ?? 'human';
  if (!input.approve) {
    const resolved = db.resolveAmendmentRaw(amendment.id, {
      status: 'rejected',
      resolutionNote: input.resolutionNote ?? null,
      resolvedBy: actor,
      resultingProposalId: null,
    })!;
    db.recordEvent({
      projectId: oldProposal.projectId,
      type: 'amendment.rejected',
      actor,
      entityKind: 'amendment',
      entityId: amendment.id,
    });
    return { amendment: resolved, newProposal: null };
  }

  const newPropId = newId('prop');
  const newBody = `${oldProposal.body}\n\n---\n### Approved Amendment (${amendment.id})\nReason: ${amendment.reason}\n\n${amendment.proposedDiff}`;
  const newProposal = db.insertProposal({
    id: newPropId,
    projectId: oldProposal.projectId,
    version: oldProposal.version + 1,
    parentProposalId: oldProposal.id,
    title: oldProposal.title,
    hypothesis: oldProposal.hypothesis,
    body: newBody,
    acceptanceCriteria: oldProposal.acceptanceCriteria,
    scopeBounds: oldProposal.scopeBounds,
    status: 'frozen',
    authorAgentId: oldProposal.authorAgentId,
    reviewerAgentId: oldProposal.reviewerAgentId,
    executorAgentId: oldProposal.executorAgentId,
    reviewVerdict: oldProposal.reviewVerdict,
    reviewSummary: oldProposal.reviewSummary,
    objections: oldProposal.objections,
    suggestions: oldProposal.suggestions,
    frozenAt: nowIso(),
    frozenBy: actor,
  });

  db.updateProposalRaw(oldProposal.id, { status: 'superseded' });
  db.moveOpenTasks(oldProposal.id, newProposal.id);

  const resolved = db.resolveAmendmentRaw(amendment.id, {
    status: 'approved',
    resolutionNote: input.resolutionNote ?? null,
    resolvedBy: actor,
    resultingProposalId: newProposal.id,
  })!;

  db.recordEvent({
    projectId: oldProposal.projectId,
    type: 'amendment.approved',
    actor,
    entityKind: 'proposal',
    entityId: newProposal.id,
    payload: { supersededProposalId: oldProposal.id, amendmentId: amendment.id },
  });

  return { amendment: resolved, newProposal };
}

// A standalone task has no proposal approval gate.
export function taskInputsReady(db: BlackboardDB, task: Pick<Task, 'projectId' | 'proposalId' | 'dependsOn'>): boolean {
  if (task.proposalId) {
    const proposal = db.getProposal(task.proposalId);
    if (proposal?.status !== 'frozen' || proposal.projectId !== task.projectId) return false;
  }
  return task.dependsOn.every((id) => {
    const dependency = db.getTask(id);
    return dependency?.projectId === task.projectId && dependency.status === 'done';
  });
}

export function requireTaskInputs(db: BlackboardDB, task: Task): void {
  if (!taskInputsReady(db, task)) {
    throw new BlackboardError('INVALID_TRANSITION', '请先冻结所属方案并完成前置任务。');
  }
}

export function unlockDependentTasks(
  db: BlackboardDB,
  projectId: string,
  proposalId?: string,
  completedDependency?: string
): Task[] {
  const allTasks = db.listTasks(projectId);
  const unlocked: Task[] = [];

  for (const t of allTasks) {
    if (proposalId && t.proposalId !== proposalId) continue;
    if (t.status !== 'pending') continue;
    if (completedDependency && !t.dependsOn.includes(completedDependency)) continue;
    if (taskInputsReady(db, t)) {
      const updated = db.updateTaskRaw(t.id, { status: 'ready' });
      if (updated) unlocked.push(updated);
    }
  }
  return unlocked;
}

export function updateTaskState(
  db: BlackboardDB,
  input: {
    taskId: string;
    actor: string;
    status: TaskStatus;
    outcome?: TaskOutcome | null;
    summary?: string;
    artifactPaths?: string[];
  }
): { task: Task; unlockedTasks: Task[]; justCompleted: boolean } {
  const existing = db.getTask(input.taskId);
  if (!existing) {
    throw new BlackboardError('NOT_FOUND', `Task not found: ${input.taskId}`);
  }

  let effectiveStatus = input.status;
  // Research integrity guard: negative or inconclusive outcomes are valid findings
  // and must go to awaiting_review (or done if human explicitly marks done), never auto-requeued.
  if (
    (input.outcome === 'negative' || input.outcome === 'inconclusive') &&
    (effectiveStatus === 'ready' || effectiveStatus === 'pending' || effectiveStatus === 'running')
  ) {
    effectiveStatus = 'awaiting_review';
  }

  if (['ready', 'running', 'watching_job'].includes(effectiveStatus)) requireTaskInputs(db, existing);

  const mergedArtifacts = input.artifactPaths
    ? Array.from(new Set([...existing.artifactPaths, ...input.artifactPaths]))
    : existing.artifactPaths;

  const updated = db.updateTaskRaw(existing.id, {
    status: effectiveStatus,
    outcome: input.outcome !== undefined ? input.outcome : existing.outcome,
    summary: input.summary !== undefined ? input.summary : existing.summary,
    artifactPaths: mergedArtifacts,
  })!;

  if (input.summary) {
    db.insertMessage({
      projectId: existing.projectId,
      proposalId: existing.proposalId,
      taskId: existing.id,
      fromAgentId: input.actor,
      kind: input.outcome ? 'finding' : 'handoff',
      outcome: input.outcome ?? null,
      summary: `[Task ${effectiveStatus}${input.outcome ? `:${input.outcome}` : ''}] ${input.summary}`,
      artifactPaths: input.artifactPaths ?? [],
    });
  }

  let unlockedTasks: Task[] = [];
  const justCompleted = effectiveStatus === 'done' && existing.status !== 'done';
  if (justCompleted) {
    unlockedTasks = unlockDependentTasks(db, existing.projectId, undefined, existing.id);
  }

  if (effectiveStatus === 'awaiting_review') {
    db.updateProject(existing.projectId, { stage: 'reviewing' });
    db.recordEvent({
      projectId: existing.projectId,
      type: 'task.awaiting_review',
      actor: input.actor,
      entityKind: 'task',
      entityId: updated.id,
      payload: {
        outcome: updated.outcome,
        artifactCount: updated.artifactPaths.length,
      },
    });
  } else {
    db.recordEvent({
      projectId: existing.projectId,
      type: `task.${effectiveStatus}`,
      actor: input.actor,
      entityKind: 'task',
      entityId: updated.id,
      payload: { outcome: updated.outcome },
    });
  }

  return { task: updated, unlockedTasks, justCompleted };
}
