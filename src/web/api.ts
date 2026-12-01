import type { Project, ProjectSnapshot, RunRecord } from '../shared/types.js';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  listProjects: () => request<{ projects: Project[] }>('/api/projects'),
  getSnapshot: (projectId: string) =>
    request<ProjectSnapshot>(`/api/projects/${encodeURIComponent(projectId)}/snapshot`),
  createProject: (body: { name: string; goal: string; workspaceDir: string }) =>
    request<{ project: Project }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  updateProject: (
    projectId: string,
    patch: Partial<{ name: string; goal: string; workspaceDir: string; stage: string; mirrorInWorkspace: boolean }>
  ) =>
    request<{ project: Project; workspaceExists: boolean }>(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  createAgent: (body: {
    projectId: string;
    name: string;
    role: string;
    harness: string;
    model: string;
    reasoningEffort: string;
    permissionMode: string;
    systemPrompt: string;
  }) => request('/api/agents', { method: 'POST', body: JSON.stringify(body) }),
  updateAgent: (agentId: string, patch: Record<string, unknown>) =>
    request(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  wakeAgent: (agentId: string, instruction: string) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/wake`, {
      method: 'POST',
      body: JSON.stringify({ instruction }),
    }),
  abortAgent: (agentId: string) =>
    request(`/api/agents/${encodeURIComponent(agentId)}/abort`, { method: 'POST', body: '{}' }),

  createProposal: (body: Record<string, unknown>) =>
    request('/api/proposals', { method: 'POST', body: JSON.stringify(body) }),
  requestReview: (proposalId: string, reviewerAgentId?: string) =>
    request(`/api/proposals/${encodeURIComponent(proposalId)}/request-review`, {
      method: 'POST',
      body: JSON.stringify({ reviewerAgentId }),
    }),
  freezeProposal: (proposalId: string, wakeExecutor = true) =>
    request(`/api/proposals/${encodeURIComponent(proposalId)}/freeze`, {
      method: 'POST',
      body: JSON.stringify({ wakeExecutor }),
    }),
  returnProposalToDraft: (proposalId: string, reason: string) =>
    request(`/api/proposals/${encodeURIComponent(proposalId)}/return-draft`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  rejectProposal: (proposalId: string, reason: string) =>
    request(`/api/proposals/${encodeURIComponent(proposalId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  completeProposal: (proposalId: string) =>
    request(`/api/proposals/${encodeURIComponent(proposalId)}/complete`, {
      method: 'POST',
      body: '{}',
    }),

  resolveAmendment: (amendmentId: string, approve: boolean, resolutionNote: string) =>
    request(`/api/amendments/${encodeURIComponent(amendmentId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ approve, resolutionNote }),
    }),

  createTask: (body: Record<string, unknown>) =>
    request('/api/tasks', { method: 'POST', body: JSON.stringify(body) }),
  updateTask: (taskId: string, body: Record<string, unknown>) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/update`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  wakeTask: (taskId: string, agentId?: string) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/wake`, {
      method: 'POST',
      body: JSON.stringify({ agentId }),
    }),

  postMessage: (body: Record<string, unknown>) =>
    request('/api/messages', { method: 'POST', body: JSON.stringify(body) }),
  resolveMessage: (messageId: string, resolved = true) =>
    request(`/api/messages/${encodeURIComponent(messageId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ resolved }),
    }),
  resolveHumanRequest: (id: string, resolution: string, resume = true) =>
    request(`/api/human-requests/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ resolution, resume }),
    }),
  getRunLog: (runId: string) =>
    request<{ run: RunRecord; content: string }>(`/api/runs/${encodeURIComponent(runId)}/log`),
};
