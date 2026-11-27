import React, { useCallback, useEffect, useMemo, useState } from 'react';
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

export default function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [snapshot, setSnapshot] = useState<ProjectSnapshot | null>(null);

  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const [workspaceInput, setWorkspaceInput] = useState('');

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [erasingIds, setErasingIds] = useState<Record<string, boolean>>({});

  // Quick chalk composer ("写上去")
  const [draftBody, setDraftBody] = useState('');
  const [showBounds, setShowBounds] = useState(false);
  const [draftCriteria, setDraftCriteria] = useState('');
  const [draftBounds, setDraftBounds] = useState('');

  // Quick note footer
  const [noteText, setNoteText] = useState('');
  const [noteToAgent, setNoteToAgent] = useState('');
  const [noteWake, setNoteWake] = useState(false);

  // Add task inline inside frozen section
  const [showAddTask, setShowAddTask] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');

  // Expand frozen proposal body
  const [expandFrozenBody, setExpandFrozenBody] = useState(false);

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

  const refreshProjects = useCallback(async () => {
    const res = await api.listProjects();
    setProjects(res.projects);
    if (!activeProjectId && res.projects.length > 0) {
      setActiveProjectId(res.projects[0].id);
    }
  }, [activeProjectId]);

  const refreshSnapshot = useCallback(async (projectId: string) => {
    if (!projectId) return;
    const snap = await api.getSnapshot(projectId);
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

  const openFrozenProposal = useMemo<Proposal | null>(
    () => snapshot?.proposals.find((p) => p.status === 'frozen') ?? null,
    [snapshot]
  );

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
    () => snapshot?.jobs.filter((j) => j.status === 'running' || j.status === 'failed' || j.status === 'timed_out') ?? [],
    [snapshot]
  );

  const activeNotes = useMemo(
    () => snapshot?.messages.filter((m) => !m.resolved) ?? [],
    [snapshot]
  );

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
    const hasFrozen = Boolean(openFrozenProposal);
    const hasExec = activeTasks.length > 0 || activeJobs.some((j) => j.status === 'running');
    const hasFindings = activeNotes.some(
      (m) => m.kind === 'finding' || m.kind === 'review' || m.outcome !== null
    );
    return { hasDraft, hasReview, hasFrozen, hasExec, hasFindings };
  }, [activeProposals, openFrozenProposal, activeTasks, activeJobs, activeNotes]);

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
      {(notice || errorMsg) && (
        <div className={`toast-banner ${errorMsg ? 'error' : ''}`}>
          <span>{errorMsg ?? notice}</span>
          <button
            className="small ghost"
            onClick={() => {
              setNotice(null);
              setErrorMsg(null);
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* TOP CHALK TRAY */}
      <header className="chalk-tray">
        <div className="tray-left">
          <span className="brand-mark">A2A Blackboard</span>
          <select
            className="project-select"
            value={activeProjectId}
            onChange={(e) => setActiveProjectId(e.target.value)}
            aria-label="选择项目"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button
            className="small ghost"
            title="新建黑板项目"
            onClick={() => setShowNewProject(true)}
          >
            + 新项目
          </button>

          {snapshot && !editingWorkspace && (
            <button
              className="workspace-chip"
              title={`当前工作目录: ${snapshot.project.workspaceDir}（点击修改）`}
              onClick={() => setEditingWorkspace(true)}
            >
              <span className={`status-dot ${snapshot.workspaceExists ? 'ok' : 'bad'}`} />
              <span>📁 {shortFolder(snapshot.project.workspaceDir)}</span>
            </button>
          )}

          {snapshot && editingWorkspace && (
            <div className="workspace-edit">
              <input
                value={workspaceInput}
                onChange={(e) => setWorkspaceInput(e.target.value)}
                placeholder="/Users/yui/Dev/..."
                autoFocus
              />
              <button
                className="small chalk-mint"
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
                className="small ghost"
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
                className="agent-dot-btn"
                onClick={() => void openAgentDrawer(agent)}
                title={`${agent.name} (${agent.harness}) · 点击查看详情或手动唤醒`}
              >
                <span className={`status-dot ${agent.status}`} />
                <span>{agent.name}</span>
              </button>
            ))}
            <button
              className="small ghost"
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
            <button
              className="small ghost"
              onClick={() => setShowHistoryDrawer(true)}
            >
              已擦除 / 历史 ({archivedCount})
            </button>
          </div>
        )}
      </header>

      {/* MAIN BLACKBOARD FLOW */}
      {snapshot && (
        <main className="chalkboard-canvas">
          {/* Natural Flow Indicator */}
          <div className="flow-breadcrumb">
            <span className={`flow-step ${activeStageFlags.hasDraft ? 'active' : ''}`}>写上想法</span>
            <span className="flow-arrow">→</span>
            <span className={`flow-step ${activeStageFlags.hasReview ? 'active' : ''}`}>审阅批注</span>
            <span className="flow-arrow">→</span>
            <span className={`flow-step ${activeStageFlags.hasFrozen ? 'active' : ''}`}>拍板冻结</span>
            <span className="flow-arrow">→</span>
            <span className={`flow-step ${activeStageFlags.hasExec ? 'active' : ''}`}>实验推进</span>
            <span className="flow-arrow">→</span>
            <span className={`flow-step ${activeStageFlags.hasFindings ? 'active' : ''}`}>结论留证</span>
          </div>

          {/* Urgent Human Alerts (only when present) */}
          {(openHumanRequests.length > 0 || pendingAmendments.length > 0) && (
            <section className="alerts-stack">
              {openHumanRequests.map((hr) => (
                <div className="alert-chalk" key={hr.id}>
                  <div className="card-top">
                    <strong style={{ color: 'var(--chalk-yellow)' }}>✋ 待你裁决：{hr.topic}</strong>
                    <span className="chalk-chip yellow">{hr.agentId}</span>
                  </div>
                  {hr.details && <div className="chalk-body">{hr.details}</div>}
                  <div className="row-actions">
                    {hr.options.map((opt) => (
                      <button
                        key={opt}
                        className="small chalk-yellow"
                        onClick={() => void runAction(() => api.resolveHumanRequest(hr.id, opt))}
                      >
                        {opt}
                      </button>
                    ))}
                    <button
                      className="small"
                      onClick={() =>
                        void runAction(() => api.resolveHumanRequest(hr.id, 'Handled by human'))
                      }
                    >
                      已处理 · 擦掉
                    </button>
                  </div>
                </div>
              ))}

              {pendingAmendments.map((amd) => (
                <div className="alert-chalk" key={amd.id}>
                  <div className="card-top">
                    <strong style={{ color: 'var(--chalk-yellow)' }}>
                      ✎ 冻结方案修订请求：{amd.reason}
                    </strong>
                    <span className="chalk-chip yellow">{amd.requestedByAgentId}</span>
                  </div>
                  <div className="chalk-body">{amd.proposedDiff}</div>
                  <div className="row-actions">
                    <button
                      className="small chalk-mint"
                      onClick={() =>
                        void runAction(() => api.resolveAmendment(amd.id, true, 'Approved'))
                      }
                    >
                      批准修订（生成新冻结版）
                    </button>
                    <button
                      className="small chalk-danger"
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

          {/* ZONE 1: WRITE ONTO BOARD */}
          <section className="chalk-composer">
            <textarea
              value={draftBody}
              onChange={(e) => setDraftBody(e.target.value)}
              placeholder="在黑板上写下一个想法、假说或实验方案…（第一行自动作为标题，支持直接粘贴 Antigravity 讨论结论）"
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
              <button
                className="small ghost"
                onClick={() => setShowBounds((v) => !v)}
              >
                {showBounds ? '收起边界/标准' : '+ 补充边界或完成标准'}
              </button>
              <div className="row-actions">
                <button
                  className="small chalk-primary"
                  disabled={!draftBody.trim()}
                  onClick={() => handleWriteProposal(false)}
                >
                  贴上黑板
                </button>
                <button
                  className="small chalk-yellow"
                  disabled={!draftBody.trim()}
                  onClick={() => handleWriteProposal(true)}
                >
                  贴上并请 Reviewer 审
                </button>
              </div>
            </div>
          </section>

          {/* ZONE 2: DISCUSSION & PENDING APPROVAL */}
          {activeProposals.length > 0 && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="section-label">
                <span>讨论与审阅中</span>
                <span>{activeProposals.length} 项</span>
              </div>
              {activeProposals.map((p) => (
                <div
                  key={p.id}
                  className={`chalk-card ${erasingIds[p.id] ? 'erasing' : ''}`}
                >
                  <div className="card-top">
                    <h3 className="card-title">{p.title}</h3>
                    <span
                      className={`chalk-chip ${
                        p.status === 'pending_approval' || p.status === 'under_review'
                          ? 'yellow'
                          : ''
                      }`}
                    >
                      {humanStatusLabel(p.status)} · v{p.version}
                    </span>
                  </div>

                  {p.hypothesis && (
                    <div style={{ color: 'var(--chalk-muted)', fontSize: 13 }}>
                      假说：{p.hypothesis}
                    </div>
                  )}
                  <div className="chalk-body">{p.body}</div>

                  {(p.acceptanceCriteria || p.scopeBounds) && (
                    <div className="mono-muted">
                      {p.acceptanceCriteria ? `完成标准: ${p.acceptanceCriteria}` : ''}
                      {p.acceptanceCriteria && p.scopeBounds ? '  |  ' : ''}
                      {p.scopeBounds ? `边界: ${p.scopeBounds}` : ''}
                    </div>
                  )}

                  {p.reviewSummary && (
                    <div className="margin-note">
                      <div>
                        <strong>审稿批注（{p.reviewVerdict}）：</strong>
                        {p.reviewSummary}
                      </div>
                      {p.objections.length > 0 && (
                        <ul>
                          {p.objections.map((o, i) => (
                            <li key={i}>异议：{o}</li>
                          ))}
                        </ul>
                      )}
                      {p.suggestions.length > 0 && (
                        <ul>
                          {p.suggestions.map((s, i) => (
                            <li key={i}>建议：{s}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="row-actions">
                    {p.status === 'draft' && (
                      <button
                        className="small chalk-yellow"
                        onClick={() => void runAction(() => api.requestReview(p.id))}
                      >
                        请 Reviewer 审阅
                      </button>
                    )}
                    <button
                      className="small chalk-mint"
                      onClick={() => void runAction(() => api.freezeProposal(p.id, true))}
                    >
                      拍板冻结并执行
                    </button>
                    <button
                      className="small"
                      onClick={() => void runAction(() => api.freezeProposal(p.id, false))}
                    >
                      仅冻结
                    </button>
                    {p.status !== 'draft' && (
                      <button
                        className="small ghost"
                        onClick={() =>
                          void runAction(() => api.returnProposalToDraft(p.id, '退回重写'))
                        }
                      >
                        退回草稿
                      </button>
                    )}
                    <button
                      className="small ghost"
                      style={{ marginLeft: 'auto' }}
                      onClick={() =>
                        eraseWithFade(p.id, () => api.rejectProposal(p.id, '从黑板擦除'))
                      }
                    >
                      ✕ 擦掉
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* CONNECTOR */}
          {(openFrozenProposal || activeTasks.length > 0 || activeJobs.length > 0) && (
            <div className="flow-connector">↓</div>
          )}

          {/* ZONE 3: FROZEN PLAN & EXECUTION */}
          {(openFrozenProposal || activeTasks.length > 0 || activeJobs.length > 0) && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="section-label">
                <span>已冻结推进中</span>
                <button className="small ghost" onClick={() => setShowAddTask((v) => !v)}>
                  {showAddTask ? '收起' : '+ 加任务'}
                </button>
              </div>

              {showAddTask && (
                <div className="chalk-card">
                  <div className="row-actions">
                    <input
                      style={{ flex: 1 }}
                      placeholder="临时加一项待执行任务…"
                      value={newTaskTitle}
                      onChange={(e) => setNewTaskTitle(e.target.value)}
                    />
                    <button
                      className="small chalk-mint"
                      onClick={() => {
                        if (!newTaskTitle.trim()) return;
                        const exec = snapshot.agents.find((a) => a.role === 'executor');
                        void runAction(async () => {
                          await api.createTask({
                            projectId: snapshot.project.id,
                            proposalId: openFrozenProposal?.id ?? null,
                            title: newTaskTitle.trim(),
                            assigneeAgentId: exec?.id ?? null,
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
                </div>
              )}

              {openFrozenProposal && (
                <div
                  className={`chalk-card frozen ${
                    erasingIds[openFrozenProposal.id] ? 'erasing' : ''
                  }`}
                >
                  <div className="card-top">
                    <h3 className="card-title">
                      🔒 {openFrozenProposal.title}{' '}
                      <span className="mono-muted">v{openFrozenProposal.version}</span>
                    </h3>
                    <div className="row-actions">
                      <button
                        className="small ghost"
                        onClick={() => setExpandFrozenBody((v) => !v)}
                      >
                        {expandFrozenBody ? '收起正文' : '展开正文'}
                      </button>
                      <button
                        className="small chalk-mint"
                        onClick={() =>
                          eraseWithFade(openFrozenProposal.id, () =>
                            api.completeProposal(openFrozenProposal.id)
                          )
                        }
                      >
                        ✓ 完成并擦离黑板
                      </button>
                    </div>
                  </div>
                  {(expandFrozenBody || openFrozenProposal.body.length <= 240) && (
                    <div className="chalk-body">{openFrozenProposal.body}</div>
                  )}
                  {(openFrozenProposal.acceptanceCriteria || openFrozenProposal.scopeBounds) && (
                    <div className="mono-muted">
                      {openFrozenProposal.acceptanceCriteria
                        ? `完成标准: ${openFrozenProposal.acceptanceCriteria}`
                        : ''}
                      {openFrozenProposal.acceptanceCriteria && openFrozenProposal.scopeBounds
                        ? '  |  '
                        : ''}
                      {openFrozenProposal.scopeBounds
                        ? `授权边界: ${openFrozenProposal.scopeBounds}`
                        : ''}
                    </div>
                  )}
                </div>
              )}

              {activeTasks.length > 0 && (
                <div className="tasks-list">
                  {activeTasks.map((t) => (
                    <div
                      key={t.id}
                      className={`task-row ${erasingIds[t.id] ? 'erasing' : ''}`}
                    >
                      <div className="card-top">
                        <strong>{t.title}</strong>
                        <div className="row-actions">
                          {t.outcome && (
                            <span
                              className={`chalk-chip ${
                                t.outcome === 'negative' || t.outcome === 'inconclusive'
                                  ? 'lavender'
                                  : t.outcome === 'error'
                                    ? 'red'
                                    : 'mint'
                              }`}
                            >
                              {t.outcome === 'negative' ? '有效负结果' : t.outcome}
                            </span>
                          )}
                          <span
                            className={`chalk-chip ${
                              t.status === 'running' || t.status === 'watching_job'
                                ? 'mint'
                                : t.status === 'awaiting_review'
                                  ? 'yellow'
                                  : t.status === 'failed' || t.status === 'blocked'
                                    ? 'red'
                                    : ''
                            }`}
                          >
                            {humanStatusLabel(t.status)}
                          </span>
                        </div>
                      </div>

                      {t.summary && <div className="chalk-body">{t.summary}</div>}
                      {t.artifactPaths.length > 0 && (
                        <div className="row-actions">
                          {t.artifactPaths.map((p) => (
                            <button
                              key={p}
                              className="small artifact-pill"
                              onClick={() => {
                                void navigator.clipboard?.writeText(p);
                                setNotice(`已复制路径: ${p}`);
                              }}
                            >
                              📎 {p}
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="row-actions">
                        <button
                          className="small chalk-mint"
                          onClick={() => void runAction(() => api.wakeTask(t.id))}
                        >
                          唤醒执行
                        </button>
                        <button
                          className="small ghost"
                          style={{ marginLeft: 'auto' }}
                          onClick={() =>
                            eraseWithFade(t.id, () =>
                              api.updateTask(t.id, { status: 'done', summary: t.summary ?? '已完成并擦除' })
                            )
                          }
                        >
                          ✓ 完成并擦掉
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {activeJobs.map((j) => (
                <div className="chalk-card" key={j.id}>
                  <div className="card-top">
                    <span className="mono-muted">
                      确定性实验监工 · PID {j.pid ?? 'n/a'} · {j.logPath}
                    </span>
                    <span
                      className={`chalk-chip ${
                        j.status === 'running' ? 'mint' : j.status === 'failed' ? 'red' : 'yellow'
                      }`}
                    >
                      {j.status}
                    </span>
                  </div>
                  {j.matchedError && <span className="chalk-chip red">{j.matchedError}</span>}
                  {j.lastLogTail && <div className="log-tail">{j.lastLogTail.slice(-900)}</div>}
                </div>
              ))}
            </section>
          )}

          {/* ZONE 4: PINNED NOTES, FINDINGS & ERASABLE CHALK STICKIES */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="section-label">
              <span>板书便签与实验结论</span>
              <span>{activeNotes.length} 条未擦除</span>
            </div>

            {activeNotes.length === 0 ? (
              <div className="empty-board-hint">
                黑板这片很干净——在上方写下一个想法，或者直接让 Antigravity 里的 Gemini 把讨论方案写上来。
              </div>
            ) : (
              <div className="notes-grid">
                {activeNotes.map((m) => {
                  const isNeg = m.outcome === 'negative' || m.outcome === 'inconclusive';
                  const isErr = m.outcome === 'error';
                  return (
                    <div
                      key={m.id}
                      className={`chalk-card ${isNeg ? 'negative-note' : isErr ? 'error-note' : ''} ${
                        erasingIds[m.id] ? 'erasing' : ''
                      }`}
                    >
                      <div className="card-top">
                        <span className="mono-muted">
                          {m.fromAgentId}
                          {m.toAgentId ? ` → ${m.toAgentId}` : ''} · {shortTime(m.createdAt)}
                        </span>
                        <div className="row-actions">
                          {m.outcome && (
                            <span
                              className={`chalk-chip ${
                                isNeg ? 'lavender' : isErr ? 'red' : 'mint'
                              }`}
                            >
                              {m.outcome === 'negative' ? '有效负结果' : m.outcome}
                            </span>
                          )}
                          <button
                            className="small ghost"
                            title="擦掉这条便签"
                            onClick={() => eraseWithFade(m.id, () => api.resolveMessage(m.id, true))}
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                      <div style={{ fontWeight: 600 }}>{m.summary}</div>
                      {m.body && <div className="chalk-body">{m.body}</div>}
                      {m.artifactPaths.length > 0 && (
                        <div className="row-actions">
                          {m.artifactPaths.map((p) => (
                            <button
                              key={p}
                              className="small artifact-pill"
                              onClick={() => {
                                void navigator.clipboard?.writeText(p);
                                setNotice(`已复制路径: ${p}`);
                              }}
                            >
                              📎 {p}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="quick-note-bar">
              <input
                type="text"
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                placeholder="顺手写一句板书批注或给某位 Agent 留话…"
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
              <select value={noteToAgent} onChange={(e) => setNoteToAgent(e.target.value)}>
                <option value="">全体可见</option>
                {snapshot.agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    @{a.name}
                  </option>
                ))}
              </select>
              {noteToAgent && (
                <label className="row-actions" style={{ fontSize: 12, color: 'var(--chalk-muted)' }}>
                  <input
                    type="checkbox"
                    checked={noteWake}
                    onChange={(e) => setNoteWake(e.target.checked)}
                  />
                  <span>立即唤醒</span>
                </label>
              )}
              <button
                className="small chalk-primary"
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
          </section>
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
          <div className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="card-top">
              <h3 style={{ margin: 0 }}>
                {isCreatingAgent ? '新增协作 Agent' : drawerAgent?.name}
              </h3>
              <button
                className="small ghost"
                onClick={() => {
                  setDrawerAgent(null);
                  setIsCreatingAgent(false);
                }}
              >
                ✕
              </button>
            </div>

            {drawerAgent && (
              <>
                <div className="mono-muted">
                  状态: {drawerAgent.status} · 模型: {drawerAgent.model || 'CLI 默认'} · 思考: {drawerAgent.reasoningEffort || '默认'} · Session: {drawerAgent.nativeSessionId ?? '尚未建立'}
                </div>
                {drawerAgent.lastError && (
                  <div className="chalk-chip red">{drawerAgent.lastError}</div>
                )}

                <div className="chalk-card">
                  <strong>手动唤醒</strong>
                  <textarea
                    rows={3}
                    value={wakePrompt}
                    onChange={(e) => setWakePrompt(e.target.value)}
                  />
                  <div className="row-actions">
                    <button
                      className="small chalk-mint"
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
                        className="small chalk-danger"
                        onClick={() => void runAction(() => api.abortAgent(drawerAgent.id))}
                      >
                        中止当前运行
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}

            <div className="chalk-card">
              <strong>{isCreatingAgent ? '参数配置' : '修改配置'}</strong>
              <input
                placeholder="显示名称"
                value={agentForm.name}
                onChange={(e) => setAgentForm({ ...agentForm, name: e.target.value })}
              />
              <div className="row-actions">
                <select
                  value={agentForm.role}
                  onChange={(e) => setAgentForm({ ...agentForm, role: e.target.value })}
                >
                  <option value="reviewer">reviewer</option>
                  <option value="executor">executor</option>
                  <option value="supervisor">supervisor</option>
                </select>
                <select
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
                <input
                  style={{ flex: 1 }}
                  list={agentForm.harness === 'codex' ? 'codex-models' : 'droid-models'}
                  placeholder={agentForm.harness === 'codex' ? 'Model（留空走默认 gpt-6.2-sol）' : 'Model（留空走 CLI 默认）'}
                  value={agentForm.model}
                  onChange={(e) => setAgentForm({ ...agentForm, model: e.target.value })}
                />
                <select
                  aria-label="思考强度"
                  value={agentForm.reasoningEffort}
                  onChange={(e) => setAgentForm({ ...agentForm, reasoningEffort: e.target.value })}
                >
                  <option value="">思考：CLI 默认</option>
                  <option value="off">思考：off</option>
                  <option value="minimal">思考：minimal</option>
                  <option value="low">思考：low</option>
                  <option value="medium">思考：medium</option>
                  <option value="high">思考：high</option>
                  <option value="xhigh">思考：xhigh</option>
                  <option value="max">思考：max</option>
                </select>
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
              <input
                placeholder="权限策略（medium / approve-for-me）"
                value={agentForm.permissionMode}
                onChange={(e) => setAgentForm({ ...agentForm, permissionMode: e.target.value })}
              />
              <textarea
                rows={3}
                placeholder="System Prompt"
                value={agentForm.systemPrompt}
                onChange={(e) => setAgentForm({ ...agentForm, systemPrompt: e.target.value })}
              />
              <div className="row-actions">
                <button
                  className="small chalk-primary"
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
                    className="small chalk-danger"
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
              <div className="chalk-card">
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
          <div className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="card-top">
              <h3 style={{ margin: 0 }}>已擦除内容与审计历史</h3>
              <button className="small ghost" onClick={() => setShowHistoryDrawer(false)}>
                ✕
              </button>
            </div>

            <div className="section-label">
              <span>已归档 / 已取代 / 已拒绝方案</span>
            </div>
            {snapshot.proposals
              .filter((p) => ['completed', 'superseded', 'rejected'].includes(p.status))
              .map((p) => (
                <div className="chalk-card" key={p.id}>
                  <div className="card-top">
                    <strong>
                      {p.title} (v{p.version})
                    </strong>
                    <span className="chalk-chip">{p.status}</span>
                  </div>
                  <div className="chalk-body">{p.body}</div>
                </div>
              ))}

            <div className="section-label">
              <span>已完成任务</span>
            </div>
            {snapshot.tasks
              .filter((t) => t.status === 'done')
              .map((t) => (
                <div className="task-row" key={t.id}>
                  <div className="card-top">
                    <strong>{t.title}</strong>
                    {t.outcome && <span className="chalk-chip">{t.outcome}</span>}
                  </div>
                  {t.summary && <div className="chalk-body">{t.summary}</div>}
                </div>
              ))}

            <div className="section-label">
              <span>已擦除便签（可贴回黑板）</span>
            </div>
            {snapshot.messages
              .filter((m) => m.resolved)
              .map((m) => (
                <div className="chalk-card" key={m.id}>
                  <div className="card-top">
                    <span className="mono-muted">{m.fromAgentId}</span>
                    <button
                      className="small ghost"
                      onClick={() => void runAction(() => api.resolveMessage(m.id, false))}
                    >
                      贴回黑板
                    </button>
                  </div>
                  <div>{m.summary}</div>
                </div>
              ))}

            <div className="section-label">
              <span>事件审计轨迹 ({snapshot.events.length})</span>
            </div>
            {snapshot.events.slice(0, 30).map((ev) => (
              <div className="mono-muted" key={ev.id}>
                {shortTime(ev.createdAt)} · {ev.type} ({ev.actor})
              </div>
            ))}
          </div>
        </div>
      )}

      {/* NEW PROJECT MODAL */}
      {showNewProject && (
        <div className="modal-backdrop" onClick={() => setShowNewProject(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: 0 }}>新建科研黑板项目</h3>
            <input
              placeholder="项目名称（例如：SciEvoBench）"
              value={newProjName}
              onChange={(e) => setNewProjName(e.target.value)}
            />
            <input
              placeholder="科研目录绝对路径（例如：/Users/yui/Dev/vibecoding/SciEvoBench）"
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
                className="chalk-mint"
                onClick={() =>
                  void runAction(async () => {
                    const res = await api.createProject({
                      name: newProjName,
                      goal: newProjGoal,
                      workspaceDir: newProjDir,
                    });
                    setActiveProjectId(res.project.id);
                    setShowNewProject(false);
                    setNewProjName('');
                    setNewProjDir('');
                    setNewProjGoal('');
                  })
                }
              >
                创建
              </button>
              <button className="ghost" onClick={() => setShowNewProject(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
