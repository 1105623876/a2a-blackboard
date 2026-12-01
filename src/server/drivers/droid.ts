import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import type { DriverTurnRequest, DriverTurnResult, HarnessDriver } from './types.js';

export function hasDroidMcpServer(
  serverName = 'blackboard',
  factoryDir = path.join(os.homedir(), '.factory')
): boolean {
  try {
    const raw = fs.readFileSync(path.join(factoryDir, 'mcp.json'), 'utf8');
    const parsed = JSON.parse(raw) as { mcpServers?: Record<string, { disabled?: boolean }> };
    const entry = parsed?.mcpServers?.[serverName];
    return Boolean(entry && typeof entry === 'object' && entry.disabled !== true);
  } catch {
    return false;
  }
}

export function buildDroidArgs(
  req: DriverTurnRequest,
  opts?: { addBlackboardMcp?: boolean }
): string[] {
  const { agent, workspaceDir } = req;
  const args: string[] = ['exec', '--cwd', workspaceDir, '-o', 'stream-json'];

  const perm = agent.permissionMode.trim() || 'medium';
  if (perm === 'skip-permissions-unsafe') {
    args.push('--skip-permissions-unsafe');
  } else if (perm === 'low' || perm === 'medium' || perm === 'high') {
    args.push('--auto', perm);
  } else if (perm !== 'read-only') {
    args.push('--auto', 'medium');
  }

  if (agent.model.trim()) {
    args.push('-m', agent.model.trim());
  }
  if (agent.reasoningEffort.trim()) {
    args.push('-r', agent.reasoningEffort.trim());
  }
  if (agent.nativeSessionId) {
    args.push('-s', agent.nativeSessionId);
  }
  if (agent.systemPrompt.trim() && !agent.nativeSessionId) {
    args.push('--append-system-prompt', agent.systemPrompt.trim());
  }
  const hasToolSelector = agent.extraArgs.some(
    (arg) =>
      arg === '--add-tools' ||
      arg === '--only-tools' ||
      arg.startsWith('--add-tools=') ||
      arg.startsWith('--only-tools=')
  );
  if (opts?.addBlackboardMcp && !hasToolSelector) {
    args.push('--add-tools', 'MCP:blackboard');
  }
  if (agent.extraArgs.length > 0) {
    args.push(...agent.extraArgs);
  }
  return args;
}

export class DroidDriver implements HarnessDriver {
  public readonly kind = 'droid' as const;
  private active = new Map<string, ChildProcess>();

  abort(runId: string): boolean {
    const child = this.active.get(runId);
    if (!child) return false;
    child.kill('SIGTERM');
    return true;
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    const { agent, workspaceDir } = req;
    const args = buildDroidArgs(req, { addBlackboardMcp: hasDroidMcpServer('blackboard') });

    const logStream = fs.createWriteStream(req.logPath, { flags: 'a' });
    logStream.write(
      JSON.stringify({
        ts: new Date().toISOString(),
        meta: 'spawn',
        command: 'droid',
        args,
        cwd: workspaceDir,
      }) + '\n'
    );

    return new Promise<DriverTurnResult>((resolve) => {
      const child = spawn('droid', args, {
        cwd: workspaceDir,
        env: {
          ...process.env,
          DROID_DISABLE_AUTO_UPDATE: 'true',
          FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false',
          BLACKBOARD_URL: `http://127.0.0.1:${req.serverPort}`,
          BLACKBOARD_AGENT_ID: agent.id,
          BLACKBOARD_PROJECT_ID: req.projectId,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.active.set(req.runId, child);

      let discoveredSessionId: string | null = agent.nativeSessionId;
      let finalResultText = '';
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
          if (typeof evt.session_id === 'string' && evt.session_id) {
            discoveredSessionId = evt.session_id;
          } else if (typeof evt.sessionId === 'string' && evt.sessionId) {
            discoveredSessionId = evt.sessionId;
          }
          if (evt.type === 'result' && typeof evt.result === 'string') {
            finalResultText = evt.result;
          } else if (evt.type === 'message' && evt.role === 'assistant' && typeof evt.text === 'string') {
            assistantTexts.push(evt.text);
          } else if (typeof evt.text === 'string') {
            assistantTexts.push(evt.text);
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
          error: `Failed to spawn droid: ${err.message}`,
          exitCode: null,
        });
      });

      child.on('close', (code) => {
        this.active.delete(req.runId);
        logStream.end();
        const summary = finalResultText || assistantTexts[assistantTexts.length - 1] || '';
        const ok = code === 0;
        resolve({
          success: ok,
          nativeSessionId: discoveredSessionId,
          outputSummary: summary,
          error: ok ? undefined : stderrLines.slice(-10).join('\n') || `droid exited with code ${code}`,
          exitCode: code,
        });
      });

      child.stdin.write(req.prompt);
      child.stdin.end();
    });
  }
}
