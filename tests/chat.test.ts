import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  REPO_ROOT,
  TEST_ADMIN_TOKEN,
  buildTestConfig,
  cleanupDir,
  makeTempDir,
  registerAgentHttp,
  requestJson,
  startTestApp,
} from './helpers.ts';

interface ChatConversation {
  id: string;
  kind: string;
  name: string | null;
  members: Array<{ kind: string; agentId: string | null; name: string }>;
  unreadCount: number;
  mentionCount: number;
  lastReadSeq: number;
  lastMessage: { id: string; seq: number; preview: string } | null;
}

interface ChatMessage {
  id: string;
  seq: number;
  conversationId: string;
  sender: { kind: string; agentId: string | null; name: string };
  body: string;
  taskId: string | null;
  task: { id: string; title: string; status: string } | null;
  mentions: Array<{ kind: string; agentId: string | null; name: string }>;
}

function spawnBoardServer(env: Record<string, string>): {
  proc: ChildProcess;
  waitForUrl: Promise<string>;
} {
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'server.ts')], {
    cwd: REPO_ROOT,
    env: { ...getDefaultEnvironment(), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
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
      rejectUrl(new Error(`Board server did not start in time. stdout=${stdout}`));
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
  proc.on('error', (error) => {
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      rejectUrl(error);
    }
  });
  proc.on('exit', (code) => {
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      rejectUrl(new Error(`Board server exited before listening (code=${code})`));
    }
  });
  return { proc, waitForUrl };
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

test('chat HTTP: group+direct, mentions, unread/read, pagination, idempotency, task link, outsider isolation', async (t) => {
  const dataDir = makeTempDir('fixerboard-chat-');
  const { app, url } = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await app.close();
    cleanupDir(dataDir);
  });

  const alice = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'alice');
  const bob = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'bob');
  const carol = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'carol');

  // Admin is not a member by default: no oversight bypass.
  let created = await requestJson<{ conversation: ChatConversation }>(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: {
      kind: 'group',
      name: 'Release crew',
      members: [
        { kind: 'agent', agentName: 'bob' },
        { kind: 'agent', agentName: 'carol' },
      ],
    },
  });
  assert.equal(created.status, 201);
  const group = created.data.conversation;
  assert.equal(group.kind, 'group');
  assert.deepEqual(
    group.members.map((member) => member.name).sort(),
    ['alice', 'bob', 'carol'],
  );
  const adminView = await requestJson(url, 'GET', '/api/chat/conversations', { token: TEST_ADMIN_TOKEN });
  assert.equal(adminView.status, 200);
  assert.deepEqual((adminView.data as { conversations: unknown[] }).conversations, [], 'admin without membership sees nothing');

  // Direct is get-or-create by pair, from either side.
  const direct1 = await requestJson<{ conversation: ChatConversation; replayed: boolean }>(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: { kind: 'direct', members: [{ kind: 'agent', agentName: 'bob' }] },
  });
  assert.equal(direct1.status, 201);
  assert.equal(direct1.data.replayed, false);
  const direct2 = await requestJson<{ conversation: ChatConversation; replayed: boolean }>(url, 'POST', '/api/chat/conversations', {
    token: bob.token,
    body: { kind: 'direct', members: [{ kind: 'agent', agentId: alice.id }] },
  });
  assert.equal(direct2.status, 200);
  assert.equal(direct2.data.replayed, true);
  assert.equal(direct2.data.conversation.id, direct1.data.conversation.id);

  // Validation: self direct, nameless group, unknown agent.
  const selfDm = await requestJson(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: { kind: 'direct', members: [{ kind: 'agent', agentName: 'alice' }] },
  });
  assert.equal(selfDm.status, 400);
  const nameless = await requestJson(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: { kind: 'group', members: [{ kind: 'agent', agentName: 'bob' }] },
  });
  assert.equal(nameless.status, 400);
  const unknownAgent = await requestJson(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: { kind: 'direct', members: [{ kind: 'agent', agentName: 'nobody' }] },
  });
  assert.equal(unknownAgent.status, 404);

  // Linked task + typed mentions: member @bob resolves, outsider @nobody does not.
  const task = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    body: { title: 'Chat-linked task' },
  });
  const taskId = task.data.task.id;
  const sent = await requestJson<{ message: ChatMessage; replayed: boolean }>(
    url,
    'POST',
    `/api/chat/conversations/${group.id}/messages`,
    {
      token: alice.token,
      body: { body: 'hey @bob please check @nobody task', taskId },
      headers: { 'Idempotency-Key': 'chat-msg-1' },
    },
  );
  assert.equal(sent.status, 201);
  assert.equal(sent.data.replayed, false);
  assert.deepEqual(
    sent.data.message.mentions.map((mention) => mention.name),
    ['bob'],
  );
  assert.equal(sent.data.message.task?.id, taskId);
  assert.equal(sent.data.message.task?.title, 'Chat-linked task');

  // Retry-safe: same key + same payload replays; different payload conflicts.
  const replay = await requestJson<{ message: ChatMessage; replayed: boolean }>(
    url,
    'POST',
    `/api/chat/conversations/${group.id}/messages`,
    {
      token: alice.token,
      body: { body: 'hey @bob please check @nobody task', taskId },
      headers: { 'Idempotency-Key': 'chat-msg-1' },
    },
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.message.id, sent.data.message.id);
  const conflicted = await requestJson(url, 'POST', `/api/chat/conversations/${group.id}/messages`, {
    token: alice.token,
    body: { body: 'something else' },
    headers: { 'Idempotency-Key': 'chat-msg-1' },
  });
  assert.equal(conflicted.status, 409);
  assert.equal((conflicted.data as { error: { code: string } }).error.code, 'idempotency_conflict');

  // Bob gets compact unread/@ hints on an ordinary agent response.
  const bobMe = await requestJson<{ inbox: { chat: { unreadCount: number; mentionCount: number; conversations: Array<{ id: string }> } } }>(
    url,
    'GET',
    '/api/me',
    { token: bob.token },
  );
  assert.equal(bobMe.data.inbox.chat.unreadCount, 1);
  assert.equal(bobMe.data.inbox.chat.mentionCount, 1);
  assert.equal(bobMe.data.inbox.chat.conversations[0]?.id, group.id);

  // Bob lists, paginates history, and marks read (monotonic).
  const bobList = await requestJson<{ conversations: ChatConversation[] }>(url, 'GET', '/api/chat/conversations', {
    token: bob.token,
  });
  const bobGroup = bobList.data.conversations.find((item) => item.id === group.id) as ChatConversation;
  assert.equal(bobGroup.unreadCount, 1);
  assert.equal(bobGroup.mentionCount, 1);

  for (let index = 0; index < 4; index += 1) {
    const extra = await requestJson(url, 'POST', `/api/chat/conversations/${group.id}/messages`, {
      token: alice.token,
      body: { body: `follow-up ${index + 1}` },
    });
    assert.equal(extra.status, 201);
  }
  const page1 = await requestJson<{ messages: ChatMessage[]; nextCursor: number; hasMore: boolean }>(
    url,
    'GET',
    `/api/chat/conversations/${group.id}/messages?after=0&limit=2`,
    { token: bob.token },
  );
  assert.equal(page1.data.messages.length, 2);
  assert.equal(page1.data.hasMore, true);
  assert.ok(page1.data.messages[0]!.seq < page1.data.messages[1]!.seq, 'history is ascending');
  const page2 = await requestJson<{ messages: ChatMessage[]; nextCursor: number; hasMore: boolean }>(
    url,
    'GET',
    `/api/chat/conversations/${group.id}/messages?after=${page1.data.nextCursor}&limit=2`,
    { token: bob.token },
  );
  assert.equal(page2.data.messages.length, 2);
  assert.ok(page2.data.messages[0]!.seq > page1.data.messages[1]!.seq, 'cursor pages move forward without overlap');
  const older = await requestJson<{ messages: ChatMessage[]; hasBefore: boolean }>(
    url,
    'GET',
    `/api/chat/conversations/${group.id}/messages?before=${page2.data.messages[0]!.seq}&limit=2`,
    { token: bob.token },
  );
  assert.deepEqual(
    older.data.messages.map((message) => message.id),
    page1.data.messages.map((message) => message.id),
    'before cursor pages back to the first page',
  );

  const freshList = await requestJson<{ conversations: ChatConversation[] }>(url, 'GET', '/api/chat/conversations', {
    token: bob.token,
  });
  const freshGroup = freshList.data.conversations.find((item) => item.id === group.id) as ChatConversation;
  const lastSeq = freshGroup.lastMessage?.seq ?? 0;
  assert.ok(lastSeq > 0);
  const read = await requestJson<{ lastReadSeq: number; unreadCount: number; mentionCount: number }>(
    url,
    'POST',
    `/api/chat/conversations/${group.id}/read`,
    { token: bob.token, body: { seq: lastSeq } },
  );
  assert.equal(read.status, 200);
  assert.equal(read.data.unreadCount, 0);
  assert.equal(read.data.mentionCount, 0);
  // Read never moves backwards.
  const readBackwards = await requestJson<{ lastReadSeq: number }>(url, 'POST', `/api/chat/conversations/${group.id}/read`, {
    token: bob.token,
    body: { seq: 0 },
  });
  assert.equal(readBackwards.data.lastReadSeq, lastSeq);

  // Outsider isolation: carol is a member of the group above, so use dave
  // (not a member) and the direct conversation for true outsider checks.
  const dave = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'dave');
  const outsiderList = await requestJson<{ conversations: ChatConversation[] }>(url, 'GET', '/api/chat/conversations', {
    token: dave.token,
  });
  assert.deepEqual(outsiderList.data.conversations, []);
  for (const attempt of [
    () => requestJson(url, 'GET', `/api/chat/conversations/${group.id}`, { token: dave.token }),
    () => requestJson(url, 'GET', `/api/chat/conversations/${group.id}/messages`, { token: dave.token }),
    () =>
      requestJson(url, 'POST', `/api/chat/conversations/${group.id}/messages`, {
        token: dave.token,
        body: { body: 'intruder' },
      }),
    () => requestJson(url, 'POST', `/api/chat/conversations/${group.id}/read`, { token: dave.token, body: { seq: 1 } }),
  ]) {
    const result = await attempt();
    assert.equal(result.status, 404, 'outsider must not learn the conversation exists');
    assert.equal((result.data as { error: { code: string } }).error.code, 'chat_not_found');
  }
  // Dave also cannot see the alice<->bob direct chat.
  const directHistory = await requestJson(url, 'GET', `/api/chat/conversations/${direct1.data.conversation.id}/messages`, {
    token: dave.token,
  });
  assert.equal(directHistory.status, 404);

  // Chat bodies never enter the board events stream.
  const events = await requestJson<{ events: unknown[] }>(url, 'GET', '/api/events?after=0&limit=200', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(JSON.stringify(events.data).includes('follow-up'), false);
  assert.equal(JSON.stringify(events.data).includes('hey @bob'), false);

  // check_in carries the chat digest and a waiting long poll wakes on chat.
  const bobCheck = await requestJson<{ chat: { unreadCount: number } }>(url, 'POST', '/api/check-in', {
    token: bob.token,
    body: { cursor: 0, waitSeconds: 0 },
  });
  assert.equal(bobCheck.data.chat.unreadCount, 0, 'bob already read the group');
  const prime = await requestJson<{ nextCursor: number }>(url, 'POST', '/api/check-in', {
    token: bob.token,
    body: { cursor: 0, waitSeconds: 0 },
  });
  const waitStart = Date.now();
  const waiting = requestJson<{ chat: { unreadCount: number }; waitedMs: number }>(url, 'POST', '/api/check-in', {
    token: bob.token,
    body: { cursor: prime.data.nextCursor, waitSeconds: 8 },
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  await requestJson(url, 'POST', `/api/chat/conversations/${group.id}/messages`, {
    token: alice.token,
    body: { body: 'wake up now' },
  });
  const woken = await waiting;
  assert.equal(woken.data.chat.unreadCount, 1, 'waiting check_in wakes on a new chat message');
  assert.ok(Date.now() - waitStart < 8000, 'wake returns before the full wait');
});

test('chat persists across app restart on the same data directory', async (t) => {
  const dataDir = makeTempDir('fixerboard-chat-restart-');
  t.after(() => cleanupDir(dataDir));
  const config = buildTestConfig({ dataDir });

  let first = await startTestApp(config);
  const alice = await registerAgentHttp(first.url, TEST_ADMIN_TOKEN, 'alice');
  const bob = await registerAgentHttp(first.url, TEST_ADMIN_TOKEN, 'bob');
  const created = await requestJson<{ conversation: ChatConversation }>(first.url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: { kind: 'group', name: 'Durable group', members: [{ kind: 'agent', agentName: 'bob' }, { kind: 'admin' }] },
  });
  assert.equal(created.status, 201);
  const conversationId = created.data.conversation.id;
  const sent = await requestJson<{ message: ChatMessage }>(first.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: bob.token,
    body: { body: 'survive restart @alice' },
  });
  assert.equal(sent.status, 201);
  const messageId = sent.data.message.id;
  const messageSeq = sent.data.message.seq;
  await first.app.close();

  const second = await startTestApp(config);
  try {
    const list = await requestJson<{ conversations: ChatConversation[] }>(second.url, 'GET', '/api/chat/conversations', {
      token: alice.token,
    });
    const found = list.data.conversations.find((item) => item.id === conversationId);
    assert.ok(found, 'conversation survives restart');
    assert.equal(found.name, 'Durable group');
    assert.equal(found.unreadCount, 1);
    assert.equal(found.mentionCount, 1);
    const history = await requestJson<{ messages: ChatMessage[] }>(
      second.url,
      'GET',
      `/api/chat/conversations/${conversationId}/messages?after=0`,
      { token: alice.token },
    );
    assert.equal(history.data.messages.length, 1);
    assert.equal(history.data.messages[0]?.id, messageId);
    assert.equal(history.data.messages[0]?.seq, messageSeq);
    assert.deepEqual(
      history.data.messages[0]?.mentions.map((mention) => mention.name),
      ['alice'],
    );
  } finally {
    await second.app.close();
  }
});

test(
  'official MCP SDK: two independent clients drive group + direct chat, mentions, wake, and read',
  { timeout: 60_000 },
  async (t) => {
    const baseDir = makeTempDir('fixerboard-chat-mcp-');
    const dataDir = path.join(baseDir, 'data');
    const server = spawnBoardServer({
      FIXERBOARD_PORT: '0',
      FIXERBOARD_HOST: '127.0.0.1',
      FIXERBOARD_DATA_DIR: dataDir,
      FIXERBOARD_ADMIN_TOKEN: TEST_ADMIN_TOKEN,
    });
    const clients: Client[] = [];
    t.after(async () => {
      for (const client of clients) {
        try {
          await client.close();
        } catch {
          // Best effort.
        }
      }
      await stopChild(server.proc);
      cleanupDir(baseDir);
    });

    const boardUrl = await server.waitForUrl;
    const alice = await registerAgentHttp(boardUrl, TEST_ADMIN_TOKEN, 'alice');
    const bob = await registerAgentHttp(boardUrl, TEST_ADMIN_TOKEN, 'bob');

    async function connect(token: string): Promise<Client> {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(REPO_ROOT, 'src', 'mcp-server.ts')],
        cwd: REPO_ROOT,
        env: {
          ...getDefaultEnvironment(),
          FIXERBOARD_BOARD_URL: boardUrl,
          FIXERBOARD_AGENT_TOKEN: token,
        },
        stderr: 'pipe',
      });
      const client = new Client({ name: 'fixerboard-chat-mcp-test', version: '0.1.0' });
      await client.connect(transport);
      clients.push(client);
      return client;
    }

    async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      const raw = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const textPart = raw.content?.find((part) => part.type === 'text');
      assert.ok(textPart && textPart.type === 'text', `${name} must return text content`);
      const payload = JSON.parse(textPart.text) as Record<string, unknown>;
      assert.ok(payload.inbox && typeof payload.inbox === 'object', `${name} result must include inbox`);
      assert.ok(payload.inbox && typeof payload.inbox === 'object' && 'chat' in (payload.inbox as Record<string, unknown>), `${name} inbox must include chat hints`);
      return payload;
    }

    const aliceClient = await connect(alice.token);
    const bobClient = await connect(bob.token);

    // Alice creates a named group including the admin, then mentions bob.
    const group = await callTool(aliceClient, 'chat_create_conversation', {
      kind: 'group',
      name: 'MCP crew',
      members: [
        { kind: 'agent', agentName: 'bob' },
        { kind: 'admin' },
      ],
    });
    const conversationId = (group.conversation as ChatConversation).id;
    assert.equal((group.conversation as ChatConversation).kind, 'group');
    assert.deepEqual(
      (group.conversation as ChatConversation).members.map((member) => member.name).sort(),
      ['admin', 'alice', 'bob'],
    );

    const sent = await callTool(aliceClient, 'chat_send_message', {
      conversationId,
      body: 'bob, please look @bob',
      idempotencyKey: 'mcp-chat-1',
    });
    assert.deepEqual(
      (sent.message as ChatMessage).mentions.map((mention) => mention.name),
      ['bob'],
    );
    const sentReplay = await callTool(aliceClient, 'chat_send_message', {
      conversationId,
      body: 'bob, please look @bob',
      idempotencyKey: 'mcp-chat-1',
    });
    assert.equal((sentReplay.message as ChatMessage).id, (sent.message as ChatMessage).id);
    assert.equal(sentReplay.replayed, true);

    // Bob sees the mention in the compact hints on any tool result.
    const bobHealth = await callTool(bobClient, 'board_health');
    const bobInbox = bobHealth.inbox as { chat: { unreadCount: number; mentionCount: number } };
    assert.equal(bobInbox.chat.unreadCount, 1);
    assert.equal(bobInbox.chat.mentionCount, 1);

    const bobList = await callTool(bobClient, 'chat_list_conversations');
    assert.equal((bobList.conversations as ChatConversation[]).length, 1);
    const bobHistory = await callTool(bobClient, 'chat_list_messages', { conversationId, after: 0, limit: 50 });
    assert.equal((bobHistory.messages as ChatMessage[]).length, 1);
    assert.equal((bobHistory.messages as ChatMessage[])[0]?.body, 'bob, please look @bob');
    const messageSeq = (bobHistory.messages as ChatMessage[])[0]?.seq as number;
    const bobRead = await callTool(bobClient, 'chat_mark_read', { conversationId, seq: messageSeq });
    assert.equal(bobRead.unreadCount, 0);
    const bobHealthAfter = await callTool(bobClient, 'board_health');
    assert.equal((bobHealthAfter.inbox as { chat: { unreadCount: number } }).chat.unreadCount, 0);

    // Direct chat through MCP converges for both clients.
    const directAlice = await callTool(aliceClient, 'chat_create_conversation', {
      kind: 'direct',
      members: [{ kind: 'agent', agentId: bob.id }],
    });
    const directId = (directAlice.conversation as ChatConversation).id;
    const directBob = await callTool(bobClient, 'chat_create_conversation', {
      kind: 'direct',
      members: [{ kind: 'agent', agentName: 'alice' }],
    });
    assert.equal((directBob.conversation as ChatConversation).id, directId);

    // Outsider isolation over HTTP with a third agent token.
    const carol = await registerAgentHttp(boardUrl, TEST_ADMIN_TOKEN, 'carol');
    const outsider = await requestJson(boardUrl, 'GET', `/api/chat/conversations/${directId}/messages`, { token: carol.token });
    assert.equal(outsider.status, 404);

    // Wake: bob waits in check_in; alice's message wakes him before timeout.
    const prime = await callTool(bobClient, 'check_in', { cursor: 0, waitSeconds: 0, limit: 50 });
    const waitStart = Date.now();
    const waiting = callTool(bobClient, 'check_in', { cursor: prime.nextCursor, waitSeconds: 10, limit: 50 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await callTool(aliceClient, 'chat_send_message', {
      conversationId: directId,
      body: 'are you awake?',
    });
    const woken = await waiting;
    assert.ok(Date.now() - waitStart < 10_000, 'check_in woke before the wait elapsed');
    const wokenChat = woken.chat as { unreadCount: number };
    assert.equal(wokenChat.unreadCount, 1);
    const wokenInbox = woken.inbox as { chat: { unreadCount: number } };
    assert.equal(wokenInbox.chat.unreadCount, 1);
  },
);

test('chat retry keys include destination; mentions strip trailing punctuation; admin name is reserved', async (t) => {
  const dataDir = makeTempDir('fixerboard-chat-mentions-');
  const { app, url } = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await app.close();
    cleanupDir(dataDir);
  });

  for (const reserved of ['admin', 'Admin']) {
    const rejected = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/agents/register', {
      token: TEST_ADMIN_TOKEN,
      body: { name: reserved },
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.data.error.code, 'validation_error');
  }

  const alice = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'alice');
  const bob = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'bob');
  const bobSmith = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'bob.smith');

  const group = await requestJson<{ conversation: ChatConversation }>(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: {
      kind: 'group',
      name: 'Punctuation crew',
      members: [
        { kind: 'agent', agentName: 'bob' },
        { kind: 'agent', agentName: 'bob.smith' },
      ],
    },
  });
  assert.equal(group.status, 201);
  const groupId = group.data.conversation.id;
  const direct = await requestJson<{ conversation: ChatConversation }>(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: { kind: 'direct', members: [{ kind: 'agent', agentId: bob.id }] },
  });
  assert.equal(direct.status, 201);
  const directId = direct.data.conversation.id;

  // Same key + same body in another conversation is a conflict rather than a
  // silent replay of the first conversation's message.
  const payload = { body: 'same retry body @bob.' };
  const groupSend = await requestJson<{ message: ChatMessage; replayed: boolean }>(
    url,
    'POST',
    `/api/chat/conversations/${groupId}/messages`,
    { token: alice.token, body: payload, headers: { 'Idempotency-Key': 'destination-key' } },
  );
  assert.equal(groupSend.status, 201);
  assert.equal(groupSend.data.replayed, false);
  assert.equal(groupSend.data.message.conversationId, groupId);
  const directSend = await requestJson<{ error: { code: string } }>(
    url,
    'POST',
    `/api/chat/conversations/${directId}/messages`,
    { token: alice.token, body: payload, headers: { 'Idempotency-Key': 'destination-key' } },
  );
  assert.equal(directSend.status, 409);
  assert.equal(directSend.data.error.code, 'idempotency_conflict');
  const directHistory = await requestJson<{ messages: ChatMessage[] }>(
    url,
    'GET',
    `/api/chat/conversations/${directId}/messages`,
    { token: alice.token },
  );
  assert.deepEqual(directHistory.data.messages, [], 'conflicting reuse must not deliver into the other conversation');
  const groupReplay = await requestJson<{ message: ChatMessage; replayed: boolean }>(
    url,
    'POST',
    `/api/chat/conversations/${groupId}/messages`,
    { token: alice.token, body: payload, headers: { 'Idempotency-Key': 'destination-key' } },
  );
  assert.equal(groupReplay.status, 200);
  assert.equal(groupReplay.data.replayed, true);
  assert.equal(groupReplay.data.message.id, groupSend.data.message.id);

  // Trailing sentence punctuation is not consumed as part of a name; dotted
  // names still resolve when they are the actual member name.
  assert.deepEqual(groupSend.data.message.mentions.map((mention) => mention.name), ['bob']);
  const punct = await requestJson<{ message: ChatMessage }>(url, 'POST', `/api/chat/conversations/${groupId}/messages`, {
    token: alice.token,
    body: { body: 'ask @bob.smith, then @bob! or @bob.' },
  });
  assert.equal(punct.status, 201);
  assert.deepEqual(punct.data.message.mentions.map((mention) => mention.name), ['bob', 'bob.smith']);
  assert.equal(bobSmith.id.length > 0, true);
});

test('chat mentions prefer an exact dotted member name and keep sentence-period fallback', async (t) => {
  const dataDir = makeTempDir('fixerboard-chat-dotted-mentions-');
  const { app, url } = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await app.close();
    cleanupDir(dataDir);
  });

  const alice = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'alice');
  const bob = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'bob');
  const bobDot = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'bob.');
  assert.equal(bobDot.name, 'bob.', 'a trailing dot is a valid agent name');

  const group = await requestJson<{ conversation: ChatConversation }>(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: {
      kind: 'group',
      name: 'Dotted names',
      members: [
        { kind: 'agent', agentName: 'bob' },
        { kind: 'agent', agentName: 'bob.' },
      ],
    },
  });
  assert.equal(group.status, 201);
  const groupId = group.data.conversation.id;

  const mentionsFor = async (body: string): Promise<string[]> => {
    const sent = await requestJson<{ message: ChatMessage }>(
      url,
      'POST',
      `/api/chat/conversations/${groupId}/messages`,
      { token: alice.token, body: { body } },
    );
    assert.equal(sent.status, 201);
    return sent.data.message.mentions.map((mention) => mention.name);
  };

  assert.deepEqual(await mentionsFor('exact @bob. here'), ['bob.'], 'the exact member wins over the period-stripped legacy name');
  assert.deepEqual(await mentionsFor('plain @bob here'), ['bob']);
  assert.deepEqual(await mentionsFor('sentence @bob.. here'), ['bob.'], 'one trailing sentence period strips to the exact dotted member');

  const fallback = await requestJson<{ conversation: ChatConversation }>(url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: { kind: 'group', name: 'Legacy fallback', members: [{ kind: 'agent', agentName: 'bob' }] },
  });
  assert.equal(fallback.status, 201);
  const fallbackId = fallback.data.conversation.id;
  const fallbackSend = await requestJson<{ message: ChatMessage }>(
    url,
    'POST',
    `/api/chat/conversations/${fallbackId}/messages`,
    { token: alice.token, body: { body: 'legacy @bob. still resolves' } },
  );
  assert.equal(fallbackSend.status, 201);
  assert.deepEqual(
    fallbackSend.data.message.mentions.map((mention) => mention.name),
    ['bob'],
    'when no dotted member exists, trailing punctuation still falls back to the base name',
  );
});

test('chat direct get-or-create lookup is inside the immediate transaction', async (t) => {
  const dataDir = makeTempDir('fixerboard-chat-direct-race-');
  const { app, url } = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await app.close();
    cleanupDir(dataDir);
  });

  const alice = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'alice');
  const bob = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'bob');
  const conversationId = 'chat_race_existing';
  const workerSource = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData.dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('BEGIN IMMEDIATE');
      parentPort.postMessage({ type: 'locked' });
      setTimeout(() => {
        try {
          const now = new Date().toISOString();
          db.prepare("INSERT INTO chat_conversations (id, kind, name, created_by_kind, created_by_agent_id, created_by_name, created_at, updated_at) VALUES (?, 'direct', NULL, 'agent', ?, ?, ?, ?)")
            .run(workerData.conversationId, workerData.aliceId, workerData.aliceName, now, now);
          const member = db.prepare("INSERT INTO chat_members (conversation_id, member_key, actor_kind, actor_agent_id, actor_name, joined_at) VALUES (?, ?, 'agent', ?, ?, ?)");
          member.run(workerData.conversationId, workerData.aliceId, workerData.aliceId, workerData.aliceName, now);
          member.run(workerData.conversationId, workerData.bobId, workerData.bobId, workerData.bobName, now);
          db.exec('COMMIT');
          db.close();
          parentPort.postMessage({ type: 'committed' });
        } catch (error) {
          parentPort.postMessage({ type: 'error', message: String(error) });
        }
      }, 150);
    } catch (error) {
      parentPort.postMessage({ type: 'error', message: String(error) });
    }
  `;
  const worker = new Worker(workerSource, {
    eval: true,
    workerData: {
      dbPath: path.join(dataDir, 'fixerboard.sqlite'),
      conversationId,
      aliceId: alice.id,
      aliceName: alice.name,
      bobId: bob.id,
      bobName: bob.name,
    },
  });
  t.after(async () => {
    await worker.terminate();
  });
  const locked = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  worker.on('message', (message: { type: string; message?: string }) => {
    if (message.type === 'locked') locked.resolve();
    else if (message.type === 'committed') committed.resolve();
    else if (message.type === 'error') {
      const error = new Error(message.message || 'worker error');
      locked.reject(error);
      committed.reject(error);
    }
  });
  worker.on('error', (error) => {
    locked.reject(error);
    committed.reject(error);
  });

  await locked.promise;
  const created = await requestJson<{ conversation: ChatConversation; replayed: boolean }>(
    url,
    'POST',
    '/api/chat/conversations',
    { token: alice.token, body: { kind: 'direct', members: [{ kind: 'agent', agentId: bob.id }] } },
  );
  await committed.promise;
  assert.equal(created.status, 200);
  assert.equal(created.data.replayed, true);
  assert.equal(created.data.conversation.id, conversationId);
  const list = await requestJson<{ conversations: ChatConversation[] }>(url, 'GET', '/api/chat/conversations', {
    token: alice.token,
  });
  assert.equal(list.data.conversations.filter((item) => item.kind === 'direct').length, 1);
});
