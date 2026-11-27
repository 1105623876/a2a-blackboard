import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import type { DriverTurnRequest, DriverTurnResult, HarnessDriver } from './types.js';

export function buildCodexArgs(req: DriverTurnRequest): string[] {
  const { agent, workspaceDir } = req;
  const isResume = Boolean(agent.nativeSessionId);

  const globalFlags: string[] = [];
  if (agent.permissionMode === 'danger-full-access') {
    globalFlags.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (agent.permissionMode === 'read-only') {
    globalFlags.push('-s', 'read-only', '-a', 'never');
  } else {
    globalFlags.push('--approve-for-me');
  }

  if (agent.model.trim()) {
    globalFlags.push('-m', agent.model.trim());
  }

  // Inject local Blackboard MCP and optional effort/instructions at process scope without mutating ~/.codex/config.toml.
  const stdioArgsToml = JSON.stringify([req.mcpStdioEntryPath]);
  const mcpEnvToml = `{ BLACKBOARD_URL = ${JSON.stringify(`http://127.0.0.1:${req.serverPort}`)}, BLACKBOARD_AGENT_ID = ${JSON.stringify(agent.id)}, BLACKBOARD_PROJECT_ID = ${JSON.stringify(req.projectId)} }`;

  const configArgs = [
    '-c',
    `mcp_servers.blackboard.command=${JSON.stringify(process.execPath)}`,
    '-c',
    `mcp_servers.blackboard.args=${stdioArgsToml}`,
    '-c',
    `mcp_servers.blackboard.env=${mcpEnvToml}`,
    '-c',
    'mcp_servers.blackboard.required=false',
  ];

  if (agent.reasoningEffort.trim()) {
    configArgs.push('-c', `model_reasoning_effort=${JSON.stringify(agent.reasoningEffort.trim())}`);
  }
  if (agent.systemPrompt.trim()) {
    configArgs.push('-c', `developer_instructions=${JSON.stringify(agent.systemPrompt.trim())}`);
  }

  const args: string[] = [
    ...globalFlags,
    '-C',
    workspaceDir,
    ...configArgs,
    'exec',
  ];

  if (isResume && agent.nativeSessionId) {
    args.push('resume', agent.nativeSessionId, '--json', '--skip-git-repo-check', ...agent.extraArgs, '-');
  } else {
    args.push('--json', '--skip-git-repo-check', ...agent.extraArgs, '-');
  }
  return args;
}

export class CodexDriver implements HarnessDriver {
  public readonly kind = 'codex' as const;
  private active = new Map<string, ChildProcess>();

  abort(runId: string): boolean {
    const child = this.active.get(runId);
    if (!child) return false;
    child.kill('SIGTERM');
    return true;
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const { agent, workspaceDir } = req;
    const args = buildCodexArgs(req);

    const logStream = fs.createWriteStream(req.logPath, { flags: 'a' });
    logStream.write(
      JSON.stringify({
        ts: new Date().toISOString(),
        meta: 'spawn',
        command: 'codex',
        args,
        cwd: workspaceDir,
      }) + '\n'
    );

    return new Promise<DriverTurnResult>((resolve) => {
      const child = spawn('codex', args, {
        cwd: workspaceDir,
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.active.set(req.runId, child);

      let discoveredSessionId: string | null = agent.nativeSessionId;
      const assistantTexts: string[] = [];
      const stderrLines: string[] = [];

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        logStream.write(line + '\n');
        req.onLogLine?.(line);
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const evt = JSON.parse(trimmed) as Record<string, unknown>;
          const tid =
            (typeof evt.thread_id === 'string' && evt.thread_id) ||
            (typeof evt.session_id === 'string' && evt.session_id) ||
            (evt.thread &&
            typeof evt.thread === 'object' &&
            typeof (evt.thread as Record<string, unknown>).id === 'string'
              ? ((evt.thread as Record<string, unknown>).id as string)
              : null);
          if (tid) discoveredSessionId = tid;

          if (evt.type === 'item.completed' && evt.item && typeof evt.item === 'object') {
            const item = evt.item as Record<string, unknown>;
            if (item.type === 'agent_message' && typeof item.text === 'string') {
              assistantTexts.push(item.text);
            }
          } else if (typeof evt.message === 'string') {
            assistantTexts.push(evt.message);
          }
        } catch {
          // Non-JSON diagnostic line; already persisted to raw log.
        }
      });

      const errRl = readline.createInterface({ input: child.stderr });
      errRl.on('line', (line) => {
        stderrLines.push(line);
        logStream.write(JSON.stringify({ ts: new Date().toISOString(), stderr: line }) + '\n');
      });

      child.on('error', (err) => {
        this.active.delete(req.runId);
        logStream.end();
        resolve({
          success: false,
          nativeSessionId: discoveredSessionId,
          outputSummary: '',
          error: `Failed to spawn codex: ${err.message}`,
          exitCode: null,
        });
      });

      child.on('close', (code) => {
        this.active.delete(req.runId);
        logStream.end();
        const summary = assistantTexts[assistantTexts.length - 1] ?? '';
        const ok = code === 0;
        resolve({
          success: ok,
          nativeSessionId: discoveredSessionId,
          outputSummary: summary,
          error: ok ? undefined : stderrLines.slice(-10).join('\n') || `codex exited with code ${code}`,
          exitCode: code,
        });
      });

      child.stdin.write(req.prompt);
      child.stdin.end();
    });
  }
}
