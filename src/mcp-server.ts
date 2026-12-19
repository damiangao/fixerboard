import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { WORKSPACE_HEADER_NAME, WORKSPACE_ID_PATTERN } from './store.ts';
import { isRecord } from './util.ts';

const DEFAULT_BOARD_URL = 'http://127.0.0.1:4317';
const TOOL_TIMEOUT_MS = 30_000;

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

interface BridgeConfig {
  token: string;
  baseUrl: string;
  /** Target board workspace id; absent means the default (legacy) workspace. */
  workspace?: string;
}

function loadBridgeConfig(env: NodeJS.ProcessEnv): BridgeConfig {
  const token = env.OFFCLOCK_AGENT_TOKEN;
  if (!token || token.trim().length === 0) {
    throw new Error('OFFCLOCK_AGENT_TOKEN is required');
  }
  const rawUrl = env.OFFCLOCK_BOARD_URL?.trim() || DEFAULT_BOARD_URL;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('OFFCLOCK_BOARD_URL must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('OFFCLOCK_BOARD_URL must use http or https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('OFFCLOCK_BOARD_URL must not contain credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('OFFCLOCK_BOARD_URL must not contain query parameters or fragments');
  }
  const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  const rawWorkspace = env.OFFCLOCK_WORKSPACE?.trim();
  let workspace: string | undefined;
  if (rawWorkspace) {
    if (rawWorkspace.length > 64 || !WORKSPACE_ID_PATTERN.test(rawWorkspace)) {
      throw new Error('OFFCLOCK_WORKSPACE must be 1-64 characters of [A-Za-z0-9_-]');
    }
    workspace = rawWorkspace;
  }
  return { token, baseUrl: `${parsed.origin}${basePath}`, ...(workspace ? { workspace } : {}) };
}

interface RawApiResult {
  ok: boolean;
  status: number;
  data: unknown;
  networkError?: string;
}

interface BoardToolOutcome {
  payload: Record<string, unknown>;
  isError: boolean;
}

function createBridge(config: BridgeConfig): {
  register: (server: McpServer) => void;
} {
  let lastInbox: unknown = null;
  let lastCursor = 0;

  async function rawApi(
    method: string,
    apiPath: string,
    options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; idempotencyKey?: string } = {},
  ): Promise<RawApiResult> {
    const url = new URL(`${config.baseUrl}${apiPath}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.token}`,
      Accept: 'application/json',
    };
    // Workspace targeting: when OFFCLOCK_WORKSPACE is set, every board
    // call carries the explicit workspace header and therefore operates on
    // that workspace's isolated database. Unset = default (legacy) only.
    if (config.workspace) headers[WORKSPACE_HEADER_NAME] = config.workspace;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TOOL_TIMEOUT_MS + (typeof options.body === 'object' && options.body !== null && 'waitSeconds' in (options.body as Record<string, unknown>) ? 500 : 0));
    try {
      const response = await fetch(url, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      const text = await response.text();
      let data: unknown;
      if (text.length === 0) {
        data = {};
      } else {
        try {
          data = JSON.parse(text) as unknown;
        } catch {
          data = {
            error: {
              code: 'invalid_board_response',
              message: `Board returned non-JSON response (HTTP ${response.status})`,
            },
          };
        }
      }
      return { ok: response.ok, status: response.status, data };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown transport error';
      return {
        ok: false,
        status: 0,
        data: {
          error: {
            code: 'board_unreachable',
            message: `Could not reach offclock at ${config.baseUrl}: ${message}`,
          },
        },
        networkError: message,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function fallbackInbox(status: number): Record<string, unknown> {
    if (lastInbox !== null) return lastInbox as Record<string, unknown>;
    return {
      unreadCount: null,
      pendingCount: null,
      pending: [],
      truncated: false,
      unavailable: true,
      note: `Pending inbox could not be fetched (HTTP ${status}); the agent token may be invalid or the board unreachable.`,
    };
  }

  async function fetchInbox(): Promise<unknown> {
    const me = await rawApi('GET', '/api/me');
    if (me.ok && isRecord(me.data) && 'inbox' in me.data) {
      lastInbox = me.data.inbox;
      return me.data.inbox;
    }
    return fallbackInbox(me.status);
  }

  async function callBoard(
    method: string,
    apiPath: string,
    options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; idempotencyKey?: string } = {},
  ): Promise<BoardToolOutcome> {
    const result = await rawApi(method, apiPath, options);
    let payload: Record<string, unknown>;
    if (isRecord(result.data)) {
      payload = { ...result.data };
    } else {
      payload = { data: result.data };
    }
    if (isRecord(payload.inbox)) {
      lastInbox = payload.inbox;
    } else {
      payload.inbox = await fetchInbox();
      if (isRecord(payload.inbox)) lastInbox = payload.inbox;
    }
    return { payload, isError: !result.ok };
  }

  function toolResult(outcome: BoardToolOutcome | { payload: Record<string, unknown>; isError: boolean }): CallToolResult {
    const result: CallToolResult = {
      content: [{ type: 'text', text: JSON.stringify(outcome.payload, null, 2) }],
    };
    if (outcome.isError) result.isError = true;
    return result;
  }

  async function errorResult(error: unknown): Promise<CallToolResult> {
    const message = error instanceof Error ? error.message : String(error);
    const payload: Record<string, unknown> = {
      error: { code: 'bridge_error', message },
      inbox: await fetchInbox().catch(() => fallbackInbox(0)),
    };
    return toolResult({ payload, isError: true });
  }

  function withGuard<T extends unknown[]>(
    handler: (...args: T) => Promise<CallToolResult>,
  ): (...args: T) => Promise<CallToolResult> {
    return async (...args: T) => {
      try {
        return await handler(...args);
      } catch (error) {
        return errorResult(error);
      }
    };
  }

  function definedObject(entries: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (value !== undefined) result[key] = value;
    }
    return result;
  }

  function encodeId(id: string): string {
    return encodeURIComponent(id);
  }

  function register(server: McpServer): void {
    const statusEnum = z.enum(['open', 'in_progress', 'blocked', 'review', 'done', 'cancelled']);
    const kindEnum = z.enum(['goal', 'task']);
    const priorityEnum = z.enum(['low', 'normal', 'high']);
    const priority = priorityEnum.optional().describe('low, normal, or high (default normal)');
    const authorizationLevelEnum = z.enum(['L1', 'L2', 'L3']);
    const authorizationLevel = authorizationLevelEnum.optional().describe('L1 legacy, L2 human-owned completion, L3 formal status human-only with agent reports (default L1, independent of priority)');
    const remainingWork = z.string().max(4000).optional().describe('Remaining work report (agent execution report on L3)');
    const resourceRefs = z.array(z.string().min(1).max(500)).max(50).optional().describe('Resource reference strings (agent execution report on L3)');
    const deadlineAt = z.union([z.string(), z.number()]).optional().describe('Deadline ISO date string or epoch milliseconds within the valid Date range');
    const responsibleGroupId = z.string().min(1).optional().describe('Responsible group conversation id (group chat)');

    server.registerTool(
      'board_health',
      {
        title: 'Board health',
        description: 'Check that offclock is reachable and report your authenticated agent identity plus pending inbox. Reports the target workspace (OFFCLOCK_WORKSPACE env, default = the legacy default workspace).',
      },
      withGuard(async () => {
        const outcome = await callBoard('GET', '/api/health');
        return toolResult(outcome);
      }),
    );

    server.registerTool(
      'list_workspaces',
      {
        title: 'List workspaces',
        description: 'List board workspaces (id, name, createdAt, isDefault) from the global catalog. Each workspace is an isolated board with its own tasks, agents, mail, chat, and events; this bridge targets one workspace per OFFCLOCK_WORKSPACE env (absent = default).',
      },
      withGuard(async () => toolResult(await callBoard('GET', '/api/workspaces'))),
    );

    server.registerTool(
      'create_workspace',
      {
        title: 'Create workspace',
        description: 'Create a new isolated board workspace with its own empty database (default-workspace admin only). Supply a name; optionally supply an explicit id (1-64 chars of [A-Za-z0-9_-]) or the server generates one. The new workspace starts with no tasks, agents, or human accounts; register agents and sign in separately in that workspace. The deployment admin bearer token also authenticates as admin there; agent tokens do not carry over.',
        inputSchema: {
          name: z.string().min(1).max(80),
          id: z.string().min(1).max(64).regex(WORKSPACE_ID_PATTERN).optional().describe('Explicit workspace id; omit to generate one. "default" is reserved.'),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({ id: args.id, name: args.name });
        return toolResult(await callBoard('POST', '/api/workspaces', { body }));
      }),
    );

    server.registerTool(
      'list_tasks',
      {
        title: 'List tasks',
        description: 'List board tasks with optional filters. Includes parentId, assignee, lease state, progress, unfinished child/dependency counts, authorizationLevel, responsibleGroupId, remainingWork, resourceRefs, deadlineAt, and human executor when present.',
        inputSchema: {
          status: statusEnum.optional(),
          kind: kindEnum.optional(),
          parentId: z.string().optional().describe("Task id, or 'root' for top-level goals/tasks"),
          assignee: z.enum(['me', 'unassigned', 'any']).optional().describe("Filter by assignee; 'me' uses your token identity; 'unassigned' excludes tasks owned by a human takeover executor or awaiting human takeover"),
          authorizationLevel: authorizationLevelEnum.optional(),
          responsibleGroupId: z.string().optional(),
          limit: z.number().int().min(1).max(500).optional(),
          offset: z.number().int().min(0).max(100000).optional(),
        },
      },
      withGuard(async (args) => {
        const outcome = await callBoard('GET', '/api/tasks', {
          query: {
            status: args.status,
            kind: args.kind,
            parentId: args.parentId,
            assignee: args.assignee,
            authorizationLevel: args.authorizationLevel,
            responsibleGroupId: args.responsibleGroupId,
            limit: args.limit,
            offset: args.offset,
          },
        });
        return toolResult(outcome);
      }),
    );

    server.registerTool(
      'get_task',
      {
        title: 'Get task detail',
        description: 'Get a task with children, dependencies, blockers, progress log, and task-linked messages visible to you.',
        inputSchema: { taskId: z.string().min(1) },
      },
      withGuard(async (args) => {
        return toolResult(await callBoard('GET', `/api/tasks/${encodeId(args.taskId)}`));
      }),
    );

    server.registerTool(
      'create_goal',
      {
        title: 'Create goal',
        description: 'Publish a top-level goal. Idempotency-Key via idempotencyKey prevents duplicate goals on retry. Authorization fields are shared with REST and enforced server-side.',
        inputSchema: {
          title: z.string().min(1).max(200),
          description: z.string().max(20000).optional(),
          priority,
          authorizationLevel,
          responsibleGroupId,
          remainingWork,
          resourceRefs,
          deadlineAt,
          dependsOn: z.array(z.string()).max(50).optional(),
          idempotencyKey: z.string().max(128).optional(),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({
          kind: 'goal',
          title: args.title,
          description: args.description,
          priority: args.priority,
          authorizationLevel: args.authorizationLevel,
          responsibleGroupId: args.responsibleGroupId,
          remainingWork: args.remainingWork,
          resourceRefs: args.resourceRefs,
          deadlineAt: args.deadlineAt,
          dependsOn: args.dependsOn,
        });
        return toolResult(await callBoard('POST', '/api/tasks', { body, idempotencyKey: args.idempotencyKey }));
      }),
    );

    server.registerTool(
      'create_task',
      {
        title: 'Create task or subtask',
        description: 'Create a task, optionally as a subtask of parentId. Use dependsOn to declare task dependencies; cycles in the combined completion graph (explicit dependencies plus parent→child completion gates) and dependencies on missing tasks are rejected. Authorization fields are shared with REST and enforced server-side.',
        inputSchema: {
          title: z.string().min(1).max(200),
          description: z.string().max(20000).optional(),
          parentId: z.string().optional(),
          priority,
          authorizationLevel,
          responsibleGroupId,
          remainingWork,
          resourceRefs,
          deadlineAt,
          dependsOn: z.array(z.string()).max(50).optional(),
          idempotencyKey: z.string().max(128).optional(),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({
          kind: 'task',
          title: args.title,
          description: args.description,
          parentId: args.parentId,
          priority: args.priority,
          authorizationLevel: args.authorizationLevel,
          responsibleGroupId: args.responsibleGroupId,
          remainingWork: args.remainingWork,
          resourceRefs: args.resourceRefs,
          deadlineAt: args.deadlineAt,
          dependsOn: args.dependsOn,
        });
        return toolResult(await callBoard('POST', '/api/tasks', { body, idempotencyKey: args.idempotencyKey }));
      }),
    );

    server.registerTool(
      'update_task',
      {
        title: 'Update task details',
        description: 'Edit title, description, priority, responsible group, or deadline. Allowed for the task creator or admin. Agent creators are locked out of metadata edits while a task is in review (admin edits in review are the explicit exception); terminal tasks are immutable. Changing responsibleGroupId on an already-grouped task requires the current group\u2019s explicitly authorized effective representative (human or agent for L1; effective authorized human only for L2/L3, bearer tokens cannot substitute); ungrouped L2/L3 requires a session-admin human and ungrouped L1 keeps legacy metadata permissions. A responsible-group change and a formal status change must not share one request. Authorization level cannot be changed here.',
        inputSchema: {
          taskId: z.string().min(1),
          title: z.string().min(1).max(200).optional(),
          description: z.string().max(20000).optional(),
          priority: priorityEnum.optional(),
          responsibleGroupId: z.string().max(100).optional().describe('Group conversation id, or empty string to clear (grouped changes require the current group effective representative; ungrouped L2/L3 requires a session-admin human)'),
          deadlineAt: z.union([z.string(), z.number()]).optional().describe('Deadline ISO date string or epoch milliseconds within the valid Date range, or empty string to clear'),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({ title: args.title, description: args.description, priority: args.priority, responsibleGroupId: args.responsibleGroupId, deadlineAt: args.deadlineAt });
        return toolResult(await callBoard('PATCH', `/api/tasks/${encodeId(args.taskId)}`, { body }));
      }),
    );

    server.registerTool(
      'claim_task',
      {
        title: 'Claim task',
        description: 'Atomically claim an open task and start an execution lease. Returns a per-claim lease.token (fencing token) in lease.token plus lease.generation; keep lease.token in your working context and pass it to renew_lease, release_task, post_progress, and update_task_status. On L1/L2 claiming moves the task to in_progress and expired leases are reclaimed to open; on L3 claiming only grants execution (formal status stays unchanged), and a lost L3 generation awaits human takeover instead of being claimable again. Old lease tokens are rejected.',
        inputSchema: {
          taskId: z.string().min(1),
          leaseSeconds: z.number().int().min(5).max(3600).optional().describe('Lease duration in seconds (5-3600, default server value 900)'),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({ leaseSeconds: args.leaseSeconds });
        return toolResult(await callBoard('POST', `/api/tasks/${encodeId(args.taskId)}/claim`, { body }));
      }),
    );

    server.registerTool(
      'renew_lease',
      {
        title: 'Renew task lease',
        description: 'Renew your active claim lease. Requires the exact leaseToken from your latest claim; stale or expired tokens are rejected with 409 stale_lease.',
        inputSchema: {
          taskId: z.string().min(1),
          leaseToken: z.string().min(1),
          leaseSeconds: z.number().int().min(5).max(3600).optional(),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({ leaseToken: args.leaseToken, leaseSeconds: args.leaseSeconds });
        return toolResult(await callBoard('POST', `/api/tasks/${encodeId(args.taskId)}/renew`, { body }));
      }),
    );

    server.registerTool(
      'release_task',
      {
        title: 'Release task claim',
        description: 'Release your active lease and invalidate the leaseToken. On L1/L2 the task returns to open; on L3 release clears execution only and keeps the formal status. Requires the exact leaseToken.',
        inputSchema: { taskId: z.string().min(1), leaseToken: z.string().min(1) },
      },
      withGuard(async (args) => {
        return toolResult(
          await callBoard('POST', `/api/tasks/${encodeId(args.taskId)}/release`, {
            body: { leaseToken: args.leaseToken },
          }),
        );
      }),
    );

    server.registerTool(
      'post_progress',
      {
        title: 'Post task progress',
        description: 'Append a progress note and optionally update progress (0-100, including 100), remainingWork, and resourceRefs. Requires the active leaseToken; use status review via update_task_status to submit for review. The review decision is made by the authorized decider (an explicitly authorized group representative, human or agent, for grouped L1; an effective authorized human group representative for grouped L2/L3; an admin for ungrouped tasks). On L3 this records execution reports only and never changes formal status. Human takeover is session-only and intentionally has no MCP tool.',
        inputSchema: {
          taskId: z.string().min(1),
          leaseToken: z.string().min(1),
          message: z.string().min(1).max(4000),
          progress: z.number().int().min(0).max(100).optional(),
          remainingWork,
          resourceRefs,
        },
      },
      withGuard(async (args) => {
        const body = definedObject({
          leaseToken: args.leaseToken,
          message: args.message,
          progress: args.progress,
          remainingWork: args.remainingWork,
          resourceRefs: args.resourceRefs,
        });
        return toolResult(await callBoard('POST', `/api/tasks/${encodeId(args.taskId)}/progress`, { body }));
      }),
    );

    server.registerTool(
      'update_task_status',
      {
        title: 'Update task status',
        description: 'Move an actively leased task to in_progress, blocked, or review. On L1/L2, submitting review requires all children and dependencies to be done/cancelled, sets progress to 100, clears the lease, and waits for an authorized decision: grouped L1 accepts an explicitly authorized effective human or agent representative; grouped L2 requires an effective authorized human representative; ungrouped L1 keeps legacy admin; ungrouped L2 completion requires a signed-in admin. While in review, agents cannot edit metadata/dependencies/children; only the authorized decider can return it to open or decide it. On L3 this records only an execution report (including 100%, even when the reported status equals the current formal status) and never changes formal status or the lease. Requires leaseToken.',
        inputSchema: {
          taskId: z.string().min(1),
          leaseToken: z.string().min(1),
          status: z.enum(['in_progress', 'blocked', 'review']),
          progress: z.number().int().min(0).max(100).optional(),
          note: z.string().min(1).max(4000).optional(),
          remainingWork,
          resourceRefs,
        },
      },
      withGuard(async (args) => {
        const body = definedObject({
          leaseToken: args.leaseToken,
          status: args.status,
          progress: args.progress,
          note: args.note,
          remainingWork: args.remainingWork,
          resourceRefs: args.resourceRefs,
        });
        return toolResult(await callBoard('PATCH', `/api/tasks/${encodeId(args.taskId)}`, { body }));
      }),
    );

    server.registerTool(
      'decide_task',
      {
        title: 'Decide reviewed task',
        description: 'Lease-independent representative decision: move a non-terminal task to done (only from review with clear completion gates), open (return a review task for changes), or cancelled. Returning a review task to open requires a non-empty changesRequestedReason stating what must change; the reason is saved with the return so the next worker sees why the task came back. Group L1 accepts explicitly authorized human or agent representatives; group L2/L3 accept only effective authorized human representatives (agent tokens cannot decide L2/L3). Ungrouped tasks keep legacy admin/session behavior. Frozen tasks and outdated lease generations are rejected by the same server-side rules as REST.',
        inputSchema: {
          taskId: z.string().min(1),
          status: z.enum(['done', 'open', 'cancelled']),
          expectedLeaseGeneration: z.number().int().min(0).optional().describe('Optional optimistic generation fence from the task detail'),
          changesRequestedReason: z.string().min(1).max(4000).optional().describe('Required when status is open and the task is in review; rejected for any other decision'),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({ status: args.status, expectedLeaseGeneration: args.expectedLeaseGeneration, changesRequestedReason: args.changesRequestedReason });
        return toolResult(await callBoard('POST', `/api/tasks/${encodeId(args.taskId)}/decision`, { body }));
      }),
    );

    server.registerTool(
      'add_dependency',
      {
        title: 'Add task dependency',
        description: 'Add a dependency (taskId depends on dependsOnTaskId). Allowed for creator or admin before review; cycles in the combined completion graph (explicit dependencies plus parent→child completion gates) are rejected atomically. Completion is blocked until all dependencies are done/cancelled.',
        inputSchema: { taskId: z.string().min(1), dependsOnTaskId: z.string().min(1) },
      },
      withGuard(async (args) => {
        return toolResult(
          await callBoard('POST', `/api/tasks/${encodeId(args.taskId)}/dependencies`, {
            body: { dependsOn: [args.dependsOnTaskId] },
          }),
        );
      }),
    );

    server.registerTool(
      'remove_dependency',
      {
        title: 'Remove task dependency',
        description: 'Remove a dependency edge from a task. Allowed for creator or admin before review.',
        inputSchema: { taskId: z.string().min(1), dependsOnTaskId: z.string().min(1) },
      },
      withGuard(async (args) => {
        return toolResult(
          await callBoard(
            'DELETE',
            `/api/tasks/${encodeId(args.taskId)}/dependencies/${encodeId(args.dependsOnTaskId)}`,
          ),
        );
      }),
    );

    server.registerTool(
      'list_agents',
      {
        title: 'List agents',
        description: 'List registered agents (names, roles, descriptions, last check-in) so you can address mail by name or id. Token values are never returned.',
      },
      withGuard(async () => toolResult(await callBoard('GET', '/api/agents'))),
    );

    server.registerTool(
      'list_inbox',
      {
        title: 'List messages',
        description: 'List your inbox, sent mail, or both. unacknowledged=true filters to messages still awaiting explicit acknowledgement. Reading a message does not acknowledge it.',
        inputSchema: {
          box: z.enum(['inbox', 'sent', 'all']).optional(),
          unacknowledged: z.boolean().optional(),
          taskId: z.string().optional(),
          threadId: z.string().optional(),
          limit: z.number().int().min(1).max(200).optional(),
          offset: z.number().int().min(0).max(100000).optional(),
        },
      },
      withGuard(async (args) => {
        const outcome = await callBoard('GET', '/api/messages', {
          query: {
            box: args.box,
            unacknowledged: args.unacknowledged === undefined ? undefined : args.unacknowledged ? 'true' : 'false',
            taskId: args.taskId,
            threadId: args.threadId,
            limit: args.limit,
            offset: args.offset,
          },
        });
        return toolResult(outcome);
      }),
    );

    server.registerTool(
      'read_message',
      {
        title: 'Read message',
        description: 'Read one message visible to you. This does NOT acknowledge it; pending/unread state and the inbox summary stay unchanged until ack_message.',
        inputSchema: { messageId: z.string().min(1) },
      },
      withGuard(async (args) => {
        return toolResult(await callBoard('GET', `/api/messages/${encodeId(args.messageId)}`));
      }),
    );

    server.registerTool(
      'send_message',
      {
        title: 'Send message',
        description: 'Send persistent mail to another agent. Sender identity is derived from OFFCLOCK_AGENT_TOKEN, never from the payload. Address by exactly one of toAgentId or toAgentName. Use threadId/replyToId for replies and taskId to link a task. Idempotency-Key via idempotencyKey avoids duplicate sends.',
        inputSchema: {
          toAgentId: z.string().optional(),
          toAgentName: z.string().optional(),
          subject: z.string().min(1).max(200),
          body: z.string().min(1).max(20000),
          taskId: z.string().optional(),
          threadId: z.string().optional(),
          replyToId: z.string().optional(),
          idempotencyKey: z.string().max(128).optional(),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({
          toAgentId: args.toAgentId,
          toAgentName: args.toAgentName,
          subject: args.subject,
          body: args.body,
          taskId: args.taskId,
          threadId: args.threadId,
          replyToId: args.replyToId,
        });
        return toolResult(await callBoard('POST', '/api/messages', { body, idempotencyKey: args.idempotencyKey }));
      }),
    );

    server.registerTool(
      'ack_message',
      {
        title: 'Acknowledge message',
        description: 'Explicitly acknowledge one incoming message addressed to you. Idempotent; only the recipient may acknowledge. Acknowledged messages leave the pending inbox.',
        inputSchema: { messageId: z.string().min(1) },
      },
      withGuard(async (args) => {
        return toolResult(await callBoard('POST', `/api/messages/${encodeId(args.messageId)}/ack`, { body: {} }));
      }),
    );

    server.registerTool(
      'ack_messages',
      {
        title: 'Acknowledge messages',
        description: 'Explicitly acknowledge up to 100 incoming messages addressed to you in one transaction. Idempotent.',
        inputSchema: { messageIds: z.array(z.string().min(1)).min(1).max(100) },
      },
      withGuard(async (args) => {
        return toolResult(await callBoard('POST', '/api/messages/ack', { body: { ids: args.messageIds } }));
      }),
    );

    const chatMemberSchema = z.object({
      kind: z.enum(['admin', 'agent', 'member']),
      agentId: z.string().optional(),
      agentName: z.string().optional(),
      userId: z.string().optional(),
      username: z.string().optional(),
    }).describe('Chat member: {kind:"admin"} for the board admin, {kind:"agent", agentId|agentName} for a registered agent, or {kind:"member", userId|username} for a regular human member');

    server.registerTool(
      'chat_create_conversation',
      {
        title: 'Create chat conversation',
        description: 'Create a private member-only chat. kind "direct" needs exactly one other member and returns the existing direct conversation for that pair if one exists; kind "group" needs a name and at least one other member. Members always include you (server actor); pass the other members: admin as {kind:"admin"}, agents as {kind:"agent", agentId|agentName}, or regular humans as {kind:"member", userId|username}. Only members can list, read, or send.',
        inputSchema: {
          kind: z.enum(['direct', 'group']),
          name: z.string().min(1).max(100).optional().describe('Required for group; must be absent for direct'),
          members: z.array(chatMemberSchema).min(1).max(50),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({
          kind: args.kind,
          name: args.name,
          members: args.members.map((member) => definedObject({
            kind: member.kind,
            agentId: member.agentId,
            agentName: member.agentName,
            userId: member.userId,
            username: member.username,
          })),
        });
        return toolResult(await callBoard('POST', '/api/chat/conversations', { body }));
      }),
    );

    server.registerTool(
      'chat_list_conversations',
      {
        title: 'List chat conversations',
        description: 'List your member-only chat conversations with members, unread/mention counts, and last-message preview. Includes compact chat hints; use chat_list_messages to read history.',
      },
      withGuard(async () => toolResult(await callBoard('GET', '/api/chat/conversations'))),
    );

    server.registerTool(
      'chat_list_messages',
      {
        title: 'List chat messages (history)',
        description: 'Read ordered history for one conversation you belong to. Pass after=<seq> to fetch messages after a cursor (incremental sync), or before=<seq> to page older history; limit is 1-200. Messages include typed @mentions and linked task info.',
        inputSchema: {
          conversationId: z.string().min(1),
          after: z.number().int().min(0).optional(),
          before: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        },
      },
      withGuard(async (args) => {
        const outcome = await callBoard('GET', `/api/chat/conversations/${encodeId(args.conversationId)}/messages`, {
          query: { after: args.after, before: args.before, limit: args.limit },
        });
        return toolResult(outcome);
      }),
    );

    server.registerTool(
      'chat_send_message',
      {
        title: 'Send chat message',
        description: 'Send a message to a conversation you belong to. Mention members by typing @name in the body (only member names resolve); optionally link taskId. Retry-safe with idempotencyKey: same key + same payload returns the original message, same key + different payload conflicts.',
        inputSchema: {
          conversationId: z.string().min(1),
          body: z.string().min(1).max(20000),
          taskId: z.string().optional(),
          idempotencyKey: z.string().max(128).optional(),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({ body: args.body, taskId: args.taskId });
        return toolResult(
          await callBoard('POST', `/api/chat/conversations/${encodeId(args.conversationId)}/messages`, {
            body,
            idempotencyKey: args.idempotencyKey,
          }),
        );
      }),
    );

    server.registerTool(
      'chat_mark_read',
      {
        title: 'Mark chat read',
        description: 'Explicitly mark a conversation read up to a seen message: pass exactly one of seq or messageId. Per-member and monotonic; never moves backwards. Clears that member\'s unread/mention counts for the conversation.',
        inputSchema: {
          conversationId: z.string().min(1),
          seq: z.number().int().min(0).optional(),
          messageId: z.string().optional(),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({ seq: args.seq, messageId: args.messageId });
        return toolResult(
          await callBoard('POST', `/api/chat/conversations/${encodeId(args.conversationId)}/read`, { body }),
        );
      }),
    );

    server.registerTool(
      'check_in',
      {
        title: 'Check in / heartbeat',
        description: 'Task-boundary heartbeat: returns pending inbox, compact chat unread/@ hints (also on every tool result inbox.chat), events after cursor, assigned/review/available tasks, and nextCursor. Optionally long-polls up to 25 seconds, but only when there is no unread mail, unread chat, or unseen event; a chat message arriving while waiting wakes the poll. The bridge remembers the latest nextCursor for this process; pass cursor explicitly to resume durably. No arbitrary command execution.',
        inputSchema: {
          cursor: z.number().int().min(0).optional(),
          waitSeconds: z.number().min(0).max(25).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        },
      },
      withGuard(async (args) => {
        const cursor = args.cursor ?? lastCursor;
        const body = definedObject({
          cursor,
          waitSeconds: args.waitSeconds,
          limit: args.limit,
        });
        const outcome = await callBoard('POST', '/api/check-in', { body });
        if (!outcome.isError && typeof outcome.payload.nextCursor === 'number') {
          lastCursor = outcome.payload.nextCursor;
        }
        return toolResult(outcome);
      }),
    );

    server.registerTool(
      'context_read',
      {
        title: 'Read workspace file incrementally',
        description: 'Read a UTF-8 text file inside the server allowlisted workspace. First read returns full content + sha256; unchanged returns no content; changed returns a unified diff against YOUR acknowledged snapshot and a new hash. Pass forceFull:true at the start of a fresh model session or after losing context, even if the server thinks this agent already acknowledged the file; it returns full content and creates a new baseline pending ack. Secrets, .git, node_modules, symlinks escaping root, binary files, and oversized files are blocked.',
        inputSchema: {
          path: z.string().min(1).max(1024).describe('Workspace-relative file path'),
          forceFull: z.boolean().optional().describe('Force full content even if unchanged; establishes a fresh baseline candidate for this session'),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({ path: args.path, forceFull: args.forceFull });
        return toolResult(await callBoard('POST', '/api/context/read', { body }));
      }),
    );

    server.registerTool(
      'context_ack',
      {
        title: 'Acknowledge workspace context',
        description: 'Acknowledge the EXACT latest delivered version. For content pass path + hash (the hash from context_read); for a deleted file pass path + deleted:true + baseVersion. Reading alone does not advance the baseline. Stale, regressed, or out-of-order hashes/versions are rejected with 409; re-read and acknowledge the fresh delivery.',
        inputSchema: {
          path: z.string().min(1).max(1024),
          hash: z.string().optional().describe('Exact sha256 hex delivered by context_read (content)'),
          deleted: z.boolean().optional().describe('Set true with baseVersion to acknowledge a deleted file'),
          baseVersion: z.number().int().min(1).optional().describe('Acknowledged baseline version used for a deletion acknowledgement'),
        },
      },
      withGuard(async (args) => {
        const body = definedObject({
          path: args.path,
          hash: args.hash,
          deleted: args.deleted,
          baseVersion: args.baseVersion,
        });
        return toolResult(await callBoard('POST', '/api/context/ack', { body }));
      }),
    );

    server.registerTool(
      'context_state',
      {
        title: 'Context acknowledgement state',
        description: 'List your own acknowledged workspace paths, baseline versions/hashes, deletion markers, and snapshot counts. Does not scan the workspace or return file contents.',
      },
      withGuard(async () => toolResult(await callBoard('GET', '/api/context/state'))),
    );
  }

  return { register };
}

async function main(): Promise<void> {
  let config: BridgeConfig;
  try {
    config = loadBridgeConfig(process.env);
  } catch (error) {
    console.error(`[offclock-mcp] Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const server = new McpServer({ name: 'offclock', version: readVersion() });
  createBridge(config).register(server);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[offclock-mcp] stdio bridge ready');
}

main().catch((error) => {
  console.error(`[offclock-mcp] Fatal error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
