import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentConfig, Project, ProjectSnapshot, Proposal } from '../shared/types.js';
import { api } from './api.js';

function shortTime(iso: string | null): string {
  if (!iso) return '';
  return iso.replace('T', ' ').slice(5, 16);
}

function shortFolder(dir: string): string {
  const parts = dir.replace(/\/+$/, '').split('/').filter(Boolean);
  return parts.length > 0 ? parts.slice(-2).join('/') : dir;
}

function humanStatusLabel(status: string): string {
  switch (status) {
    case 'draft':
      return '草稿';
    case 'under_review':
      return '审阅中';
    case 'pending_approval':
      return '待你拍板';
    case 'frozen':
      return '已冻结';
    case 'ready':
      return '就绪';
    case 'running':
      return '推进中';
    case 'watching_job':
      return '监控实验中';
    case 'awaiting_review':
      return '待复审';
    case 'blocked':
      return '阻塞';
    case 'failed':
      return '失败';
    case 'done':
      return '已完成';
    default:
      return status;
  }
}

function messageKindLabel(kind: string): string {
  switch (kind) {
    case 'review':
      return '复审';
    case 'finding':
      return '结论';
    case 'objection':
      return '异议';
    case 'question':
      return '提问';
    case 'handoff':
      return '交接';
    case 'note':
      return '便签';
    default:
      return kind;
  }
}

function formatCharCount(len: number): string {
  if (len >= 1000) return `约 ${(len / 1000).toFixed(1)}k 字`;
  return `${len} 字`;
}

function isNoteFoldable(m: ProjectSnapshot['messages'][number]): boolean {
  return Boolean(m.body.trim()) || m.artifactPaths.length > 0 || m.summary.length > 180;
}

function describeNoteFold(m: ProjectSnapshot['messages'][number]): string {
  const parts: string[] = [];
  if (m.body.trim()) parts.push(formatCharCount(m.body.trim().length));
  else if (m.summary.length > 180) parts.push('长摘要');
  if (m.artifactPaths.length > 0) parts.push(`${m.artifactPaths.length} 份证据`);
  return parts.join(' · ') || '全文';
}

export default function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const selectedProject = useRef('');
  const snapshotRequest = useRef(0);
  const [snapshot, setSnapshot] = useState<ProjectSnapshot | null>(null);

  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const [workspaceInput, setWorkspaceInput] = useState('');

  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [erasingIds, setErasingIds] = useState<Record<string, boolean>>({});
  const [expandedNotes, setExpandedNotes] = useState<Record<string, boolean>>({});
  const [expandedReviews, setExpandedReviews] = useState<Record<string, boolean>>({});
  const [expandedSuggestions, setExpandedSuggestions] = useState<Record<string, boolean>>({});

  // Quick chalk composer ("写上去")
  const [draftBody, setDraftBody] = useState('');
  const [showBounds, setShowBounds] = useState(false);
  const [draftCriteria, setDraftCriteria] = useState('');
  const [draftBounds, setDraftBounds] = useState('');

  // Quick note footer
  const [noteText, setNoteText] = useState('');
  const [noteToAgent, setNoteToAgent] = useState('');
  const [noteWake, setNoteWake] = useState(false);

  // New project modal
  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newProjDir, setNewProjDir] = useState('');
  const [newProjGoal, setNewProjGoal] = useState('');

  // Slide-over drawers
  const [drawerAgent, setDrawerAgent] = useState<AgentConfig | null>(null);
  const [agentForm, setAgentForm] = useState({
    name: '',
    role: 'reviewer',
    harness: 'droid',
    model: '',
    reasoningEffort: 'high',
    permissionMode: 'medium',
    systemPrompt: '',
  });
  const [wakePrompt, setWakePrompt] = useState('');
  const [agentRawLog, setAgentRawLog] = useState<string | null>(null);
  const [isCreatingAgent, setIsCreatingAgent] = useState(false);

  const [showHistoryDrawer, setShowHistoryDrawer] = useState(false);

  const selectProject = useCallback((id: string) => {
    if (selectedProject.current === id) return;
    selectedProject.current = id;
    snapshotRequest.current++;
    setActiveProjectId(id);
    setSnapshot(null);
    setDrawerAgent(null);
    setIsCreatingAgent(false);
    setEditingWorkspace(false);
    setNoteToAgent('');
    setNoteWake(false);
  }, []);

  const refreshProjects = useCallback(async () => {
    const res = await api.listProjects();
    setProjects(res.projects);
    if (!selectedProject.current && res.projects.length > 0) {
      selectProject(res.projects[0].id);
    }
  }, [selectProject]);

  const refreshSnapshot = useCallback(async (projectId: string) => {
    if (selectedProject.current !== projectId) return;
    const request = ++snapshotRequest.current;
    const snap = await api.getSnapshot(projectId);
    if (request !== snapshotRequest.current || snap.project.id !== selectedProject.current) return;
    setSnapshot(snap);
    setWorkspaceInput(snap.project.workspaceDir);
  }, []);

  useEffect(() => {
    void refreshProjects().catch((e) => setErrorMsg(e.message));
  }, [refreshProjects]);

  useEffect(() => {
    if (!activeProjectId) return;
    void refreshSnapshot(activeProjectId).catch((e) => setErrorMsg(e.message));
  }, [activeProjectId, refreshSnapshot]);

  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data) as {
            type: string;
            projectId: string;
            payload?: Record<string, unknown>;
          };
          if (msg.type === 'snapshot_invalidated' && msg.projectId === activeProjectId) {
            void refreshSnapshot(activeProjectId);
            void refreshProjects();
          } else if (msg.type === 'notification' && msg.payload) {
            setNotice(`${String(msg.payload.title ?? '')}: ${String(msg.payload.message ?? '')}`);
          }
        } catch {
          // ignore malformed frame
        }
      };
      ws.onclose = () => {
        if (!closed) setTimeout(connect, 2000);
      };
    };

    connect();
    return () => {
      closed = true;
      ws?.close();
    };
  }, [activeProjectId, refreshProjects, refreshSnapshot]);

  const runAction = async (fn: () => Promise<unknown>) => {
    setErrorMsg(null);
    try {
      await fn();
      if (activeProjectId) await refreshSnapshot(activeProjectId);
      await refreshProjects();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const eraseWithFade = (id: string, fn: () => Promise<unknown>) => {
    setErasingIds((prev) => ({ ...prev, [id]: true }));
    setTimeout(() => {
      void runAction(fn).finally(() => {
        setErasingIds((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      });
    }, 240);
  };

  const openAgentDrawer = async (agent: AgentConfig) => {
    setIsCreatingAgent(false);
    setDrawerAgent(agent);
    setAgentForm({
      name: agent.name,
      role: agent.role,
      harness: agent.harness,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      permissionMode: agent.permissionMode,
      systemPrompt: agent.systemPrompt,
    });
    setWakePrompt('请读取黑板最新简报 (bb_get_brief) 并处理当前待办。');
    setAgentRawLog(null);
    if (agent.lastRunId) {
      try {
        const res = await api.getRunLog(agent.lastRunId);
        setAgentRawLog(res.content || '(empty)');
      } catch {
        setAgentRawLog(null);
      }
    }
  };

  const activeProposals = useMemo(
    () =>
      snapshot?.proposals.filter((p) =>
        ['draft', 'under_review', 'pending_approval'].includes(p.status)
      ) ?? [],
    [snapshot]
  );

  const activeTasks = useMemo(
    () => snapshot?.tasks.filter((t) => t.status !== 'done') ?? [],
    [snapshot]
  );

  const activeJobs = useMemo(
    () =>
      snapshot?.jobs.filter(
        (j) => j.status === 'running' || j.status === 'failed' || j.status === 'timed_out'
      ) ?? [],
    [snapshot]
  );

  const taskById = new Map(snapshot?.tasks.map(t => [t.id, t]));
  const visibleProposalIds = new Set(activeTasks.map(t => t.proposalId));
  for (const job of activeJobs) visibleProposalIds.add(taskById.get(job.taskId)?.proposalId ?? null);
  const workGroups: (Proposal | null)[] = snapshot?.proposals.filter(p =>
    p.status === 'frozen' || visibleProposalIds.has(p.id)) ?? [];
  if (visibleProposalIds.has(null)) workGroups.push(null);

  const activeNotes = useMemo(
    () => snapshot?.messages.filter((m) => !m.resolved) ?? [],
    [snapshot]
  );

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of snapshot?.agents ?? []) {
      map.set(a.id, a.name);
    }
    map.set('human', '你');
    return map;
  }, [snapshot]);

  const displayActor = (id: string | null) => (id ? agentNameById.get(id) ?? id : '');

  const pendingAmendments = useMemo(
    () => snapshot?.amendments.filter((a) => a.status === 'pending') ?? [],
    [snapshot]
  );

  const openHumanRequests = useMemo(
    () => snapshot?.humanRequests.filter((h) => h.status === 'open') ?? [],
    [snapshot]
  );

  const archivedCount = useMemo(() => {
    if (!snapshot) return 0;
    const oldProps = snapshot.proposals.filter((p) =>
      ['completed', 'superseded', 'rejected'].includes(p.status)
    ).length;
    const doneTasks = snapshot.tasks.filter((t) => t.status === 'done').length;
    const erasedNotes = snapshot.messages.filter((m) => m.resolved).length;
    return oldProps + doneTasks + erasedNotes;
  }, [snapshot]);

  const activeStageFlags = useMemo(() => {
    const hasDraft = activeProposals.some((p) => p.status === 'draft');
    const hasReview = activeProposals.some(
      (p) => p.status === 'under_review' || p.status === 'pending_approval'
    );
    const hasFrozen = snapshot?.proposals.some(p => p.status === 'frozen') ?? false;
    const hasExec = activeTasks.length > 0 || activeJobs.some((j) => j.status === 'running');
    const hasFindings = activeNotes.some(
      (m) => m.kind === 'finding' || m.kind === 'review' || m.outcome !== null
    );
    return { hasDraft, hasReview, hasFrozen, hasExec, hasFindings };
  }, [activeProposals, snapshot, activeTasks, activeJobs, activeNotes]);

  const handleWriteProposal = (askReview: boolean) => {
    if (!snapshot || !draftBody.trim()) return;
    const reviewer = snapshot.agents.find((a) => a.role === 'reviewer');
    void runAction(async () => {
      await api.createProposal({
        projectId: snapshot.project.id,
        body: draftBody.trim(),
        acceptanceCriteria: draftCriteria.trim(),
        scopeBounds: draftBounds.trim(),
        requestReviewFrom: askReview ? reviewer?.id : undefined,
      });
      setDraftBody('');
      setDraftCriteria('');
      setDraftBounds('');
      setShowBounds(false);
    });
  };

  return (
    <div className="app-shell">
      <svg className="chalk-grain" aria-hidden="true">
        <filter id="chalkNoise">
          <feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="3" stitchTiles="stitch" />
        </filter>
        <rect width="100%" height="100%" filter="url(#chalkNoise)" />
      </svg>

      {(notice || errorMsg) && (
        <div className={`toast-banner ${errorMsg ? 'error' : ''}`}>
          <span>{errorMsg ?? notice}</span>
          <button
            className="btn-link"
            onClick={() => {
              setNotice(null);
              setErrorMsg(null);
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* TOP SINGLE-LINE CHALK TRAY */}
      <header className="chalk-tray">
        <div className="tray-left">
          <span className="brand-mark">A2A Blackboard</span>
          <select
            className="project-select"
            value={activeProjectId}
            onChange={(e) => selectProject(e.target.value)}
            aria-label="选择项目"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button
            className="btn-link"
            title="新建黑板项目"
            onClick={() => setShowNewProject(true)}
          >
            + 新项目
          </button>

          {snapshot && !editingWorkspace && (
            <button
              className="workspace-trigger"
              title={`当前工作目录: ${snapshot.project.workspaceDir}（点击修改）`}
              onClick={() => setEditingWorkspace(true)}
            >
              <span className={`status-dot ${snapshot.workspaceExists ? 'ok' : 'bad'}`} />
              <span className="path-text">{shortFolder(snapshot.project.workspaceDir)}</span>
            </button>
          )}

          {snapshot && editingWorkspace && (
            <div className="workspace-edit">
              <input
                value={workspaceInput}
                onChange={(e) => setWorkspaceInput(e.target.value)}
                placeholder="/path/to/research-project"
                autoFocus
              />
              <button
                className="btn-primary-mint"
                onClick={() =>
                  void runAction(async () => {
                    await api.updateProject(snapshot.project.id, { workspaceDir: workspaceInput });
                    setEditingWorkspace(false);
                  })
                }
              >
                保存
              </button>
              <button
                className="btn-link"
                onClick={() => {
                  setWorkspaceInput(snapshot.project.workspaceDir);
                  setEditingWorkspace(false);
                }}
              >
                取消
              </button>
            </div>
          )}
        </div>

        {snapshot && (
          <div className="tray-right">
            {snapshot.agents.map((agent) => (
              <button
                key={agent.id}
                className="agent-btn"
                onClick={() => void openAgentDrawer(agent)}
                title={`${agent.name} (${agent.harness}) · 点击查看详情或手动唤醒`}
              >
                <span className={`status-dot ${agent.status}`} />
                <span>{agent.name}</span>
              </button>
            ))}
            <button
              className="btn-link"
              onClick={() => {
                setIsCreatingAgent(true);
                setDrawerAgent(null);
                setAgentForm({
                  name: 'New Agent',
                  role: 'reviewer',
                  harness: 'droid',
                  model: 'claude-opus-5-5',
                  reasoningEffort: 'high',
                  permissionMode: 'medium',
                  systemPrompt: '',
                });
              }}
            >
              + Agent
            </button>
            <button className="btn-link tabular" onClick={() => setShowHistoryDrawer(true)}>
              历史 ({archivedCount})
            </button>
          </div>
        )}
      </header>

      {/* MAIN BLACKBOARD CANVAS */}
      {snapshot && (
        <main className="chalkboard-canvas">
          {/* Masthead */}
          <div className="board-masthead">
            <div>
              <h1 className="board-project-title">{snapshot.project.name}</h1>
              {snapshot.project.goal && (
                <p className="board-project-goal">{snapshot.project.goal}</p>
              )}
            </div>
            <nav className="flow-track" aria-label="研究阶段流向">
              <span className={`flow-node ${activeStageFlags.hasDraft ? 'active' : ''}`}>写上想法</span>
              <span className="flow-sep">→</span>
              <span className={`flow-node ${activeStageFlags.hasReview ? 'active' : ''}`}>审阅批注</span>
              <span className="flow-sep">→</span>
              <span className={`flow-node ${activeStageFlags.hasFrozen ? 'active' : ''}`}>拍板冻结</span>
              <span className="flow-sep">→</span>
              <span className={`flow-node ${activeStageFlags.hasExec ? 'active' : ''}`}>实验推进</span>
              <span className="flow-sep">→</span>
              <span className={`flow-node ${activeStageFlags.hasFindings ? 'active' : ''}`}>结论留证</span>
            </nav>
          </div>

          {/* Urgent Human Alerts (only rendered when present) */}
          {(openHumanRequests.length > 0 || pendingAmendments.length > 0) && (
            <section className="alerts-band">
              {openHumanRequests.map((hr) => (
                <div className="alert-item" key={hr.id}>
                  <div className="entry-head">
                    <strong style={{ color: 'var(--chalk-amber)' }}>待你裁决：{hr.topic}</strong>
                    <span className="status-label amber">{hr.agentId}</span>
                  </div>
                  {hr.details && <div className="entry-prose">{hr.details}</div>}
                  <div className="row-actions">
                    {hr.options.length === 0 && (
                      <form className="row-actions" onSubmit={e => {
                        e.preventDefault();
                        const answer = answers[hr.id]?.trim();
                        if (answer) void runAction(() => api.resolveHumanRequest(hr.id, answer));
                      }}>
                        <input aria-label="裁决内容" placeholder="写下裁决" value={answers[hr.id] ?? ''}
                          onChange={e => setAnswers({ ...answers, [hr.id]: e.target.value })} />
                        <button disabled={!answers[hr.id]?.trim()}>答复并继续</button>
                      </form>
                    )}
                    {hr.options.map((opt) => (
                      <button
                        key={opt}
                        className="btn-primary-amber"
                        onClick={() => void runAction(() => api.resolveHumanRequest(hr.id, opt))}
                      >
                        {opt}
                      </button>
                    ))}
                    <button
                      className="btn-link"
                      onClick={() =>
                        void runAction(() => api.resolveHumanRequest(hr.id, 'Handled by human', false))
                      }
                    >
                      已处理并擦掉
                    </button>
                  </div>
                </div>
              ))}

              {pendingAmendments.map((amd) => (
                <div className="alert-item" key={amd.id}>
                  <div className="entry-head">
                    <strong style={{ color: 'var(--chalk-amber)' }}>
                      冻结方案修订请求：{amd.reason}
                    </strong>
                    <span className="status-label amber">{amd.requestedByAgentId}</span>
                  </div>
                  <div className="entry-prose">{amd.proposedDiff}</div>
                  <div className="row-actions">
                    <button
                      className="btn-primary-mint"
                      onClick={() =>
                        void runAction(() => api.resolveAmendment(amd.id, true, 'Approved'))
                      }
                    >
                      批准修订并生成新版
                    </button>
                    <button
                      className="btn-danger-link"
                      onClick={() =>
                        void runAction(() => api.resolveAmendment(amd.id, false, 'Rejected'))
                      }
                    >
                      驳回
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* ASYMMETRIC TWO-COLUMN BOARD */}
          <div className="board-split">
            {/* LEFT PRIMARY COLUMN: WRITE -> REVIEW -> FREEZE -> EXECUTE */}
            <div className="board-primary">
              {/* Write onto Board */}
              <section className="chalk-composer">
                <textarea
                  value={draftBody}
                  onChange={(e) => setDraftBody(e.target.value)}
                  placeholder="在黑板上写下一个想法、假说或实验方案（第一行自动作为标题，可直接粘贴讨论结论）"
                  rows={draftBody.includes('\n') ? 4 : 2}
                />
                {showBounds && (
                  <div className="composer-extras">
                    <input
                      value={draftCriteria}
                      onChange={(e) => setDraftCriteria(e.target.value)}
                      placeholder="可选：完成标准（达到即停）"
                    />
                    <input
                      value={draftBounds}
                      onChange={(e) => setDraftBounds(e.target.value)}
                      placeholder="可选：改动边界（如仅改 eval/）"
                    />
                  </div>
                )}
                <div className="composer-footer">
                  <button className="btn-link" onClick={() => setShowBounds((v) => !v)}>
                    {showBounds ? '收起边界设置' : '+ 补充边界或完成标准'}
                  </button>
                  <div className="row-actions">
                    <button
                      className="btn-link"
                      disabled={!draftBody.trim()}
                      onClick={() => handleWriteProposal(false)}
                    >
                      仅贴上黑板
                    </button>
                    <button
                      className="btn-primary-amber"
                      disabled={!draftBody.trim()}
                      onClick={() => handleWriteProposal(true)}
                    >
                      贴上并请 Reviewer 审
                    </button>
                  </div>
                </div>
              </section>

              {/* Discussion & Pending Approval */}
              {activeProposals.length > 0 && (
                <section>
                  <div className="section-head">
                    <h2>讨论与审阅中</h2>
                    <span className="section-count">{activeProposals.length} 项</span>
                  </div>
                  <div className="entry-list">
                    {activeProposals.map((p) => (
                      <article
                        key={p.id}
                        className={`proposal-entry ${erasingIds[p.id] ? 'erasing' : ''}`}
                      >
                        <div className="entry-head">
                          <h3 className="entry-title">{p.title}</h3>
                          <span
                            className={`status-label ${
                              p.status === 'pending_approval' || p.status === 'under_review'
                                ? 'amber'
                                : 'muted'
                            }`}
                          >
                            {humanStatusLabel(p.status)} · v{p.version}
                          </span>
                        </div>

                        {p.hypothesis && (
                          <div className="entry-meta">假说：{p.hypothesis}</div>
                        )}
                        <div className="entry-prose">{p.body}</div>

                        {(p.acceptanceCriteria || p.scopeBounds) && (
                          <div className="entry-meta">
                            {p.acceptanceCriteria ? `完成标准: ${p.acceptanceCriteria}` : ''}
                            {p.acceptanceCriteria && p.scopeBounds ? ' · ' : ''}
                            {p.scopeBounds ? `边界: ${p.scopeBounds}` : ''}
                          </div>
                        )}

                        {p.reviewSummary && (() => {
                          const longSummary =
                            p.reviewSummary.length > 140 || p.reviewSummary.split('\n').length >= 3;
                          const summaryExpanded = Boolean(expandedReviews[p.id]);
                          const foldSuggestions =
                            p.suggestions.length > 2 || p.suggestions.join('').length > 240;
                          const suggestionsExpanded = Boolean(expandedSuggestions[p.id]);
                          return (
                            <div className="margin-callout">
                              <div className="margin-callout-title">
                                审稿批注（{p.reviewVerdict}）
                              </div>
                              <div className={longSummary && !summaryExpanded ? 'clamped-3' : undefined}>
                                {p.reviewSummary}
                              </div>
                              {longSummary && (
                                <button
                                  type="button"
                                  className="fold-trigger"
                                  aria-expanded={summaryExpanded}
                                  onClick={() =>
                                    setExpandedReviews((prev) => ({
                                      ...prev,
                                      [p.id]: !prev[p.id],
                                    }))
                                  }
                                >
                                  <span
                                    className={`fold-chevron ${summaryExpanded ? 'open' : ''}`}
                                    aria-hidden="true"
                                  >
                                    ▸
                                  </span>
                                  <span>{summaryExpanded ? '收起批注' : '展开完整批注'}</span>
                                </button>
                              )}
                              {p.objections.length > 0 && (
                                <ul>
                                  {p.objections.map((o, i) => (
                                    <li key={i}>异议：{o}</li>
                                  ))}
                                </ul>
                              )}
                              {p.suggestions.length > 0 && !foldSuggestions && (
                                <ul>
                                  {p.suggestions.map((s, i) => (
                                    <li key={i}>建议：{s}</li>
                                  ))}
                                </ul>
                              )}
                              {p.suggestions.length > 0 && foldSuggestions && (
                                <>
                                  <button
                                    type="button"
                                    className="fold-trigger"
                                    aria-expanded={suggestionsExpanded}
                                    onClick={() =>
                                      setExpandedSuggestions((prev) => ({
                                        ...prev,
                                        [p.id]: !prev[p.id],
                                      }))
                                    }
                                  >
                                    <span
                                      className={`fold-chevron ${suggestionsExpanded ? 'open' : ''}`}
                                      aria-hidden="true"
                                    >
                                      ▸
                                    </span>
                                    <span>
                                      {suggestionsExpanded
                                        ? '收起建议'
                                        : `展开 ${p.suggestions.length} 条建议`}
                                    </span>
                                  </button>
                                  {suggestionsExpanded && (
                                    <ul className="fold-body">
                                      {p.suggestions.map((s, i) => (
                                        <li key={i}>建议：{s}</li>
                                      ))}
                                    </ul>
                                  )}
                                </>
                              )}
                            </div>
                          );
                        })()}

                        <div className="row-actions">
                          {p.status === 'draft' ? (
                            <button
                              className="btn-primary-amber"
                              onClick={() => void runAction(() => api.requestReview(p.id))}
                            >
                              请 Reviewer 审阅
                            </button>
                          ) : (
                            <button
                              className="btn-primary-mint"
                              onClick={() => void runAction(() => api.freezeProposal(p.id, true))}
                            >
                              拍板冻结并执行
                            </button>
                          )}
                          {p.status === 'draft' && (
                            <button
                              className="btn-link"
                              onClick={() => void runAction(() => api.freezeProposal(p.id, true))}
                            >
                              直接冻结并执行
                            </button>
                          )}
                          <button
                            className="btn-link"
                            onClick={() => void runAction(() => api.freezeProposal(p.id, false))}
                          >
                            仅冻结
                          </button>
                          {p.status !== 'draft' && (
                            <button
                              className="btn-link"
                              onClick={() =>
                                void runAction(() => api.returnProposalToDraft(p.id, '退回重写'))
                              }
                            >
                              退回草稿
                            </button>
                          )}
                          <button
                            className="btn-link"
                            style={{ marginLeft: 'auto' }}
                            onClick={() =>
                              eraseWithFade(p.id, () => api.rejectProposal(p.id, '从黑板擦除'))
                            }
                          >
                            擦掉
                          </button>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              )}

              {(workGroups.length > 0) && (
                <div className="flow-connector">↓ 方案与任务</div>
              )}

              {/* Frozen Plan, Tasks & Job Watcher */}
              {workGroups.map(proposal => (
                  <ExecutionGroup key={proposal?.id ?? 'standalone'} proposal={proposal} snapshot={snapshot}
                    tasks={activeTasks.filter(t => t.proposalId === (proposal?.id ?? null))}
                    jobs={activeJobs.filter(j => taskById.get(j.taskId)?.proposalId === (proposal?.id ?? null))}
                    erasingIds={erasingIds} runAction={runAction} eraseWithFade={eraseWithFade} setNotice={setNotice} />
              ))}
            </div>

            {/* RIGHT MARGIN COLUMN: FINDINGS, EVIDENCE & QUICK NOTES */}
            <aside className="board-margin">
              {(() => {
                const foldableIds = activeNotes.filter(isNoteFoldable).map((m) => m.id);
                const allExpanded =
                  foldableIds.length > 0 && foldableIds.every((id) => Boolean(expandedNotes[id]));
                return (
                  <div className="section-head">
                    <h2>板书便签与实验结论</h2>
                    <div className="row-actions">
                      {foldableIds.length > 0 && (
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() => {
                            const nextState = !allExpanded;
                            setExpandedNotes((prev) => {
                              const copy = { ...prev };
                              for (const id of foldableIds) copy[id] = nextState;
                              return copy;
                            });
                          }}
                        >
                          {allExpanded ? '全部收起' : '全部展开'}
                        </button>
                      )}
                      <span className="section-count">{activeNotes.length} 条</span>
                    </div>
                  </div>
                );
              })()}

              {activeNotes.length === 0 ? (
                <div className="empty-hint">
                  右侧板边暂无便签。你可以写下想法、请 Reviewer 审阅，或通过本地 MCP 从原生对话贴上研究结论。
                </div>
              ) : (
                <div className="entry-list">
                  {activeNotes.map((m) => {
                    const isNeg = m.outcome === 'negative' || m.outcome === 'inconclusive';
                    const isErr = m.outcome === 'error';
                    const foldable = isNoteFoldable(m);
                    const expanded = Boolean(expandedNotes[m.id]);
                    return (
                      <article
                        key={m.id}
                        className={`note-entry ${isNeg ? 'negative' : isErr ? 'error' : ''} ${
                          erasingIds[m.id] ? 'erasing' : ''
                        }`}
                      >
                        <div className="entry-head">
                          <span className="entry-meta">
                            <span className="kind-label">{messageKindLabel(m.kind)}</span> ·{' '}
                            {displayActor(m.fromAgentId)}
                            {m.toAgentId ? ` → ${displayActor(m.toAgentId)}` : ''} ·{' '}
                            {shortTime(m.createdAt)}
                          </span>
                          <div className="row-actions">
                            {m.outcome && (
                              <span
                                className={`status-label ${
                                  isNeg ? 'lavender' : isErr ? 'coral' : 'mint'
                                }`}
                              >
                                {m.outcome === 'negative' ? '有效负结果' : m.outcome}
                              </span>
                            )}
                            <button
                              className="btn-link"
                              title="擦掉这条便签"
                              onClick={() =>
                                eraseWithFade(m.id, () => api.resolveMessage(m.id, true))
                              }
                            >
                              擦掉
                            </button>
                          </div>
                        </div>
                        <div
                          className={`note-summary ${
                            !expanded && m.summary.length > 180 ? 'clamped-3' : ''
                          }`}
                        >
                          {m.summary}
                        </div>
                        {foldable && (
                          <div className="fold-bar">
                            <button
                              type="button"
                              className="fold-trigger"
                              aria-expanded={expanded}
                              onClick={() =>
                                setExpandedNotes((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                              }
                            >
                              <span
                                className={`fold-chevron ${expanded ? 'open' : ''}`}
                                aria-hidden="true"
                              >
                                ▸
                              </span>
                              <span>
                                {expanded ? '收起详情' : `展开详情（${describeNoteFold(m)}）`}
                              </span>
                            </button>
                            {expanded && (
                              <button
                                type="button"
                                className="btn-link"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(
                                    [m.summary, m.body].filter(Boolean).join('\n\n')
                                  );
                                  setNotice('已复制便签全文');
                                }}
                              >
                                复制全文
                              </button>
                            )}
                          </div>
                        )}
                        {expanded && (m.body.trim() || m.artifactPaths.length > 0) && (
                          <div className="fold-body">
                            {m.body.trim() && <div className="fold-prose">{m.body}</div>}
                            {m.artifactPaths.length > 0 && (
                              <div className="artifact-list">
                                {m.artifactPaths.map((p) => (
                                  <button
                                    key={p}
                                    className="artifact-btn"
                                    onClick={() => {
                                      void navigator.clipboard?.writeText(p);
                                      setNotice(`已复制路径: ${p}`);
                                    }}
                                  >
                                    {p}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}

              <div className="quick-note-form">
                <input
                  type="text"
                  value={noteText}
                  onChange={(e) => setNoteText(e.target.value)}
                  placeholder="顺手留一句板书批注或给 Agent 传话"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && noteText.trim()) {
                      void runAction(async () => {
                        await api.postMessage({
                          projectId: snapshot.project.id,
                          toAgentId: noteToAgent || null,
                          kind: 'note',
                          summary: noteText.trim(),
                          wakeTarget: Boolean(noteToAgent && noteWake),
                        });
                        setNoteText('');
                      });
                    }
                  }}
                />
                <div className="row-actions">
                  <select value={noteToAgent} onChange={(e) => setNoteToAgent(e.target.value)}>
                    <option value="">全体可见</option>
                    {snapshot.agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        @{a.name}
                      </option>
                    ))}
                  </select>
                  {noteToAgent && (
                    <label className="row-actions" style={{ fontSize: 'var(--text-sm)', color: 'var(--chalk-muted)' }}>
                      <input
                        type="checkbox"
                        checked={noteWake}
                        onChange={(e) => setNoteWake(e.target.checked)}
                      />
                      <span>立即唤醒</span>
                    </label>
                  )}
                  <button
                    className="btn-primary-mint"
                    style={{ marginLeft: 'auto' }}
                    disabled={!noteText.trim()}
                    onClick={() =>
                      void runAction(async () => {
                        await api.postMessage({
                          projectId: snapshot.project.id,
                          toAgentId: noteToAgent || null,
                          kind: 'note',
                          summary: noteText.trim(),
                          wakeTarget: Boolean(noteToAgent && noteWake),
                        });
                        setNoteText('');
                      })
                    }
                  >
                    贴上便签
                  </button>
                </div>
              </div>
            </aside>
          </div>
        </main>
      )}

      {/* SLIDE-OVER AGENT TECHNICAL DRAWER */}
      {(drawerAgent || isCreatingAgent) && (
        <div
          className="drawer-backdrop"
          onClick={() => {
            setDrawerAgent(null);
            setIsCreatingAgent(false);
          }}
        >
          <div
            className="drawer"
            role="dialog"
            aria-modal="true"
            aria-label={isCreatingAgent ? '新增协作 Agent' : drawerAgent?.name}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="entry-head">
              <h2 className="entry-title" style={{ margin: 0 }}>
                {isCreatingAgent ? '新增协作 Agent' : drawerAgent?.name}
              </h2>
              <button
                className="btn-link"
                onClick={() => {
                  setDrawerAgent(null);
                  setIsCreatingAgent(false);
                }}
              >
                关闭
              </button>
            </div>

            {drawerAgent && (
              <>
                <div className="entry-meta">
                  状态: {drawerAgent.status} · 模型: {drawerAgent.model || 'CLI 默认'} · 思考:{' '}
                  {drawerAgent.reasoningEffort || '默认'} · Session:{' '}
                  {drawerAgent.nativeSessionId ?? '尚未建立'}
                </div>
                {drawerAgent.lastError && (
                  <div className="status-label coral">{drawerAgent.lastError}</div>
                )}

                <div className="drawer-section">
                  <strong>手动唤醒</strong>
                  <textarea
                    rows={3}
                    aria-label="手动唤醒指令"
                    value={wakePrompt}
                    onChange={(e) => setWakePrompt(e.target.value)}
                  />
                  <div className="row-actions">
                    <button
                      className="btn-primary-mint"
                      onClick={() =>
                        void runAction(async () => {
                          await api.wakeAgent(drawerAgent.id, wakePrompt);
                          setDrawerAgent(null);
                        })
                      }
                    >
                      唤醒这一轮
                    </button>
                    {drawerAgent.status === 'running' && (
                      <button
                        className="btn-danger-link"
                        onClick={() => void runAction(() => api.abortAgent(drawerAgent.id))}
                      >
                        中止运行
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}

            <div className="drawer-section">
              <strong>{isCreatingAgent ? '参数配置' : '修改配置'}</strong>
              <label className="drawer-field">
                <span className="drawer-field-label">显示名称</span>
                <input
                  placeholder="显示名称"
                  value={agentForm.name}
                  onChange={(e) => setAgentForm({ ...agentForm, name: e.target.value })}
                />
              </label>
              <div className="row-actions">
                <select
                  aria-label="角色"
                  value={agentForm.role}
                  onChange={(e) => setAgentForm({ ...agentForm, role: e.target.value })}
                >
                  <option value="reviewer">reviewer</option>
                  <option value="executor">executor</option>
                  <option value="supervisor">supervisor</option>
                </select>
                <select
                  aria-label="Harness"
                  value={agentForm.harness}
                  onChange={(e) =>
                    setAgentForm({
                      ...agentForm,
                      harness: e.target.value,
                      permissionMode: e.target.value === 'droid' ? 'medium' : 'approve-for-me',
                    })
                  }
                >
                  <option value="droid">droid</option>
                  <option value="codex">codex</option>
                  <option value="mock">mock</option>
                </select>
              </div>
              <div className="row-actions">
                <label className="drawer-field" style={{ flex: 1 }}>
                  <span className="drawer-field-label">模型</span>
                  <input
                    list={agentForm.harness === 'codex' ? 'codex-models' : 'droid-models'}
                    placeholder={
                      agentForm.harness === 'codex'
                        ? '留空走默认 gpt-6.2-sol'
                        : '留空走 CLI 默认'
                    }
                    value={agentForm.model}
                    onChange={(e) => setAgentForm({ ...agentForm, model: e.target.value })}
                  />
                </label>
                <label className="drawer-field">
                  <span className="drawer-field-label">思考强度</span>
                  <select
                    aria-label="思考强度"
                    value={agentForm.reasoningEffort}
                    onChange={(e) => setAgentForm({ ...agentForm, reasoningEffort: e.target.value })}
                  >
                    <option value="">CLI 默认</option>
                    <option value="off">off</option>
                    <option value="minimal">minimal</option>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="xhigh">xhigh</option>
                    <option value="max">max</option>
                  </select>
                </label>
              </div>
              <datalist id="droid-models">
                <option value="claude-opus-5-5" />
                <option value="claude-opus-5" />
                <option value="claude-opus-4-8" />
                <option value="claude-sonnet-5" />
                <option value="gpt-6-astra" />
                <option value="gpt-6-sol" />
              </datalist>
              <datalist id="codex-models">
                <option value="gpt-6.2-sol" />
                <option value="gpt-6-astra" />
                <option value="gpt-6.2-astra" />
              </datalist>
              <label className="drawer-field">
                <span className="drawer-field-label">权限策略</span>
                <input
                  placeholder="medium / approve-for-me"
                  value={agentForm.permissionMode}
                  onChange={(e) => setAgentForm({ ...agentForm, permissionMode: e.target.value })}
                />
              </label>
              <label className="drawer-field">
                <span className="drawer-field-label">System Prompt</span>
                <textarea
                  rows={3}
                  placeholder="System Prompt"
                  value={agentForm.systemPrompt}
                  onChange={(e) => setAgentForm({ ...agentForm, systemPrompt: e.target.value })}
                />
              </label>
              <div className="row-actions">
                <button
                  className="btn-primary-mint"
                  onClick={() =>
                    void runAction(async () => {
                      if (isCreatingAgent && snapshot) {
                        await api.createAgent({ projectId: snapshot.project.id, ...agentForm });
                      } else if (drawerAgent) {
                        await api.updateAgent(drawerAgent.id, agentForm);
                      }
                      setDrawerAgent(null);
                      setIsCreatingAgent(false);
                    })
                  }
                >
                  保存配置
                </button>
                {drawerAgent?.nativeSessionId && (
                  <button
                    className="btn-danger-link"
                    onClick={() =>
                      void runAction(async () => {
                        await api.updateAgent(drawerAgent.id, { nativeSessionId: null });
                        setDrawerAgent(null);
                      })
                    }
                  >
                    重置会话记忆
                  </button>
                )}
              </div>
            </div>

            {agentRawLog !== null && (
              <div className="drawer-section">
                <strong>最近一次 Turn 原始日志</strong>
                <div className="log-tail">{agentRawLog}</div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* SLIDE-OVER HISTORY / ERASER DRAWER */}
      {showHistoryDrawer && snapshot && (
        <div className="drawer-backdrop" onClick={() => setShowHistoryDrawer(false)}>
          <div
            className="drawer"
            role="dialog"
            aria-modal="true"
            aria-label="已擦除内容与审计历史"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="entry-head">
              <h2 className="entry-title" style={{ margin: 0 }}>
                已擦除内容与审计历史
              </h2>
              <button className="btn-link" onClick={() => setShowHistoryDrawer(false)}>
                关闭
              </button>
            </div>

            <div className="drawer-section">
              <strong>已归档 / 已取代 / 已拒绝方案</strong>
              {snapshot.proposals
                .filter((p) => ['completed', 'superseded', 'rejected'].includes(p.status))
                .map((p) => (
                  <div className="task-row" key={p.id}>
                    <div className="entry-head">
                      <strong>
                        {p.title} (v{p.version})
                      </strong>
                      <span className="status-label muted">{p.status}</span>
                    </div>
                    <div className="entry-prose">{p.body}</div>
                  </div>
                ))}
            </div>

            <div className="drawer-section">
              <strong>已完成任务</strong>
              {snapshot.tasks
                .filter((t) => t.status === 'done')
                .map((t) => (
                  <div className="task-row" key={t.id}>
                    <div className="entry-head">
                      <strong>{t.title}</strong>
                      {t.outcome && <span className="status-label muted">{t.outcome}</span>}
                    </div>
                    {t.summary && <div className="entry-prose">{t.summary}</div>}
                  </div>
                ))}
            </div>

            <div className="drawer-section">
              <strong>已擦除便签（可贴回黑板）</strong>
              {snapshot.messages
                .filter((m) => m.resolved)
                .map((m) => (
                  <div className="task-row" key={m.id}>
                    <div className="entry-head">
                      <span className="entry-meta">{displayActor(m.fromAgentId)}</span>
                      <button
                        className="btn-link"
                        onClick={() => void runAction(() => api.resolveMessage(m.id, false))}
                      >
                        贴回黑板
                      </button>
                    </div>
                    <div>{m.summary}</div>
                  </div>
                ))}
            </div>

            <div className="drawer-section">
              <strong>事件审计轨迹 ({snapshot.events.length})</strong>
              {snapshot.events.slice(0, 30).map((ev) => (
                <div className="entry-meta" key={ev.id}>
                  {shortTime(ev.createdAt)} · {ev.type} ({ev.actor})
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* NEW PROJECT MODAL */}
      {showNewProject && (
        <div className="modal-backdrop" onClick={() => setShowNewProject(false)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label="新建科研黑板项目"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="entry-title" style={{ margin: 0 }}>
              新建科研黑板项目
            </h2>
            <input
              placeholder="项目名称（例如：SciEvoBench）"
              value={newProjName}
              onChange={(e) => setNewProjName(e.target.value)}
            />
            <input
              placeholder="科研目录绝对路径（例如：/path/to/SciEvoBench）"
              value={newProjDir}
              onChange={(e) => setNewProjDir(e.target.value)}
            />
            <textarea
              rows={2}
              placeholder="研究目标（可选）"
              value={newProjGoal}
              onChange={(e) => setNewProjGoal(e.target.value)}
            />
            <div className="row-actions">
              <button
                className="btn-primary-mint"
                onClick={() =>
                  void runAction(async () => {
                    const res = await api.createProject({
                      name: newProjName,
                      goal: newProjGoal,
                      workspaceDir: newProjDir,
                    });
                    selectProject(res.project.id);
                    setShowNewProject(false);
                    setNewProjName('');
                    setNewProjDir('');
                    setNewProjGoal('');
                  })
                }
              >
                创建
              </button>
              <button className="btn-link" onClick={() => setShowNewProject(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ExecutionGroup({ proposal, snapshot, tasks, jobs, erasingIds, runAction, eraseWithFade, setNotice }: {
  proposal: Proposal | null;
  snapshot: ProjectSnapshot;
  tasks: ProjectSnapshot['tasks'];
  jobs: ProjectSnapshot['jobs'];
  erasingIds: Record<string, boolean>;
  runAction: (action: () => Promise<unknown>) => Promise<void>;
  eraseWithFade: (id: string, action: () => Promise<unknown>) => void;
  setNotice: (text: string) => void;
}) {
  // Add task inline inside frozen section
  const [showAddTask, setShowAddTask] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');

  // Expand frozen proposal body, task summaries/artifacts, and safe archive confirm
  const [expandFrozenBody, setExpandFrozenBody] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [expandedTaskSummaries, setExpandedTaskSummaries] = useState<Record<string, boolean>>({});
  const [expandedTaskArtifacts, setExpandedTaskArtifacts] = useState<Record<string, boolean>>({});

  const allGroupTasks = snapshot.tasks.filter((t) => t.proposalId === (proposal?.id ?? null));
  const totalCount = allGroupTasks.length;
  const doneCount = allGroupTasks.filter((t) => t.status === 'done').length;
  const unfinishedCount = tasks.length;

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="section-head">
        <h2>{proposal ? proposal.title : '独立任务'}</h2>
        {(!proposal || proposal.status === 'frozen') && (
          <button className="btn-link" onClick={() => setShowAddTask(v => !v)}>
            {showAddTask ? '收起' : '+ 加任务'}
          </button>
        )}
      </div>

      {showAddTask && (
        <div className="row-actions">
          <input
            style={{ flex: 1 }}
            placeholder="添加一项待执行任务"
            value={newTaskTitle}
            onChange={(e) => setNewTaskTitle(e.target.value)}
          />
          <button
            className="btn-primary-mint"
            onClick={() => {
              if (!newTaskTitle.trim()) return;
              const exec = snapshot.agents.find((a) => a.role === 'executor');
              void runAction(async () => {
                await api.createTask({
                  projectId: snapshot.project.id,
                  proposalId: proposal?.id ?? null,
                  title: newTaskTitle.trim(),
                  assigneeAgentId: proposal?.executorAgentId ?? exec?.id ?? null,
                  status: 'ready',
                });
                setNewTaskTitle('');
                setShowAddTask(false);
              });
            }}
          >
            添加
          </button>
        </div>
      )}

      {proposal?.status === 'frozen' && (
        <article
          className={`frozen-sheet ${
            erasingIds[proposal.id] ? 'erasing' : ''
          }`}
        >
          <div className="entry-head">
            <h3 className="entry-title">
              冻结方案
            </h3>
            <span className="status-label mint">
              已冻结 · v{proposal.version}
              {totalCount > 0 ? ` · ${doneCount}/${totalCount} 完成` : ''}
            </span>
          </div>
          {(expandFrozenBody || proposal.body.length <= 240) && (
            <div className="entry-prose">{proposal.body}</div>
          )}
          {(proposal.acceptanceCriteria || proposal.scopeBounds) && (
            <div className="entry-meta">
              {proposal.acceptanceCriteria
                ? `完成标准: ${proposal.acceptanceCriteria}`
                : ''}
              {proposal.acceptanceCriteria && proposal.scopeBounds
                ? ' · '
                : ''}
              {proposal.scopeBounds
                ? `授权边界: ${proposal.scopeBounds}`
                : ''}
            </div>
          )}
          <div className="row-actions">
            {unfinishedCount === 0 ? (
              <button
                className="btn-primary-mint"
                onClick={() =>
                  eraseWithFade(proposal.id, () =>
                    api.completeProposal(proposal.id)
                  )
                }
              >
                验收并归档方案
              </button>
            ) : (
              <button
                className="btn-link"
                onClick={() => setConfirmArchive((v) => !v)}
              >
                提前归档整个方案
              </button>
            )}
            {proposal.body.length > 240 && (
              <button
                className="btn-link"
                onClick={() => setExpandFrozenBody((v) => !v)}
              >
                {expandFrozenBody ? '收起正文' : '展开正文'}
              </button>
            )}
          </div>
          {confirmArchive && unfinishedCount > 0 && (
            <div className="inline-confirm">
              <span>仍有 {unfinishedCount} 项任务未完成，归档方案将停止后续自动派发。</span>
              <div className="row-actions">
                <button
                  className="btn-danger-link"
                  onClick={() => {
                    setConfirmArchive(false);
                    eraseWithFade(proposal.id, () =>
                      api.completeProposal(proposal.id)
                    );
                  }}
                >
                  确认归档方案
                </button>
                <button
                  className="btn-link"
                  onClick={() => setConfirmArchive(false)}
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </article>
      )}

      {tasks.length > 0 && (
        <div className="entry-list">
          {tasks.map((t) => {
            const unmetDeps = t.dependsOn
              .map((depId) => snapshot.tasks.find((d) => d.id === depId))
              .filter((d): d is NonNullable<typeof d> => Boolean(d && d.status !== 'done'));
            const longSummary = Boolean(
              t.summary && (t.summary.length > 160 || t.summary.split('\n').length >= 3)
            );
            const summaryExpanded = Boolean(expandedTaskSummaries[t.id]);
            const foldArtifacts = t.artifactPaths.length > 3;
            const artifactsExpanded = Boolean(expandedTaskArtifacts[t.id]);
            return (
              <div
                key={t.id}
                className={`task-row ${erasingIds[t.id] ? 'erasing' : ''}`}
              >
                <div className="entry-head">
                  <span className="task-title">{t.title}</span>
                  <div className="row-actions">
                    {t.outcome && (
                      <span
                        className={`status-label ${
                          t.outcome === 'negative' || t.outcome === 'inconclusive'
                            ? 'lavender'
                            : t.outcome === 'error'
                              ? 'coral'
                              : 'mint'
                        }`}
                      >
                        {t.outcome === 'negative' ? '有效负结果' : t.outcome}
                      </span>
                    )}
                    <span
                      className={`status-label ${
                        t.status === 'running' || t.status === 'watching_job'
                          ? 'mint'
                          : t.status === 'awaiting_review'
                            ? 'amber'
                            : t.status === 'failed' || t.status === 'blocked'
                              ? 'coral'
                              : 'muted'
                      }`}
                    >
                      {humanStatusLabel(t.status)}
                    </span>
                  </div>
                </div>

                {t.status === 'pending' && unmetDeps.length > 0 && (
                  <div className="entry-meta">
                    前置待完成: {unmetDeps.map((d) => d.title).join('、')}
                  </div>
                )}

                {t.summary && (
                  <>
                    <div
                      className={`entry-prose ${
                        longSummary && !summaryExpanded ? 'clamped-2' : ''
                      }`}
                    >
                      {t.summary}
                    </div>
                    {longSummary && (
                      <button
                        type="button"
                        className="fold-trigger"
                        aria-expanded={summaryExpanded}
                        onClick={() =>
                          setExpandedTaskSummaries((prev) => ({
                            ...prev,
                            [t.id]: !prev[t.id],
                          }))
                        }
                      >
                        <span
                          className={`fold-chevron ${summaryExpanded ? 'open' : ''}`}
                          aria-hidden="true"
                        >
                          ▸
                        </span>
                        <span>{summaryExpanded ? '收起' : '展开摘要'}</span>
                      </button>
                    )}
                  </>
                )}

                {t.artifactPaths.length > 0 && !foldArtifacts && (
                  <div className="row-actions">
                    {t.artifactPaths.map((p) => (
                      <button
                        key={p}
                        className="artifact-btn"
                        onClick={() => {
                          void navigator.clipboard?.writeText(p);
                          setNotice(`已复制路径: ${p}`);
                        }}
                      >
                        {p}
                      </button>
                    ))}
                  </div>
                )}

                {t.artifactPaths.length > 0 && foldArtifacts && (
                  <>
                    <button
                      type="button"
                      className="fold-trigger"
                      aria-expanded={artifactsExpanded}
                      onClick={() =>
                        setExpandedTaskArtifacts((prev) => ({
                          ...prev,
                          [t.id]: !prev[t.id],
                        }))
                      }
                    >
                      <span
                        className={`fold-chevron ${artifactsExpanded ? 'open' : ''}`}
                        aria-hidden="true"
                      >
                        ▸
                      </span>
                      <span>
                        {artifactsExpanded
                          ? '收起证据'
                          : `查看 ${t.artifactPaths.length} 份证据路径`}
                      </span>
                    </button>
                    {artifactsExpanded && (
                      <div className="fold-body">
                        <div className="artifact-list">
                          {t.artifactPaths.map((p) => (
                            <button
                              key={p}
                              className="artifact-btn"
                              onClick={() => {
                                void navigator.clipboard?.writeText(p);
                                setNotice(`已复制路径: ${p}`);
                              }}
                            >
                              {p}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}

                <div className="row-actions">
                  <button
                    className="btn-link"
                    style={{ color: 'var(--chalk-mint)' }}
                    disabled={Boolean(proposal && proposal.status !== 'frozen') ||
                      t.dependsOn.some(id => !snapshot.tasks.some(d => d.id === id && d.status === 'done'))}
                    onClick={() => void runAction(() => api.wakeTask(t.id))}
                  >
                    唤醒执行
                  </button>
                  <button
                    className={t.status === 'awaiting_review' ? 'btn-primary-mint' : 'btn-link'}
                    style={{ marginLeft: 'auto' }}
                    onClick={() =>
                      eraseWithFade(t.id, () =>
                        api.updateTask(t.id, {
                          status: 'done',
                          summary: t.summary ?? '已完成并擦除',
                        })
                      )
                    }
                  >
                    {t.status === 'awaiting_review' ? '确认通过并标记完成' : '标记任务完成'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {jobs.map((j) => (
        <div className="watcher-block" key={j.id}>
          <div className="entry-head">
            <span className="entry-meta path-text">
              Watcher · PID {j.pid ?? 'n/a'} · {j.logPath}
            </span>
            <span
              className={`status-label ${
                j.status === 'running'
                  ? 'mint'
                  : j.status === 'failed'
                    ? 'coral'
                    : 'amber'
              }`}
            >
              {j.status}
            </span>
          </div>
          {j.matchedError && (
            <div className="status-label coral">{j.matchedError}</div>
          )}
          {j.lastLogTail && <div className="log-tail">{j.lastLogTail.slice(-900)}</div>}
        </div>
      ))}
    </section>
  );
}
