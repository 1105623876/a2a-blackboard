import fs from 'node:fs';
import path from 'node:path';
import type { BlackboardDB } from './db.js';

export function syncProjectMirror(db: BlackboardDB, projectId: string): void {
  const snap = db.getProjectSnapshot(projectId);
  if (!snap) return;

  const targets = [path.join(db.mirrorsDir, snap.project.slug)];
  if (snap.project.mirrorInWorkspace && fs.existsSync(snap.project.workspaceDir)) {
    targets.push(path.join(snap.project.workspaceDir, '.blackboard'));
  }

  const boardLines = [
    `# ${snap.project.name}`,
    '',
    `- **ID**: \`${snap.project.id}\``,
    `- **Stage**: \`${snap.project.stage}\``,
    `- **Workspace**: \`${snap.project.workspaceDir}\``,
    `- **Goal**: ${snap.project.goal || '(none)'}`,
    `- **Updated**: ${snap.project.updatedAt}`,
    '',
    '## Agents',
    ...snap.agents.map(
      (a) =>
        `- **${a.name}** (\`${a.id}\` | role=${a.role} | harness=${a.harness} | status=${a.status} | session=${a.nativeSessionId ?? 'none'})`
    ),
    '',
    '## Proposals',
    ...snap.proposals.map(
      (p) => `- [${p.status}] **${p.title}** (\`${p.id}\` v${p.version})`
    ),
    '',
    '## Tasks',
    ...snap.tasks.map(
      (t) =>
        `- [${t.status}${t.outcome ? `:${t.outcome}` : ''}] **${t.title}** (\`${t.id}\` -> ${t.assigneeAgentId ?? 'unassigned'})`
    ),
  ].join('\n');

  const tasksMd = [
    `# Tasks — ${snap.project.name}`,
    '',
    ...snap.tasks.flatMap((t) => [
      `## ${t.title} (\`${t.id}\`)`,
      `- Status: \`${t.status}\``,
      `- Outcome: \`${t.outcome ?? 'n/a'}\``,
      `- Assignee: \`${t.assigneeAgentId ?? 'unassigned'}\``,
      `- Depends On: ${t.dependsOn.length ? t.dependsOn.join(', ') : 'none'}`,
      `- Acceptance Criteria: ${t.acceptanceCriteria || 'none'}`,
      `- Summary: ${t.summary || 'none'}`,
      `- Artifacts: ${t.artifactPaths.length ? t.artifactPaths.map((p) => `\`${p}\``).join(', ') : 'none'}`,
      '',
    ]),
  ].join('\n');

  const findingsMd = [
    `# Findings & Messages — ${snap.project.name}`,
    '',
    ...snap.messages.flatMap((m) => [
      `## [${m.kind}${m.outcome ? `:${m.outcome}` : ''}] ${m.summary}`,
      `- From: \`${m.fromAgentId}\`${m.toAgentId ? ` -> \`${m.toAgentId}\`` : ''} at ${m.createdAt}`,
      m.body ? `\n${m.body}\n` : '',
      m.artifactPaths.length
        ? `- Artifacts: ${m.artifactPaths.map((p) => `\`${p}\``).join(', ')}\n`
        : '',
    ]),
  ].join('\n');

  for (const dir of targets) {
    const propDir = path.join(dir, 'proposals');
    fs.mkdirSync(propDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'BOARD.md'), boardLines, 'utf8');
    fs.writeFileSync(path.join(dir, 'tasks.md'), tasksMd, 'utf8');
    fs.writeFileSync(path.join(dir, 'findings.md'), findingsMd, 'utf8');

    for (const p of snap.proposals) {
      const propMd = [
        `# ${p.title} (v${p.version})`,
        '',
        `- ID: \`${p.id}\``,
        `- Status: \`${p.status}\``,
        `- Author: \`${p.authorAgentId}\``,
        `- Reviewer: \`${p.reviewerAgentId ?? 'none'}\``,
        `- Executor: \`${p.executorAgentId ?? 'none'}\``,
        p.frozenAt ? `- Frozen At: ${p.frozenAt} by ${p.frozenBy}` : '',
        '',
        '## Hypothesis',
        p.hypothesis || '(none)',
        '',
        '## Experimental Design / Body',
        p.body,
        '',
        '## Acceptance Criteria',
        p.acceptanceCriteria || '(none)',
        '',
        '## Scope Bounds',
        p.scopeBounds || '(none)',
        '',
        p.reviewSummary ? `## Review (${p.reviewVerdict})\n${p.reviewSummary}\n` : '',
        p.objections.length
          ? `## Objections\n${p.objections.map((o) => `- ${o}`).join('\n')}\n`
          : '',
        p.suggestions.length
          ? `## Suggestions\n${p.suggestions.map((s) => `- ${s}`).join('\n')}\n`
          : '',
      ]
        .filter((line) => line !== '')
        .join('\n');
      fs.writeFileSync(path.join(propDir, `${p.id}.md`), propMd, 'utf8');
    }
  }
}
