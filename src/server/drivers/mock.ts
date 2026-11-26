import fs from 'node:fs';
import type { DriverTurnRequest, DriverTurnResult, HarnessDriver } from './types.js';

export type MockTurnHandler = (req: DriverTurnRequest) => Promise<DriverTurnResult>;

export class MockDriver implements HarnessDriver {
  public readonly kind = 'mock' as const;
  private handler: MockTurnHandler;
  public calls: DriverTurnRequest[] = [];

  constructor(handler?: MockTurnHandler) {
    this.handler =
      handler ??
      (async (req) => ({
        success: true,
        nativeSessionId: req.agent.nativeSessionId ?? `mock_sess_${req.agent.id}`,
        outputSummary: `Mock completed turn for ${req.agent.id}`,
        exitCode: 0,
      }));
  }

  setHandler(handler: MockTurnHandler): void {
    this.handler = handler;
  }

  abort(_runId: string): boolean {
    return false;
  }

  async runTurn(req: DriverTurnRequest): Promise<DriverTurnResult> {
    this.calls.push(req);
    const result = await this.handler(req);
    fs.appendFileSync(
      req.logPath,
      JSON.stringify({
        ts: new Date().toISOString(),
        mock: true,
        agentId: req.agent.id,
        sessionId: result.nativeSessionId,
        outputSummary: result.outputSummary,
      }) + '\n',
      'utf8'
    );
    return result;
  }
}
