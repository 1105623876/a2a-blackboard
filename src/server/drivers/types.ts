import type { AgentConfig, HarnessType } from '../../shared/types.js';

export interface DriverTurnRequest {
  runId: string;
  projectId: string;
  triggerEvent: string;
  agent: AgentConfig;
  workspaceDir: string;
  prompt: string;
  mcpHttpUrl: string;
  mcpStdioEntryPath: string;
  serverPort: number;
  logPath: string;
  onLogLine?: (line: string) => void;
}

export interface DriverTurnResult {
  success: boolean;
  nativeSessionId: string | null;
  outputSummary: string;
  error?: string;
  exitCode: number | null;
}

export interface HarnessDriver {
  readonly kind: HarnessType;
  runTurn(req: DriverTurnRequest): Promise<DriverTurnResult>;
  abort(runId: string): boolean;
}
