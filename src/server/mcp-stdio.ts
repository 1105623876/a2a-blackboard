import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const BASE_URL = (process.env.BLACKBOARD_URL || 'http://127.0.0.1:4310').replace(/\/+$/, '');
const AGENT_ID = process.env.BLACKBOARD_AGENT_ID || '';
const PROJECT_ID = process.env.BLACKBOARD_PROJECT_ID || '';

const server = new McpServer({
  name: 'a2a-blackboard-stdio',
  version: '0.1.0',
});

async function forwardTool(tool: string, args: Record<string, unknown>) {
  const res = await fetch(`${BASE_URL}/api/mcp-tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tool,
      args,
      context: {
        agentId: AGENT_ID || undefined,
        projectId: PROJECT_ID || undefined,
      },
    }),
  });
  const payload = (await res.json()) as { isError?: boolean; data?: unknown; error?: string };
  return {
    isError: !res.ok || Boolean(payload.isError),
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload.data ?? payload, null, 2),
      },
    ],
  };
}

const specs: Array<{
  name: string;
  description: string;
  schema: Record<string, z.ZodTypeAny>;
}> = [
  {
    name: 'bb_get_brief',
    description: 'Fetch concise project state, active frozen proposal, pending tasks, and recent handoffs.',
    schema: { project_id: z.string().optional() },
  },
  {
    name: 'bb_get_item',
    description: 'Fetch full details for one proposal, task, amendment, or job by ID.',
    schema: { kind: z.enum(['proposal', 'task', 'amendment', 'job']), id: z.string() },
  },
  {
    name: 'bb_propose',
    description: 'Create or update a draft proposal (rejected if frozen). Optionally request review.',
    schema: {
      project_id: z.string().optional(),
      proposal_id: z.string().optional(),
      title: z.string(),
      hypothesis: z.string().optional(),
      body: z.string(),
      acceptance_criteria: z.string().optional(),
      scope_bounds: z.string().optional(),
      request_review_from: z.string().optional(),
      agent_id: z.string().optional(),
    },
  },
  {
    name: 'bb_submit_review',
    description: 'Submit structured review verdict, objections, suggestions, and optional task breakdown.',
    schema: {
      proposal_id: z.string(),
      verdict: z.enum(['approve_with_notes', 'request_changes', 'object']),
      summary: z.string(),
      objections: z.array(z.string()).optional(),
      suggestions: z.array(z.string()).optional(),
      proposed_tasks: z
        .array(
          z.object({
            title: z.string(),
            description: z.string().optional(),
            acceptance_criteria: z.string().optional(),
            assignee_agent_id: z.string().optional(),
            depends_on: z.array(z.string()).optional(),
          })
        )
        .optional(),
      agent_id: z.string().optional(),
    },
  },
  {
    name: 'bb_post_message',
    description: 'Post a question, objection, finding, handoff, or review note with artifact paths.',
    schema: {
      project_id: z.string().optional(),
      kind: z.enum(['question', 'objection', 'finding', 'handoff', 'note', 'review']),
      summary: z.string(),
      body: z.string().optional(),
      outcome: z.enum(['positive', 'negative', 'inconclusive', 'error']).optional(),
      is_negative_result: z.boolean().optional(),
      proposal_id: z.string().optional(),
      task_id: z.string().optional(),
      to_agent_id: z.string().optional(),
      artifact_paths: z.array(z.string()).optional(),
      agent_id: z.string().optional(),
    },
  },
  {
    name: 'bb_update_task',
    description: 'Update task status, outcome classification, summary, and artifacts.',
    schema: {
      task_id: z.string(),
      status: z.enum(['running', 'watching_job', 'awaiting_review', 'done', 'blocked', 'failed']),
      outcome: z.enum(['positive', 'negative', 'inconclusive', 'error']).optional(),
      summary: z.string().optional(),
      artifact_paths: z.array(z.string()).optional(),
      agent_id: z.string().optional(),
    },
  },
  {
    name: 'bb_register_job',
    description: 'Hand off a long-running background experiment to deterministic watcher and sleep.',
    schema: {
      task_id: z.string(),
      pid: z.number().int().positive().optional(),
      command: z.string().optional(),
      log_path: z.string(),
      done_marker: z.string().optional(),
      error_patterns: z.array(z.string()).optional(),
      check_interval_sec: z.number().int().positive().optional(),
      report_interval_sec: z.number().int().positive().optional(),
      max_runtime_sec: z.number().int().positive().optional(),
      agent_id: z.string().optional(),
    },
  },
  {
    name: 'bb_request_amendment',
    description: 'Request human-approved amendment to a frozen proposal.',
    schema: {
      proposal_id: z.string(),
      reason: z.string(),
      proposed_diff: z.string(),
      agent_id: z.string().optional(),
    },
  },
  {
    name: 'bb_request_human',
    description: 'Escalate a decision or blocker to the human researcher.',
    schema: {
      project_id: z.string().optional(),
      topic: z.string(),
      details: z.string().optional(),
      options: z.array(z.string()).optional(),
      proposal_id: z.string().optional(),
      task_id: z.string().optional(),
      agent_id: z.string().optional(),
    },
  },
];

for (const spec of specs) {
  server.registerTool(
    spec.name,
    { description: spec.description, inputSchema: spec.schema },
    async (args: Record<string, unknown>) => forwardTool(spec.name, args)
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
