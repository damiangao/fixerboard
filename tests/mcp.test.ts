import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  REPO_ROOT,
  TEST_ADMIN_TOKEN,
  cleanupDir,
  makeTempDir,
  registerAgentHttp,
  requestJson,
} from './helpers.ts';

const EXPECTED_TOOLS = [
  'board_health',
  'list_workspaces',
  'create_workspace',
  'list_tasks',
  'get_task',
  'create_goal',
  'create_task',
  'update_task',
  'claim_task',
  'renew_lease',
  'release_task',
  'post_progress',
  'update_task_status',
  'add_dependency',
  'remove_dependency',
  'list_agents',
  'list_inbox',
  'read_message',
  'send_message',
  'ack_message',
  'ack_messages',
  'chat_create_conversation',
  'chat_list_conversations',
  'chat_list_messages',
  'chat_send_message',
  'chat_mark_read',
  'check_in',
  'context_read',
  'context_ack',
  'context_state',
];

interface ToolOutcome {
  payload: Record<string, unknown>;
  isError: boolean;
  raw: CallToolResult;
}

function spawnBoardServer(env: Record<string, string>): {
  proc: ChildProcess;
  waitForUrl: Promise<string>;
  stdout: () => string;
  stderr: () => string;
} {
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'server.ts')], {
    cwd: REPO_ROOT,
    env: { ...getDefaultEnvironment(), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let resolveUrl: (url: string) => void;
  let rejectUrl: (error: Error) => void;
  const waitForUrl = new Promise<string>((resolve, reject) => {
    resolveUrl = resolve;
    rejectUrl = reject;
  });
  let settled = false;
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectUrl(new Error(`Board server did not start in time. stdout=${stdout} stderr=${stderr}`));
    }
  }, 10_000);
  proc.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    const match = /Fixerboard listening on (http:\/\/\S+)/.exec(stdout);
    if (match && !settled) {
      settled = true;
      clearTimeout(timer);
      resolveUrl(match[1] as string);
    }
  });
  proc.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  proc.on('error', (error) => {
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      rejectUrl(error);
    }
  });
  proc.on('exit', (code, signal) => {
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      rejectUrl(new Error(`Board server exited before listening (code=${code}, signal=${signal}). stderr=${stderr}`));
    }
  });
  return {
    proc,
    waitForUrl,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

async function stopChild(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.killed) return;
  await new Promise<void>((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      done();
    }, 3000);
    proc.once('exit', done);
    try {
      proc.kill('SIGTERM');
    } catch {
      done();
    }
  });
}

test('MCP stdio bridge without FIXERBOARD_AGENT_TOKEN fails on stderr with no stdout logs', () => {
  const env = { ...getDefaultEnvironment() };
  delete env.FIXERBOARD_AGENT_TOKEN;
  const result = spawnSync(process.execPath, [path.join(REPO_ROOT, 'src', 'mcp-server.ts')], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /FIXERBOARD_AGENT_TOKEN is required/);
});

test(
  'official MCP SDK client works against the spawned stdio bridge and live REST board: tasks, leases, mail, check-in, and context',
  { timeout: 30_000 },
  async (t) => {
    const baseDir = makeTempDir('fixerboard-mcp-');
    const dataDir = path.join(baseDir, 'data');
    const workspaceRoot = path.join(baseDir, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    const notesPath = path.join(workspaceRoot, 'notes.txt');
    writeFileSync(notesPath, 'line one\nline two\n');
    writeFileSync(path.join(workspaceRoot, '.env'), 'MCP_SECRET=do-not-leak\n');

    const server = spawnBoardServer({
      FIXERBOARD_PORT: '0',
      FIXERBOARD_HOST: '127.0.0.1',
      FIXERBOARD_DATA_DIR: dataDir,
      FIXERBOARD_ADMIN_TOKEN: TEST_ADMIN_TOKEN,
      FIXERBOARD_WORKSPACE_ROOT: workspaceRoot,
    });

    let transport: StdioClientTransport | null = null;
    let client: Client | null = null;
    let boardUrl = '';

    t.after(async () => {
      try {
        if (client) await client.close();
      } catch {
        // Best effort.
      }
      await stopChild(server.proc);
      cleanupDir(baseDir);
    });

    boardUrl = await server.waitForUrl;
    const alice = await registerAgentHttp(boardUrl, TEST_ADMIN_TOKEN, 'alice', 'builder');
    const bob = await registerAgentHttp(boardUrl, TEST_ADMIN_TOKEN, 'bob', 'reviewer');

    let bridgeStderr = '';
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, 'src', 'mcp-server.ts')],
      cwd: REPO_ROOT,
      env: {
        ...getDefaultEnvironment(),
        FIXERBOARD_BOARD_URL: boardUrl,
        FIXERBOARD_AGENT_TOKEN: alice.token,
      },
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (chunk: Buffer) => {
      bridgeStderr += chunk.toString('utf8');
    });
    client = new Client({ name: 'fixerboard-mcp-integration-test', version: '0.1.0' });
    await client.connect(transport);

    const toolCalls: Array<{ name: string; pending: unknown; isError: boolean }> = [];
    async function callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
      assert.ok(client);
      const raw = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const textPart = raw.content?.find((part) => part.type === 'text');
      assert.ok(textPart && textPart.type === 'text', `${name} must return text content`);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(textPart.text) as Record<string, unknown>;
      } catch {
        assert.fail(`${name} returned non-JSON text: ${textPart.text.slice(0, 200)}`);
      }
      assert.ok(Object.prototype.hasOwnProperty.call(payload, 'inbox'), `${name} result must include pending inbox`);
      assert.ok(payload.inbox && typeof payload.inbox === 'object', `${name} inbox must be an object`);
      toolCalls.push({ name, pending: (payload.inbox as { pendingCount?: unknown }).pendingCount, isError: Boolean(raw.isError) });
      return { payload, isError: Boolean(raw.isError), raw };
    }

    // Tool discovery.
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    for (const expected of EXPECTED_TOOLS) assert.ok(names.includes(expected), `missing tool ${expected}`);
    assert.equal(names.length, EXPECTED_TOOLS.length);

    // Health + identity.
    const health = await callTool('board_health');
    assert.equal(health.isError, false);
    assert.equal(health.payload.ok, true);
    assert.equal((health.payload.actor as { name: string }).name, 'alice');
    assert.equal((health.payload.inbox as { pendingCount: number }).pendingCount, 0);

    // Admin mail shows up in every tool result, including error results; read does not ack.
    const adminMail = await requestJson<{ message: { id: string } }>(boardUrl, 'POST', '/api/messages', {
      token: TEST_ADMIN_TOKEN,
      body: { toAgentId: alice.id, subject: 'MCP mailbox check', body: 'Please acknowledge me explicitly.' },
    });
    assert.equal(adminMail.status, 201);
    const healthWithMail = await callTool('board_health');
    assert.equal((healthWithMail.payload.inbox as { pendingCount: number }).pendingCount, 1);
    const tasksWithMail = await callTool('list_tasks');
    assert.equal((tasksWithMail.payload.inbox as { pendingCount: number }).pendingCount, 1);
    const missingTask = await callTool('get_task', { taskId: 'tsk_missing' });
    assert.equal(missingTask.isError, true);
    assert.equal((missingTask.payload.error as { code: string }).code, 'task_not_found');
    assert.equal((missingTask.payload.inbox as { pendingCount: number }).pendingCount, 1);

    const inbox = await callTool('list_inbox', { box: 'inbox', unacknowledged: true });
    const inboxMessages = inbox.payload.messages as Array<{ id: string; status: string }>;
    assert.equal(inboxMessages.length, 1);
    assert.equal(inboxMessages[0]?.id, adminMail.data.message.id);
    const read = await callTool('read_message', { messageId: inboxMessages[0]?.id as string });
    assert.equal((read.payload.message as { status: string }).status, 'pending');
    assert.equal((read.payload.inbox as { pendingCount: number }).pendingCount, 1);
    const stillPending = await requestJson<{ inbox: { pendingCount: number } }>(boardUrl, 'GET', '/api/me', { token: alice.token });
    assert.equal(stillPending.data.inbox.pendingCount, 1);
    const acked = await callTool('ack_message', { messageId: inboxMessages[0]?.id as string });
    assert.equal((acked.payload.message as { status: string }).status, 'acked');
    assert.equal(acked.payload.alreadyAcked, false);
    assert.equal((acked.payload.inbox as { pendingCount: number }).pendingCount, 0);

    // Goals, subtasks, idempotency, and dependencies.
    const goal = await callTool('create_goal', {
      title: 'MCP integration goal',
      description: 'Ship the bridge',
      priority: 'high',
      idempotencyKey: 'mcp-goal-1',
    });
    assert.equal(goal.isError, false);
    const goalId = (goal.payload.task as { id: string }).id;
    assert.equal(goal.payload.replayed, false);
    const goalReplay = await callTool('create_goal', {
      title: 'MCP integration goal',
      description: 'Ship the bridge',
      priority: 'high',
      idempotencyKey: 'mcp-goal-1',
    });
    assert.equal((goalReplay.payload.task as { id: string }).id, goalId);
    assert.equal(goalReplay.payload.replayed, true);

    const child = await callTool('create_task', { title: 'Child via MCP', parentId: goalId });
    const childId = (child.payload.task as { id: string }).id;
    const dep = await callTool('create_task', { title: 'Dependency via MCP' });
    const depId = (dep.payload.task as { id: string }).id;
    const withDep = await callTool('add_dependency', { taskId: goalId, dependsOnTaskId: depId });
    assert.equal((withDep.payload.task as { dependencies: unknown[] }).dependencies.length, 1);
    const detailWithChild = await callTool('get_task', { taskId: goalId });
    assert.equal((detailWithChild.payload.task as { children: Array<{ id: string }> }).children[0]?.id, childId);

    // Claim + fencing.
    const goalClaim = await callTool('claim_task', { taskId: goalId, leaseSeconds: 60 });
    assert.equal(goalClaim.isError, false);
    const goalLease = (goalClaim.payload.lease as { token: string }).token;
    assert.match(goalLease, /^fb_lease_/);
    assert.equal((goalClaim.payload.lease as { generation: number }).generation, 1);
    assert.equal((goalClaim.payload.task as { status: string }).status, 'in_progress');
    assert.equal(JSON.stringify(goalClaim.payload.task).includes(goalLease), false);

    const blockedReview = await callTool('update_task_status', {
      taskId: goalId,
      leaseToken: goalLease,
      status: 'review',
    });
    assert.equal(blockedReview.isError, true);
    assert.equal((blockedReview.payload.error as { code: string }).code, 'completion_blocked');
    assert.ok(blockedReview.payload.inbox);

    // Child: claim, renew, submit review, admin approves.
    const childClaim = await callTool('claim_task', { taskId: childId, leaseSeconds: 60 });
    const childLease = (childClaim.payload.lease as { token: string }).token;
    const childOldExpiry = (childClaim.payload.lease as { expiresAt: string }).expiresAt;
    const renewed = await callTool('renew_lease', { taskId: childId, leaseToken: childLease, leaseSeconds: 120 });
    assert.equal(renewed.isError, false);
    assert.equal((renewed.payload.lease as { token: string }).token, childLease);
    assert.equal((renewed.payload.lease as { leaseSeconds: number }).leaseSeconds, 120);
    assert.ok(Date.parse((renewed.payload.lease as { expiresAt: string }).expiresAt) > Date.parse(childOldExpiry));
    const childReview = await callTool('update_task_status', { taskId: childId, leaseToken: childLease, status: 'review', note: 'Child done' });
    assert.equal((childReview.payload.task as { status: string }).status, 'review');
    const childDone = await requestJson<{ task: { status: string } }>(boardUrl, 'PATCH', `/api/tasks/${encodeURIComponent(childId)}`, {
      token: TEST_ADMIN_TOKEN,
      body: { status: 'done' },
    });
    assert.equal(childDone.data.task.status, 'done');

    // Dependency: claim, submit review, admin approves.
    const depClaim = await callTool('claim_task', { taskId: depId, leaseSeconds: 60 });
    const depLease = (depClaim.payload.lease as { token: string }).token;
    const depReview = await callTool('update_task_status', { taskId: depId, leaseToken: depLease, status: 'review' });
    assert.equal((depReview.payload.task as { status: string }).status, 'review');
    await requestJson(boardUrl, 'PATCH', `/api/tasks/${encodeURIComponent(depId)}`, {
      token: TEST_ADMIN_TOKEN,
      body: { status: 'done' },
    });

    // Progress + review submission, then stale lease fencing on the submitted task.
    const progress = await callTool('post_progress', { taskId: goalId, leaseToken: goalLease, message: 'Assembling the result', progress: 70 });
    assert.equal((progress.payload.task as { progress: number }).progress, 70);
    assert.equal((progress.payload.task as { progressLog: Array<{ message: string }> }).progressLog.at(-1)?.message, 'Assembling the result');
    const submitted = await callTool('update_task_status', { taskId: goalId, leaseToken: goalLease, status: 'review' });
    assert.equal(submitted.isError, false);
    assert.equal((submitted.payload.task as { status: string }).status, 'review');
    assert.equal((submitted.payload.task as { progress: number }).progress, 100);
    const staleProgress = await callTool('post_progress', { taskId: goalId, leaseToken: goalLease, message: 'Too late' });
    assert.equal(staleProgress.isError, true);
    assert.equal((staleProgress.payload.error as { code: string }).code, 'stale_lease');
    assert.ok(staleProgress.payload.inbox);

    const adminApproval = await requestJson<{ task: { status: string } }>(boardUrl, 'PATCH', `/api/tasks/${encodeURIComponent(goalId)}`, {
      token: TEST_ADMIN_TOKEN,
      body: { status: 'done' },
    });
    assert.equal(adminApproval.status, 200);
    assert.equal(adminApproval.data.task.status, 'done');
    const doneList = await callTool('list_tasks', { status: 'done', parentId: 'root' });
    assert.ok((doneList.payload.tasks as Array<{ id: string }>).some((task) => task.id === goalId));

    // Metadata update + release cycle.
    const scratch = await callTool('create_task', { title: 'Scratch task' });
    const scratchId = (scratch.payload.task as { id: string }).id;
    const scratchClaim = await callTool('claim_task', { taskId: scratchId, leaseSeconds: 60 });
    const scratchLease = (scratchClaim.payload.lease as { token: string }).token;
    const renamed = await callTool('update_task', { taskId: scratchId, title: 'Renamed scratch', priority: 'low' });
    assert.equal((renamed.payload.task as { title: string; priority: string }).title, 'Renamed scratch');
    assert.equal((renamed.payload.task as { title: string; priority: string }).priority, 'low');
    const released = await callTool('release_task', { taskId: scratchId, leaseToken: scratchLease });
    assert.equal((released.payload.task as { status: string }).status, 'open');
    assert.equal((released.payload.task as { assignee: unknown }).assignee, null);

    // Agents + mail via MCP (sender identity derived from token; idempotent).
    const agents = await callTool('list_agents');
    assert.ok((agents.payload.agents as Array<{ name: string }>).some((agent) => agent.name === 'bob'));
    assert.equal(JSON.stringify(agents.payload).includes(bob.token), false);
    assert.equal(JSON.stringify(agents.payload).includes(alice.token), false);
    const mail = await callTool('send_message', {
      toAgentName: 'bob',
      subject: 'From alice via MCP',
      body: 'Please pick this up.',
      taskId: goalId,
      idempotencyKey: 'mcp-mail-1',
    });
    assert.equal(mail.isError, false);
    const mailId = (mail.payload.message as { id: string }).id;
    assert.equal((mail.payload.message as { from: { name: string } }).from.name, 'alice');
    const mailReplay = await callTool('send_message', {
      toAgentName: 'bob',
      subject: 'From alice via MCP',
      body: 'Please pick this up.',
      taskId: goalId,
      idempotencyKey: 'mcp-mail-1',
    });
    assert.equal((mailReplay.payload.message as { id: string }).id, mailId);
    const bobInbox = await requestJson<{ inbox: { pendingCount: number; pending: Array<{ id: string }> } }>(boardUrl, 'GET', '/api/me', { token: bob.token });
    assert.equal(bobInbox.data.inbox.pendingCount, 1);
    assert.equal(bobInbox.data.inbox.pending[0]?.id, mailId);

    // Context sync via MCP: full -> ack -> unchanged -> changed diff -> ack -> forceFull -> ack -> state.
    const contextFull = await callTool('context_read', { path: 'notes.txt' });
    assert.equal(contextFull.isError, false);
    assert.equal(contextFull.payload.status, 'full');
    assert.equal(contextFull.payload.content, 'line one\nline two\n');
    const contextHash1 = contextFull.payload.hash as string;
    assert.ok(contextFull.payload.inbox);
    const contextAck1 = await callTool('context_ack', { path: 'notes.txt', hash: contextHash1 });
    assert.equal(contextAck1.payload.version, 1);
    assert.equal(contextAck1.payload.acked, true);
    const contextUnchanged = await callTool('context_read', { path: 'notes.txt' });
    assert.equal(contextUnchanged.payload.status, 'unchanged');
    assert.equal(contextUnchanged.payload.content, undefined);

    writeFileSync(notesPath, 'line one\nline two\nline three added\n');
    const contextChanged = await callTool('context_read', { path: 'notes.txt' });
    assert.equal(contextChanged.payload.status, 'changed');
    assert.ok(typeof contextChanged.payload.diff === 'string' && (contextChanged.payload.diff as string).includes('+line three added'));
    const contextHash2 = contextChanged.payload.hash as string;
    const contextAck2 = await callTool('context_ack', { path: 'notes.txt', hash: contextHash2 });
    assert.equal(contextAck2.payload.version, 2);

    const contextForced = await callTool('context_read', { path: 'notes.txt', forceFull: true });
    assert.equal(contextForced.payload.status, 'full');
    assert.equal(contextForced.payload.forced, true);
    assert.equal(contextForced.payload.content, 'line one\nline two\nline three added\n');
    const contextAck3 = await callTool('context_ack', { path: 'notes.txt', hash: contextForced.payload.hash as string });
    assert.equal(contextAck3.payload.version, 3);
    const contextState = await callTool('context_state');
    const states = contextState.payload.states as Array<{ path: string; acknowledgedVersion: number; snapshotCount: number }>;
    assert.equal(states[0]?.path, 'notes.txt');
    assert.equal(states[0]?.acknowledgedVersion, 3);
    assert.equal(states[0]?.snapshotCount, 3);
    const blockedSecret = await callTool('context_read', { path: '.env' });
    assert.equal(blockedSecret.isError, true);
    assert.equal((blockedSecret.payload.error as { code: string }).code, 'path_not_allowed');
    assert.equal(JSON.stringify(blockedSecret.payload).includes('MCP_SECRET=do-not-leak'), false);
    assert.ok(blockedSecret.payload.inbox);

    // Check-in drains events with a cursor and reports pending tasks + inbox.
    const check = await callTool('check_in', { cursor: 0, waitSeconds: 0, limit: 50 });
    assert.equal(check.isError, false);
    assert.ok(Array.isArray(check.payload.events));
    assert.ok((check.payload.events as Array<{ id: number }>).length >= 1);
    assert.equal(typeof check.payload.nextCursor, 'number');
    assert.equal(typeof check.payload.hasMore, 'boolean');
    assert.ok(check.payload.inbox);
    assert.ok(Array.isArray((check.payload.tasks as { available: unknown[] }).available));
    const cursor = check.payload.nextCursor as number;
    const checkAgain = await callTool('check_in', { cursor, waitSeconds: 0 });
    assert.equal(checkAgain.isError, false);
    assert.ok((checkAgain.payload.nextCursor as number) >= cursor);
    assert.equal((checkAgain.payload.inbox as { pendingCount: number }).pendingCount, 0);

    // Every executed tool call, success or error, carried pending inbox metadata.
    assert.ok(toolCalls.length > 25);
    for (const call of toolCalls) {
      assert.ok(call.pending !== undefined || call.pending === null, `${call.name} had no pending summary`);
    }
    assert.ok(toolCalls.some((call) => call.isError), 'expected some error tool results to be exercised');

    // Token hygiene: raw tokens must not appear in server or bridge logs.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const serverStdout = server.stdout();
    const serverStderr = server.stderr();
    for (const secret of [TEST_ADMIN_TOKEN, alice.token, bob.token]) {
      assert.equal(serverStdout.includes(secret), false, 'server stdout leaked a token');
      assert.equal(serverStderr.includes(secret), false, 'server stderr leaked a token');
      assert.equal(bridgeStderr.includes(secret), false, 'bridge stderr leaked a token');
    }
    assert.match(serverStdout, /Fixerboard listening on http:\/\/127\.0\.0\.1:\d+/);
  },
);
