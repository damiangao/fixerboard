import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AccountService, ensureAdminToken, hashPassword, verifyPassword, verifyPasswordSync } from '../src/auth.ts';
import { localWebBootstrapAllowed } from '../src/config.ts';
import { BoardService, adminActor } from '../src/board.ts';
import { ChatService } from '../src/chat.ts';
import { BoardStore } from '../src/store.ts';
import { sha256Hex } from '../src/util.ts';
import {
  REPO_ROOT,
  TEST_ADMIN_TOKEN,
  buildTestConfig,
  cleanupDir,
  makeTempDir,
  requestJson,
  startTestApp,
} from './helpers.ts';
import type { RunningApp } from './helpers.ts';

const ADMIN_PASSWORD = 'AdminPassw0rd!';
const ALICE_PASSWORD = 'AlicePassw0rd!';
const BOB_PASSWORD = 'BobPassw0rd!';

function cookieHeaderFrom(response: { headers: Headers }): string {
  const raw = response.headers.get('set-cookie');
  assert.ok(raw, 'expected a Set-Cookie header');
  return raw;
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] as string;
}

async function startWithAdmin(
  dataDir: string,
  username = 'admin',
  password = ADMIN_PASSWORD,
  workspaceRoot?: string,
): Promise<{ running: RunningApp; store: BoardStore }> {
  const store = new BoardStore(dataDir);
  const accounts = new AccountService(store);
  await accounts.createAdminAccount({ username, password });
  store.close();
  const config = buildTestConfig({ dataDir, workspaceRoot });
  const running = await startTestApp(config);
  return { running, store: new BoardStore(dataDir) };
}

async function login(
  baseUrl: string,
  username: string,
  password: string,
  options: { rememberMe?: boolean; headers?: Record<string, string> } = {},
) {
  const body: Record<string, unknown> = { username, password };
  if (options.rememberMe !== undefined) body.rememberMe = options.rememberMe;
  return requestJson<{
    actor: { kind: string; id: string; name: string; role: string; userId?: string };
    capabilities: { admin: boolean; agent: boolean; member: boolean; contextEnabled: boolean };
    session: { id: string; username: string; role: string; rememberMe: boolean; createdAt: string; expiresAt: string };
  }>(baseUrl, 'POST', '/api/auth/login', { body, headers: options.headers });
}

function authHeaders(cookie: string, sessionId: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: cookie, 'X-Offclock-Session': sessionId, ...extra };
}

test('human admin login uses hashed scrypt passwords, hashed opaque sessions, remember-me cookies, CSRF protection, logout revocation, and restart persistence', async (t) => {
  const dataDir = makeTempDir('offclock-accounts-admin-');
  const { running, store } = await startWithAdmin(dataDir);
  let runningRef = running;
  t.after(async () => {
    await runningRef.app.close().catch(() => undefined);
    store.close();
    cleanupDir(dataDir);
  });

  // Wrong credentials never reveal details or set a session cookie.
  const wrong = await login(running.url, 'admin', 'wrong-password');
  assert.equal(wrong.status, 401);
  assert.equal((wrong.data as unknown as { error: { code: string } }).error.code, 'invalid_credentials');
  assert.equal(wrong.headers.get('set-cookie'), null);

  // Cross-origin login is rejected even before a cookie exists.
  const crossLogin = await login(running.url, 'admin', ADMIN_PASSWORD, {
    headers: { Origin: 'http://evil.example' },
  });
  assert.equal(crossLogin.status, 403);

  // Default remember-me: persistent 30-day HttpOnly SameSite cookie.
  const first = await login(running.url, 'admin', ADMIN_PASSWORD);
  assert.equal(first.status, 200);
  assert.equal(first.data.actor.kind, 'admin');
  assert.equal(first.data.actor.id, 'admin');
  assert.equal(first.data.actor.name, 'admin');
  assert.equal(first.data.capabilities.admin, true);
  assert.equal(first.data.capabilities.member, false);
  assert.match(first.data.session.id, /^ses_/);
  assert.equal(first.text.includes(ADMIN_PASSWORD), false);
  assert.equal(first.text.includes(TEST_ADMIN_TOKEN), false, 'the admin bearer token is never sent to the browser');

  const firstSetCookie = cookieHeaderFrom(first);
  assert.match(firstSetCookie, /^offclock_session=offclock_session_/);
  assert.match(firstSetCookie, /HttpOnly/);
  assert.match(firstSetCookie, /SameSite=Strict/);
  assert.match(firstSetCookie, /Max-Age=2592000/);
  const firstCookie = cookiePair(firstSetCookie);
  const firstRawToken = decodeURIComponent(firstCookie.split('=')[1] as string);
  const firstSessionId = first.data.session.id;

  // Server stores only hashes of the session token and password.
  const sessionRow = store.get<{ token_hash: string; revoked_at: string | null }>(
    'SELECT token_hash, revoked_at FROM sessions WHERE id = ?',
    firstSessionId,
  );
  assert.ok(sessionRow);
  assert.equal(sessionRow.token_hash, sha256Hex(firstRawToken));
  assert.notEqual(sessionRow.token_hash, firstRawToken);
  assert.equal(sessionRow.revoked_at, null);
  const userRow = store.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE role = 'admin'");
  assert.ok(userRow?.password_hash);
  assert.match(userRow.password_hash, /^scrypt\$/);
  assert.equal(userRow.password_hash.includes(ADMIN_PASSWORD), false);
  assert.equal(verifyPasswordSync(ADMIN_PASSWORD, userRow.password_hash), true);
  assert.equal(verifyPasswordSync('wrong-password', userRow.password_hash), false);
  const dbPath = path.join(dataDir, 'offclock.sqlite');
  const walPath = `${dbPath}-wal`;
  const dbBytes = Buffer.concat([
    readFileSync(dbPath),
    existsSync(walPath) ? readFileSync(walPath) : Buffer.alloc(0),
  ]);
  assert.equal(dbBytes.includes(Buffer.from(ADMIN_PASSWORD)), false, 'raw password must not be written to SQLite/WAL');
  assert.equal(dbBytes.includes(Buffer.from(firstRawToken)), false, 'raw session token must not be written to SQLite/WAL');

  // Cookie authentication works and exposes only public session metadata.
  const me = await requestJson<{
    actor: { kind: string; id: string };
    capabilities: { admin: boolean; member: boolean };
    session: { id: string; username: string; expiresAt: string };
  }>(running.url, 'GET', '/api/me', { headers: authHeaders(firstCookie, firstSessionId) });
  assert.equal(me.status, 200);
  assert.equal(me.data.actor.kind, 'admin');
  assert.equal(me.data.capabilities.admin, true);
  assert.equal(me.data.session.id, firstSessionId);
  const remainingMs = Date.parse(me.data.session.expiresAt) - Date.now();
  assert.ok(remainingMs > 29 * 24 * 60 * 60 * 1000 && remainingMs <= 30 * 24 * 60 * 60 * 1000, 'default session persists for 30 days');

  // A stale tab holding an older public session id cannot act under a new cookie identity.
  const stale = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/members', {
    headers: authHeaders(firstCookie, 'ses_stale_tab'),
    body: { username: 'should-not-exist', password: 'TempPassw0rd!' },
  });
  assert.equal(stale.status, 401);
  assert.equal(stale.data.error.code, 'session_changed');
  assert.equal(
    (await requestJson(running.url, 'GET', '/api/members', { headers: authHeaders(firstCookie, firstSessionId) })).status,
    200,
  );

  // Cookie-authenticated mutations reject cross-origin requests (CSRF).
  const evilOrigin = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/members', {
    headers: authHeaders(firstCookie, firstSessionId, { Origin: 'http://evil.example' }),
    body: { username: 'csrf-blocked', password: 'TempPassw0rd!' },
  });
  assert.equal(evilOrigin.status, 403);
  const crossSite = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/members', {
    headers: authHeaders(firstCookie, firstSessionId, { 'Sec-Fetch-Site': 'cross-site' }),
    body: { username: 'csrf-blocked', password: 'TempPassw0rd!' },
  });
  assert.equal(crossSite.status, 403);
  const sameOrigin = await requestJson<{ member: { username: string } }>(running.url, 'POST', '/api/members', {
    headers: authHeaders(firstCookie, firstSessionId, { Origin: running.url }),
    body: { username: 'same-origin-ok', password: 'TempPassw0rd!' },
  });
  assert.equal(sameOrigin.status, 201);
  assert.equal(sameOrigin.data.member.username, 'same-origin-ok');

  // rememberMe:false creates a browser-session cookie without Max-Age/Expires.
  const short = await login(running.url, 'admin', ADMIN_PASSWORD, { rememberMe: false });
  assert.equal(short.status, 200);
  assert.equal(short.data.session.rememberMe, false);
  const shortSetCookie = cookieHeaderFrom(short);
  // Scope to the new session cookie: the legacy clearing cookie sent
  // alongside legitimately carries Max-Age=0/Expires.
  const shortSessionCookie = shortSetCookie.split(', ').find((c) => c.startsWith('offclock_session=')) ?? '';
  assert.doesNotMatch(shortSessionCookie, /Max-Age/);
  assert.doesNotMatch(shortSessionCookie, /Expires/);
  const shortRemaining = Date.parse(short.data.session.expiresAt) - Date.now();
  assert.ok(shortRemaining > 11 * 60 * 60 * 1000 && shortRemaining <= 12 * 60 * 60 * 1000);

  // Logout revokes server-side and clears the cookie; the old cookie is rejected.
  const logout = await requestJson<{ ok: boolean; revoked: boolean }>(running.url, 'POST', '/api/auth/logout', {
    headers: authHeaders(firstCookie, firstSessionId),
  });
  assert.equal(logout.status, 200);
  assert.equal(logout.data.revoked, true);
  assert.match(cookieHeaderFrom(logout), /Max-Age=0/);
  assert.notEqual(
    store.get<{ revoked_at: string | null }>('SELECT revoked_at FROM sessions WHERE id = ?', firstSessionId)?.revoked_at,
    null,
  );
  assert.equal(
    (await requestJson(running.url, 'GET', '/api/me', { headers: authHeaders(firstCookie, firstSessionId) })).status,
    401,
  );

  // Bearer admin compatibility is preserved alongside human sessions.
  const bearerMe = await requestJson<{ actor: { kind: string } }>(running.url, 'GET', '/api/me', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(bearerMe.status, 200);
  assert.equal(bearerMe.data.actor.kind, 'admin');

  // A fresh login survives a server restart (sessions and accounts are durable).
  const second = await login(running.url, 'admin', ADMIN_PASSWORD);
  assert.equal(second.status, 200);
  const secondCookie = cookiePair(cookieHeaderFrom(second));
  const secondSessionId = second.data.session.id;
  await running.app.close();
  const restarted = await startTestApp(buildTestConfig({ dataDir }));
  runningRef = restarted;
  const afterRestart = await requestJson<{ actor: { kind: string } }>(restarted.url, 'GET', '/api/me', {
    headers: authHeaders(secondCookie, secondSessionId),
  });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.data.actor.kind, 'admin');
});

test('admin-created and invited regular members are distinct actors with board/chat access and no admin or agent abilities', async (t) => {
  const dataDir = makeTempDir('offclock-accounts-members-');
  const workspaceRoot = path.join(dataDir, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  const { running, store } = await startWithAdmin(dataDir, 'admin', ADMIN_PASSWORD, workspaceRoot);
  let runningRef = running;
  t.after(async () => {
    await runningRef.app.close().catch(() => undefined);
    store.close();
    cleanupDir(dataDir);
  });

  const adminLogin = await login(running.url, 'admin', ADMIN_PASSWORD);
  assert.equal(adminLogin.status, 200);
  const adminCookie = cookiePair(cookieHeaderFrom(adminLogin));
  const adminSession = adminLogin.data.session.id;
  const adminHeaders = authHeaders(adminCookie, adminSession);

  // Admin creates a regular member with a password.
  const created = await requestJson<{
    member: { id: string; username: string; role: string; status: string };
  }>(running.url, 'POST', '/api/members', {
    headers: adminHeaders,
    body: { username: 'alice', password: ALICE_PASSWORD },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.member.username, 'alice');
  assert.equal(created.data.member.role, 'member');
  assert.equal(created.data.member.status, 'active');
  assert.equal('invite' in created.data, false);
  assert.equal(created.text.includes(ALICE_PASSWORD), false);
  assert.equal(created.text.includes('password_hash'), false);
  const aliceUserId = created.data.member.id;

  // Admin-created admins are refused, duplicates conflict, and agents cannot create members.
  const elevate = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/members', {
    headers: adminHeaders,
    body: { username: 'eve', password: 'EvePassw0rd!', role: 'admin' },
  });
  assert.equal(elevate.status, 400);
  const duplicate = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/members', {
    headers: adminHeaders,
    body: { username: 'ALICE', password: 'AnotherPassw0rd!' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.error.code, 'username_taken');

  // The linked internal actor row has no agent token and is hidden from the agent list/rotation.
  const linked = store.get<{ id: string; token_hash: string; role: string }>(
    "SELECT id, token_hash, role FROM agents WHERE name = 'alice' COLLATE NOCASE",
  );
  assert.ok(linked);
  assert.equal(linked.role, 'member');
  assert.match(linked.token_hash, /^disabled:/);
  assert.equal(
    store.get<{ id: string }>("SELECT id FROM users WHERE username = 'alice'")?.id,
    aliceUserId,
  );
  const agentsList = await requestJson<{ agents: Array<{ name: string }>; count: number }>(
    running.url,
    'GET',
    '/api/agents',
    { headers: adminHeaders },
  );
  assert.equal(agentsList.status, 200);
  assert.equal(agentsList.data.agents.some((agent) => agent.name === 'alice'), false);
  const rotateHuman = await requestJson<{ error: { code: string } }>(
    running.url,
    'POST',
    `/api/agents/${encodeURIComponent(linked.id)}/rotate-token`,
    { headers: adminHeaders, body: {} },
  );
  assert.equal(rotateHuman.status, 404);

  // A password hash is salted per account even for identical passwords.
  const secondCreated = await requestJson<{ member: { id: string } }>(running.url, 'POST', '/api/members', {
    headers: adminHeaders,
    body: { username: 'carol', password: ALICE_PASSWORD },
  });
  assert.equal(secondCreated.status, 201);
  const aliceHash = store.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE username = 'alice'")?.password_hash;
  const carolHash = store.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE username = 'carol'")?.password_hash;
  assert.ok(aliceHash && carolHash && aliceHash !== carolHash);

  // Invite flow: create without a password, accept once, then login.
  const invited = await requestJson<{
    member: { id: string; username: string; status: string };
    invite: { token: string; expiresAt: string; acceptPath: string };
  }>(running.url, 'POST', '/api/members', {
    headers: adminHeaders,
    body: { username: 'bob' },
  });
  assert.equal(invited.status, 201);
  assert.equal(invited.data.member.status, 'invited');
  assert.match(invited.data.invite.token, /^offclock_invite_/);
  assert.equal((await login(running.url, 'bob', BOB_PASSWORD)).status, 401);
  const accepted = await requestJson<{ accepted: boolean; username: string }>(
    running.url,
    'POST',
    '/api/auth/accept-invite',
    { body: { token: invited.data.invite.token, password: BOB_PASSWORD } },
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.username, 'bob');
  const reuse = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/accept-invite', {
    body: { token: invited.data.invite.token, password: 'OtherPassw0rd!' },
  });
  assert.equal(reuse.status, 400);
  assert.equal(reuse.data.error.code, 'invalid_invite');
  const bobLogin = await login(running.url, 'bob', BOB_PASSWORD);
  assert.equal(bobLogin.status, 200);
  assert.equal(bobLogin.data.actor.kind, 'member');

  // Regular member login: distinct actor kind/userId, no admin/agent capabilities or inbox.
  const aliceLogin = await login(running.url, 'alice', ALICE_PASSWORD);
  assert.equal(aliceLogin.status, 200);
  assert.equal(aliceLogin.data.actor.kind, 'member');
  assert.equal(aliceLogin.data.actor.id, aliceUserId);
  assert.equal(aliceLogin.data.actor.userId, aliceUserId);
  assert.equal(aliceLogin.data.actor.id, created.data.member.id);
  assert.equal(aliceLogin.data.actor.role, 'member');
  assert.equal(aliceLogin.data.capabilities.admin, false);
  assert.equal(aliceLogin.data.capabilities.agent, false);
  assert.equal(aliceLogin.data.capabilities.member, true);
  const aliceCookie = cookiePair(cookieHeaderFrom(aliceLogin));
  const aliceSession = aliceLogin.data.session.id;
  const aliceHeaders = authHeaders(aliceCookie, aliceSession);

  const aliceMe = await requestJson<{
    actor: { kind: string; userId: string };
    capabilities: { admin: boolean; agent: boolean; member: boolean };
  }>(running.url, 'GET', '/api/me', { headers: aliceHeaders });
  assert.equal(aliceMe.status, 200);
  assert.equal(aliceMe.data.actor.kind, 'member');
  assert.equal(aliceMe.data.actor.userId, aliceUserId);
  assert.equal(aliceMe.data.capabilities.admin, false);
  assert.equal('inbox' in aliceMe.data, false);

  // Admin-only endpoints reject regular members.
  for (const [method, apiPath, body] of [
    ['POST', '/api/members', { username: 'nope', password: 'NopePassw0rd!' }],
    ['GET', '/api/setup', undefined],
    ['GET', '/api/offclock', undefined],
    ['POST', '/api/offclock/start', {}],
    ['POST', '/api/agents/register', { name: 'nope-agent' }],
  ] as const) {
    const response = await requestJson(running.url, method, apiPath, {
      headers: aliceHeaders,
      ...(body === undefined ? {} : { body }),
    });
    assert.equal(response.status, 403, `${method} ${apiPath} must reject regular members`);
  }

  // Board is usable: create a task, read the board, edit own metadata, and add dependencies.
  const aliceTask = await requestJson<{
    task: { id: string; createdBy: { kind: string; agentId: string | null; userId?: string; name: string } };
  }>(running.url, 'POST', '/api/tasks', {
    headers: aliceHeaders,
    body: { kind: 'goal', title: 'Member-authored goal' },
  });
  assert.equal(aliceTask.status, 201);
  assert.equal(aliceTask.data.task.createdBy.kind, 'member');
  assert.equal(aliceTask.data.task.createdBy.agentId, null);
  assert.equal(aliceTask.data.task.createdBy.userId, aliceUserId);
  assert.equal(aliceTask.data.task.createdBy.name, 'alice');
  const taskId = aliceTask.data.task.id;
  const list = await requestJson<{ tasks: Array<{ id: string }> }>(running.url, 'GET', '/api/tasks', {
    headers: aliceHeaders,
  });
  assert.equal(list.status, 200);
  assert.ok(list.data.tasks.some((task) => task.id === taskId));
  const adminTask = await requestJson<{ task: { id: string } }>(running.url, 'POST', '/api/tasks', {
    headers: adminHeaders,
    body: { kind: 'task', title: 'Admin task' },
  });
  assert.equal(adminTask.status, 201);
  const editOwn = await requestJson<{ task: { title: string } }>(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
    headers: aliceHeaders,
    body: { title: 'Member-authored goal (edited)' },
  });
  assert.equal(editOwn.status, 200);
  assert.equal(editOwn.data.task.title, 'Member-authored goal (edited)');
  const editOther = await requestJson<{ error: { code: string } }>(
    running.url,
    'PATCH',
    `/api/tasks/${encodeURIComponent(adminTask.data.task.id)}`,
    { headers: aliceHeaders, body: { title: 'Nope' } },
  );
  assert.equal(editOther.status, 403);
  const dependency = await requestJson(running.url, 'POST', `/api/tasks/${encodeURIComponent(taskId)}/dependencies`, {
    headers: aliceHeaders,
    body: { dependsOn: [adminTask.data.task.id] },
  });
  assert.equal(dependency.status, 200);

  // No admin transitions, lease claims, context tools, or check-in for regular members.
  for (const [method, apiPath, body] of [
    ['PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { status: 'done' }],
    ['PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { status: 'open' }],
    ['POST', `/api/tasks/${encodeURIComponent(taskId)}/progress`, { message: 'note' }],
    ['POST', `/api/tasks/${encodeURIComponent(taskId)}/claim`, {}],
    ['POST', '/api/check-in', {}],
    ['POST', '/api/context/read', { path: 'notes.txt' }],
    ['GET', '/api/context/state', undefined],
  ] as const) {
    const response = await requestJson(running.url, method, apiPath, {
      headers: aliceHeaders,
      ...(body === undefined ? {} : { body }),
    });
    assert.equal(response.status, 403, `${method} ${apiPath} must reject regular members`);
  }

  // Chat/IM is usable: direct conversation with admin, member-kind membership/sender, unread, and outsider isolation.
  const conversation = await requestJson<{
    conversation: {
      id: string;
      members: Array<{ kind: string; agentId: string | null; userId?: string; name: string }>;
    };
  }>(running.url, 'POST', '/api/chat/conversations', {
    headers: adminHeaders,
    body: { kind: 'direct', members: [{ kind: 'member', userId: aliceUserId }] },
  });
  assert.equal(conversation.status, 201);
  const memberEntry = conversation.data.conversation.members.find((member) => member.kind === 'member');
  assert.ok(memberEntry);
  assert.equal(memberEntry.userId, aliceUserId);
  assert.equal(memberEntry.agentId, null);
  const conversationId = conversation.data.conversation.id;
  const sent = await requestJson<{
    message: { sender: { kind: string; userId?: string; agentId: string | null }; mentions: Array<{ kind: string; name: string }> };
  }>(running.url, 'POST', `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`, {
    headers: aliceHeaders,
    body: { body: 'Hello @admin from the member' },
  });
  assert.equal(sent.status, 201);
  assert.equal(sent.data.message.sender.kind, 'member');
  assert.equal(sent.data.message.sender.userId, aliceUserId);
  assert.equal(sent.data.message.sender.agentId, null);
  assert.deepEqual(
    sent.data.message.mentions.map((mention) => ({ kind: mention.kind, name: mention.name })),
    [{ kind: 'admin', name: 'admin' }],
  );
  const adminConvos = await requestJson<{
    conversations: Array<{ id: string; unreadCount: number; mentionCount: number; lastMessage: { sender: { kind: string } } }>;
  }>(running.url, 'GET', '/api/chat/conversations', { headers: adminHeaders });
  const adminView = adminConvos.data.conversations.find((item) => item.id === conversationId);
  assert.ok(adminView);
  assert.equal(adminView.unreadCount, 1);
  assert.equal(adminView.mentionCount, 1);
  assert.equal(adminView.lastMessage.sender.kind, 'member');

  const aliceConvos = await requestJson<{ conversations: Array<{ id: string; members: Array<{ kind: string; userId?: string }> }> }>(
    running.url,
    'GET',
    '/api/chat/conversations',
    { headers: aliceHeaders },
  );
  assert.equal(aliceConvos.data.conversations.length, 1);
  assert.ok(aliceConvos.data.conversations[0]?.members.some((member) => member.kind === 'member' && member.userId === aliceUserId));

  // Non-member regular member cannot see the conversation.
  const bobCookie = cookiePair(cookieHeaderFrom(bobLogin));
  const bobHeaders = authHeaders(bobCookie, bobLogin.data.session.id);
  const outsider = await requestJson<{ error: { code: string } }>(
    running.url,
    'GET',
    `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`,
    { headers: bobHeaders },
  );
  assert.equal(outsider.status, 404);
  assert.equal(outsider.data.error.code, 'chat_not_found');

  // Listing members is available without secrets; only admins can create.
  const members = await requestJson<{ members: Array<{ username: string; role: string }>; count: number }>(
    running.url,
    'GET',
    '/api/members',
    { headers: aliceHeaders },
  );
  assert.equal(members.status, 200);
  assert.ok(members.data.count >= 4);
  assert.equal(members.text.includes('password'), false);
  assert.equal(members.text.includes('offclock_invite_'), false);

  // Existing agent bearer tokens still work and can chat with a regular member.
  const registered = await requestJson<{ agent: { id: string; name: string }; token: string }>(
    running.url,
    'POST',
    '/api/agents/register',
    { token: TEST_ADMIN_TOKEN, body: { name: 'worker', role: 'worker' } },
  );
  assert.equal(registered.status, 201);
  const agentMe = await requestJson<{ actor: { kind: string } }>(running.url, 'GET', '/api/me', {
    token: registered.data.token,
  });
  assert.equal(agentMe.status, 200);
  assert.equal(agentMe.data.actor.kind, 'agent');
  const agentChat = await requestJson<{ conversation: { id: string; members: Array<{ kind: string; name: string }> } }>(
    running.url,
    'POST',
    '/api/chat/conversations',
    {
      token: registered.data.token,
      body: { kind: 'direct', members: [{ kind: 'member', username: 'alice' }] },
    },
  );
  assert.equal(agentChat.status, 201);
  assert.ok(agentChat.data.conversation.members.some((member) => member.kind === 'member' && member.name === 'alice'));

  // Member accounts and sessions persist across a restart.
  await running.app.close();
  const restarted = await startTestApp(buildTestConfig({ dataDir }));
  runningRef = restarted;
  const afterRestart = await requestJson<{ actor: { kind: string; name: string } }>(restarted.url, 'GET', '/api/me', {
    headers: aliceHeaders,
  });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.data.actor.kind, 'member');
  assert.equal(afterRestart.data.actor.name, 'alice');
  assert.equal((await login(restarted.url, 'bob', BOB_PASSWORD)).status, 200);
});

test('existing token-based board data remains compatible with the first human admin, agents, chat history, and bearer APIs', async (t) => {
  const dataDir = makeTempDir('offclock-accounts-legacy-');

  // Seed a legacy board using only the token auth/admin/agent schema path.
  const seedStore = new BoardStore(dataDir);
  ensureAdminToken(seedStore, dataDir, TEST_ADMIN_TOKEN);
  const seedBoard = new BoardService(seedStore);
  const seedChat = new ChatService(seedStore);
  const legacyGoal = seedBoard.createTask(adminActor(), { kind: 'goal', title: 'Legacy goal' }).task;
  const legacyAgent = seedBoard.registerAgent(adminActor(), { name: 'legacy-agent', role: 'worker' });
  const legacyActor = seedBoard.authenticate(legacyAgent.token);
  assert.ok(legacyActor && legacyActor.kind === 'agent');
  const claimed = seedBoard.claimTask(legacyActor, legacyGoal.id, { leaseSeconds: 60 });
  seedBoard.updateTask(legacyActor, legacyGoal.id, { leaseToken: claimed.lease.token, progress: 40, note: 'legacy progress' });
  const legacyDirect = seedChat.createConversation(legacyActor, {
    kind: 'direct',
    members: [{ kind: 'admin' }],
  });
  seedChat.sendMessage(legacyActor, legacyDirect.conversation.id, { body: 'legacy message' });
  seedStore.close();

  // Bootstrap the first human admin against the existing data directory.
  const store = new BoardStore(dataDir);
  const accounts = new AccountService(store);
  await accounts.createAdminAccount({ username: 'admin', password: ADMIN_PASSWORD });
  store.close();

  const running = await startTestApp(buildTestConfig({ dataDir }));
  let runningRef = running;
  t.after(async () => {
    await runningRef.app.close().catch(() => undefined);
    cleanupDir(dataDir);
  });

  const adminLogin = await login(running.url, 'admin', ADMIN_PASSWORD);
  assert.equal(adminLogin.status, 200);
  const adminHeaders = authHeaders(cookiePair(cookieHeaderFrom(adminLogin)), adminLogin.data.session.id);
  const tasks = await requestJson<{ tasks: Array<{ id: string; title: string; createdBy: { kind: string; name: string } }> }>(
    running.url,
    'GET',
    '/api/tasks',
    { headers: adminHeaders },
  );
  assert.equal(tasks.status, 200);
  const legacyTask = tasks.data.tasks.find((task) => task.id === legacyGoal.id);
  assert.ok(legacyTask, 'legacy task history is visible to the human admin');
  assert.equal(legacyTask.createdBy.kind, 'admin');
  const detail = await requestJson<{ task: { progressLog: Array<{ actor: { kind: string; name: string } }> } }>(
    running.url,
    'GET',
    `/api/tasks/${encodeURIComponent(legacyGoal.id)}`,
    { headers: adminHeaders },
  );
  assert.equal(detail.status, 200);
  assert.ok(detail.data.task.progressLog.some((entry) => entry.actor.kind === 'agent' && entry.actor.name === 'legacy-agent'));

  const agents = await requestJson<{ agents: Array<{ name: string }> }>(running.url, 'GET', '/api/agents', { headers: adminHeaders });
  assert.equal(agents.status, 200);
  assert.ok(agents.data.agents.some((agent) => agent.name === 'legacy-agent'));

  const chat = await requestJson<{ conversations: Array<{ id: string; members: Array<{ kind: string }> }> }>(
    running.url,
    'GET',
    '/api/chat/conversations',
    { headers: adminHeaders },
  );
  assert.equal(chat.status, 200);
  assert.ok(chat.data.conversations.some((conversation) => conversation.id === legacyDirect.conversation.id));

  // Legacy bearer admin and agent credentials continue to work unchanged.
  assert.equal(
    (await requestJson(running.url, 'GET', '/api/me', { token: TEST_ADMIN_TOKEN })).status,
    200,
  );
  const legacyMe = await requestJson<{ actor: { kind: string; name: string } }>(running.url, 'GET', '/api/me', {
    token: legacyAgent.token,
  });
  assert.equal(legacyMe.status, 200);
  assert.equal(legacyMe.data.actor.kind, 'agent');
  assert.equal(legacyMe.data.actor.name, 'legacy-agent');
});

test('salted scrypt hashes differ per account and sessions expire at the remember-me/12h boundaries', async (t) => {
  const dataDir = makeTempDir('offclock-accounts-clock-');
  const store = new BoardStore(dataDir);
  t.after(() => {
    store.close();
    cleanupDir(dataDir);
  });
  const firstHash = await hashPassword(ADMIN_PASSWORD);
  const secondHash = await hashPassword(ADMIN_PASSWORD);
  assert.match(firstHash, /^scrypt\$16384\$8\$1\$/);
  assert.notEqual(firstHash, secondHash, 'each password hash uses a fresh salt');
  assert.equal(await verifyPassword(ADMIN_PASSWORD, firstHash), true);
  assert.equal(await verifyPassword('wrong-password', firstHash), false);

  let now = 1_700_000_000_000;
  const accounts = new AccountService(store, { now: () => now });
  await accounts.createAdminAccount({ username: 'admin', password: ADMIN_PASSWORD });

  const remembered = await accounts.login({ username: 'admin', password: ADMIN_PASSWORD });
  assert.equal(remembered.rememberMe, true);
  assert.equal(remembered.expiresAt, now + 30 * 24 * 60 * 60 * 1000);
  assert.ok(accounts.authenticateSession(remembered.token));
  now += 29 * 24 * 60 * 60 * 1000;
  assert.ok(accounts.authenticateSession(remembered.token), 'still valid before 30 days');
  now += 2 * 24 * 60 * 60 * 1000;
  assert.equal(accounts.authenticateSession(remembered.token), null, 'expires after 30 days');

  const short = await accounts.login({ username: 'admin', password: ADMIN_PASSWORD, rememberMe: false });
  assert.equal(short.rememberMe, false);
  assert.equal(short.expiresAt, now + 12 * 60 * 60 * 1000);
  assert.equal(accounts.logout(short.token), true);
  assert.equal(accounts.authenticateSession(short.token), null, 'logout revokes immediately');
});

test('bootstrap-admin CLI creates the first admin from piped stdin without echoing or overwriting, and respects OFFCLOCK_DATA_DIR', (t) => {
  const dataDir = makeTempDir('offclock-bootstrap-cli-');
  t.after(() => cleanupDir(dataDir));
  const script = path.join(REPO_ROOT, 'scripts', 'bootstrap-admin.mjs');
  const env: NodeJS.ProcessEnv = { ...process.env, OFFCLOCK_DATA_DIR: dataDir };
  delete env.OFFCLOCK_ADMIN_TOKEN;

  const first = spawnSync(process.execPath, [script], {
    cwd: REPO_ROOT,
    env,
    input: `root\n${ADMIN_PASSWORD}\n${ADMIN_PASSWORD}\n`,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (first.error) throw first.error;
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Admin account created for "root"/);
  assert.equal(first.stdout.includes(ADMIN_PASSWORD), false);
  assert.equal(first.stderr.includes(ADMIN_PASSWORD), false);
  assert.ok(existsSync(path.join(dataDir, 'offclock.sqlite')));

  const inspect = new BoardStore(dataDir);
  const accounts = new AccountService(inspect);
  assert.equal(accounts.hasAdminAccount(), true);
  const row = inspect.get<{ username: string; role: string; password_hash: string }>(
    "SELECT username, role, password_hash FROM users WHERE role = 'admin'",
  );
  assert.equal(row?.username, 'root');
  assert.equal(row?.role, 'admin');
  assert.match(row?.password_hash ?? '', /^scrypt\$/);
  assert.equal(row?.password_hash.includes(ADMIN_PASSWORD), false);
  const originalHash = row?.password_hash;
  inspect.close();

  // A second bootstrap refuses to overwrite the existing admin.
  const second = spawnSync(process.execPath, [script], {
    cwd: REPO_ROOT,
    env,
    input: `other\nOtherPassw0rd!\nOtherPassw0rd!\n`,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /already exists/i);
  assert.equal(second.stdout.includes('OtherPassw0rd'), false);
  const verify = new BoardStore(dataDir);
  assert.equal(
    verify.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE role = 'admin'")?.password_hash,
    originalHash,
  );
  verify.close();

  // Two piped lines (username + password, no confirmation) are accepted for testing.
  const twoLineDir = makeTempDir('offclock-bootstrap-cli-two-');
  t.after(() => cleanupDir(twoLineDir));
  const twoLine = spawnSync(process.execPath, [script], {
    cwd: REPO_ROOT,
    env: { ...process.env, OFFCLOCK_DATA_DIR: twoLineDir },
    input: `solo\nSoloPassw0rd!\n`,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (twoLine.error) throw twoLine.error;
  assert.equal(twoLine.status, 0, twoLine.stderr);
  assert.match(twoLine.stdout, /Admin account created for "solo"/);

  // The script uses raw-mode hidden input for interactive TTY bootstrap.
  const source = readFileSync(script, 'utf8');
  assert.match(source, /setRawMode\(true\)/);
  assert.match(source, /hidden/);
});

test('web first-admin onboarding is local-loopback only, atomic, and signs in once', async (t) => {
  const dataDir = makeTempDir('offclock-web-bootstrap-');
  const running = await startTestApp(buildTestConfig({ dataDir }));
  let runningRef = running;
  t.after(async () => {
    await runningRef.app.close().catch(() => undefined);
    cleanupDir(dataDir);
  });

  // Local-only gate: loopback bind, peer, Host, and forwarding headers.
  assert.equal(
    localWebBootstrapAllowed({ listenHost: '127.0.0.1', remoteAddress: '127.0.0.1', hostHeader: '127.0.0.1:4317' }),
    true,
  );
  assert.equal(
    localWebBootstrapAllowed({ listenHost: '0.0.0.0', remoteAddress: '127.0.0.1', hostHeader: '127.0.0.1:4317' }),
    false,
  );
  assert.equal(
    localWebBootstrapAllowed({ listenHost: '127.0.0.1', remoteAddress: '203.0.113.7', hostHeader: '127.0.0.1:4317' }),
    false,
  );
  assert.equal(
    localWebBootstrapAllowed({ listenHost: '127.0.0.1', remoteAddress: '127.0.0.1', hostHeader: 'board.example' }),
    false,
  );
  assert.equal(
    localWebBootstrapAllowed({
      listenHost: '127.0.0.1',
      remoteAddress: '127.0.0.1',
      hostHeader: '127.0.0.1:4317',
      forwardedFor: '203.0.113.7',
    }),
    false,
  );
  assert.equal(
    localWebBootstrapAllowed({
      listenHost: '127.0.0.1',
      remoteAddress: '127.0.0.1',
      hostHeader: '127.0.0.1:4317',
      forwardedHost: 'board.example',
    }),
    false,
  );

  const before = await requestJson<{
    authenticated: boolean;
    hasAdmin: boolean;
    canBootstrapAdmin: boolean;
    registrationOpen: boolean;
  }>(running.url, 'GET', '/api/auth/session');
  assert.equal(before.status, 200);
  assert.deepEqual(before.data, {
    authenticated: false,
    hasAdmin: false,
    canBootstrapAdmin: true,
    registrationOpen: false,
  });

  // Self-registration cannot run before the first admin exists.
  const earlyRegister = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/register', {
    body: { username: 'early', password: 'EarlyPassw0rd!' },
  });
  assert.equal(earlyRegister.status, 409);
  assert.equal(earlyRegister.data.error.code, 'admin_setup_required');

  // Cross-origin and remotely forwarded bootstrap attempts are refused without creating an admin.
  const evilOrigin = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'evil', password: 'EvilPassw0rd!' },
    headers: { Origin: 'http://evil.example' },
  });
  assert.equal(evilOrigin.status, 403);
  const forwardedFor = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'remote', password: 'RemotePassw0rd!' },
    headers: { 'X-Forwarded-For': '203.0.113.7', Origin: running.url },
  });
  assert.equal(forwardedFor.status, 403);
  assert.equal(forwardedFor.data.error.code, 'bootstrap_local_only');
  const forwardedHost = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'remote-host', password: 'RemotePassw0rd!' },
    headers: { 'X-Forwarded-Host': 'board.example', Origin: running.url },
  });
  assert.equal(forwardedHost.status, 403);
  assert.equal(forwardedHost.data.error.code, 'bootstrap_local_only');
  const mismatch = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'mismatch', password: 'MismatchPassw0rd!', confirmPassword: 'DifferentPassw0rd!' },
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.data.error.code, 'validation_error');
  assert.equal(running.app.accounts.hasAdminAccount(), false);

  // Two concurrent local attempts race; exactly one creates the admin and signs in.
  const rootPassword = 'RootPassw0rd!';
  const otherPassword = 'OtherPassw0rd!';
  const attempts = await Promise.all([
    requestJson<{
      actor: { kind: string; id: string; name: string };
      capabilities: { admin: boolean };
      session: { id: string };
      member: { username: string; role: string; status: string };
    }>(running.url, 'POST', '/api/auth/bootstrap', { body: { username: 'root', password: rootPassword } }),
    requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/bootstrap', {
      body: { username: 'other', password: otherPassword },
    }),
  ]);
  assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), [201, 409]);
  const winner = attempts.find((attempt) => attempt.status === 201) as (typeof attempts)[number] & {
    data: {
      actor: { kind: string; id: string; name: string };
      capabilities: { admin: boolean };
      session: { id: string };
      member: { username: string; role: string; status: string };
    };
  };
  const loser = attempts.find((attempt) => attempt.status === 409) as { data: { error: { code: string } } };
  assert.equal(loser.data.error.code, 'admin_already_exists');
  assert.equal(winner.data.actor.kind, 'admin');
  assert.equal(winner.data.actor.id, 'admin');
  assert.equal(winner.data.capabilities.admin, true);
  assert.equal(winner.data.member.role, 'admin');
  assert.equal(winner.data.member.status, 'active');
  assert.match(winner.data.session.id, /^ses_/);
  const winnerPassword = winner.data.member.username === 'root' ? rootPassword : otherPassword;
  const loserPassword = winner.data.member.username === 'root' ? otherPassword : rootPassword;

  const bootstrapCookie = cookieHeaderFrom(winner);
  assert.match(bootstrapCookie, /^offclock_session=offclock_session_/);
  assert.match(bootstrapCookie, /HttpOnly/);
  assert.match(bootstrapCookie, /SameSite=Strict/);
  const bootstrapHeaders = authHeaders(cookiePair(bootstrapCookie), winner.data.session.id);
  const me = await requestJson<{ actor: { kind: string } }>(running.url, 'GET', '/api/me', { headers: bootstrapHeaders });
  assert.equal(me.status, 200);
  assert.equal(me.data.actor.kind, 'admin');

  const adminCount = running.app.store.get<{ count: number }>("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'");
  assert.equal(adminCount?.count, 1);
  const adminRow = running.app.store.get<{ username: string; password_hash: string }>(
    "SELECT username, password_hash FROM users WHERE role = 'admin'",
  );
  assert.equal(adminRow?.username, winner.data.member.username);
  assert.match(adminRow?.password_hash ?? '', /^scrypt\$/);
  assert.equal(verifyPasswordSync(winnerPassword, adminRow?.password_hash ?? ''), true);
  assert.equal(verifyPasswordSync(loserPassword, adminRow?.password_hash ?? ''), false);

  // The bootstrap is one-time: later attempts do not overwrite the admin or its password hash.
  const late = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'late', password: 'LatePassw0rd!' },
  });
  assert.equal(late.status, 409);
  assert.equal(late.data.error.code, 'admin_already_exists');
  const unchanged = running.app.store.get<{ password_hash: string }>(
    "SELECT password_hash FROM users WHERE role = 'admin'",
  );
  assert.equal(unchanged?.password_hash, adminRow?.password_hash);
  assert.equal((await login(running.url, winner.data.member.username, winnerPassword)).status, 200);
  assert.equal((await login(running.url, winner.data.member.username, loserPassword)).status, 401);

  const after = await requestJson<{
    authenticated: boolean;
    hasAdmin: boolean;
    canBootstrapAdmin: boolean;
    registrationOpen: boolean;
  }>(running.url, 'GET', '/api/auth/session');
  assert.deepEqual(after.data, {
    authenticated: false,
    hasAdmin: true,
    canBootstrapAdmin: false,
    registrationOpen: true,
  });
});

test('self-registration creates pending members that need admin approval or rejection before any access', async (t) => {
  const dataDir = makeTempDir('offclock-self-register-');
  const { running, store } = await startWithAdmin(dataDir);
  let runningRef = running;
  t.after(async () => {
    await runningRef.app.close().catch(() => undefined);
    store.close();
    cleanupDir(dataDir);
  });

  const adminLogin = await login(running.url, 'admin', ADMIN_PASSWORD);
  assert.equal(adminLogin.status, 200);
  const adminHeaders = authHeaders(cookiePair(cookieHeaderFrom(adminLogin)), adminLogin.data.session.id);

  const danaPassword = 'DanaPassw0rd!';
  const registered = await requestJson<{
    member: { id: string; username: string; role: string; status: string };
  }>(running.url, 'POST', '/api/auth/register', {
    body: { username: 'dana', password: danaPassword },
  });
  assert.equal(registered.status, 201);
  assert.equal(registered.data.member.username, 'dana');
  assert.equal(registered.data.member.role, 'member');
  assert.equal(registered.data.member.status, 'pending');
  assert.equal('invite' in registered.data, false);
  assert.equal(registered.headers.get('set-cookie'), null, 'registration must not sign the user in');
  assert.equal(registered.text.includes(danaPassword), false);
  assert.equal(registered.text.includes('password_hash'), false);
  const danaId = registered.data.member.id;
  const row = store.get<{ status: string; password_hash: string; actor_agent_id: string | null }>(
    'SELECT status, password_hash, actor_agent_id FROM users WHERE id = ?',
    danaId,
  );
  assert.equal(row?.status, 'pending');
  assert.match(row?.password_hash ?? '', /^scrypt\$/);
  assert.ok(row?.actor_agent_id);
  const linked = store.get<{ token_hash: string; role: string }>(
    'SELECT token_hash, role FROM agents WHERE id = ?',
    row?.actor_agent_id ?? '',
  );
  assert.equal(linked?.role, 'member');
  assert.match(linked?.token_hash ?? '', /^disabled:/);

  // Cross-origin registration and invalid/reserved/duplicate usernames are refused.
  const crossRegister = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/register', {
    body: { username: 'cross', password: 'CrossPassw0rd!' },
    headers: { Origin: 'http://evil.example' },
  });
  assert.equal(crossRegister.status, 403);
  const duplicate = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/register', {
    body: { username: 'DANA', password: 'OtherPassw0rd!' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.error.code, 'username_taken');
  const reserved = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/register', {
    body: { username: 'Admin', password: 'OtherPassw0rd!' },
  });
  assert.equal(reserved.status, 400);
  const elevate = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/register', {
    body: { username: 'eve', password: 'EvePassw0rd!', role: 'admin' },
  });
  assert.equal(elevate.status, 400);
  const registerMismatch = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/register', {
    body: { username: 'mismatch', password: 'MismatchPassw0rd!', confirmPassword: 'DifferentPassw0rd!' },
  });
  assert.equal(registerMismatch.status, 400);

  // Pending account cannot sign in, start a session, or be added to chat.
  assert.equal((await login(running.url, 'dana', danaPassword)).status, 401);
  assert.equal(store.get<{ count: number }>('SELECT COUNT(*) AS count FROM sessions')?.count, 1);
  const pendingChat = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/chat/conversations', {
    headers: adminHeaders,
    body: { kind: 'direct', members: [{ kind: 'member', userId: danaId }] },
  });
  assert.equal(pendingChat.status, 404);
  assert.equal(pendingChat.data.error.code, 'member_not_found');

  // Admin sees the pending account; active members do not.
  const adminMembers = await requestJson<{
    members: Array<{ id: string; username: string; status: string }>;
  }>(running.url, 'GET', '/api/members', { headers: adminHeaders });
  assert.equal(adminMembers.status, 200);
  assert.equal(adminMembers.data.members.some((member) => member.id === danaId && member.status === 'pending'), true);
  assert.equal(adminMembers.text.includes('password'), false);
  assert.equal(adminMembers.text.includes('offclock_invite_'), false);

  const aliceCreated = await requestJson<{ member: { id: string } }>(running.url, 'POST', '/api/members', {
    headers: adminHeaders,
    body: { username: 'alice', password: ALICE_PASSWORD },
  });
  assert.equal(aliceCreated.status, 201);
  const aliceLogin = await login(running.url, 'alice', ALICE_PASSWORD);
  const aliceHeaders = authHeaders(cookiePair(cookieHeaderFrom(aliceLogin)), aliceLogin.data.session.id);
  const aliceMembers = await requestJson<{ members: Array<{ id: string }> }>(running.url, 'GET', '/api/members', {
    headers: aliceHeaders,
  });
  assert.equal(aliceMembers.status, 200);
  assert.equal(aliceMembers.data.members.some((member) => member.id === danaId), false);

  // Only the admin can approve/reject.
  const aliceApprove = await requestJson<{ error: { code: string } }>(
    running.url,
    'POST',
    `/api/members/${encodeURIComponent(danaId)}/approve`,
    { headers: aliceHeaders },
  );
  assert.equal(aliceApprove.status, 403);
  const missingApprove = await requestJson<{ error: { code: string } }>(
    running.url,
    'POST',
    '/api/members/usr_missing/approve',
    { headers: adminHeaders },
  );
  assert.equal(missingApprove.status, 404);
  assert.equal(missingApprove.data.error.code, 'member_not_found');

  // Approve grants access and login; pending-only transitions reject repeats.
  const approved = await requestJson<{ member: { status: string; username: string } }>(
    running.url,
    'POST',
    `/api/members/${encodeURIComponent(danaId)}/approve`,
    { headers: adminHeaders },
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.data.member.status, 'active');
  assert.equal(approved.data.member.username, 'dana');
  const approveAgain = await requestJson<{ error: { code: string } }>(
    running.url,
    'POST',
    `/api/members/${encodeURIComponent(danaId)}/approve`,
    { headers: adminHeaders },
  );
  assert.equal(approveAgain.status, 409);
  assert.equal(approveAgain.data.error.code, 'invalid_member_status');
  const danaLogin = await login(running.url, 'dana', danaPassword);
  assert.equal(danaLogin.status, 200);
  assert.equal(danaLogin.data.actor.kind, 'member');
  assert.equal(danaLogin.data.capabilities.member, true);
  assert.equal(danaLogin.data.capabilities.admin, false);
  const aliceMembersAfter = await requestJson<{ members: Array<{ id: string }> }>(running.url, 'GET', '/api/members', {
    headers: aliceHeaders,
  });
  assert.equal(aliceMembersAfter.data.members.some((member) => member.id === danaId), true);

  // Reject denies access and cannot be flipped to active.
  const evanPassword = 'EvanPassw0rd!';
  const evan = await requestJson<{ member: { id: string; status: string } }>(running.url, 'POST', '/api/auth/register', {
    body: { username: 'evan', password: evanPassword },
  });
  assert.equal(evan.status, 201);
  assert.equal(evan.data.member.status, 'pending');
  const rejected = await requestJson<{ member: { status: string; username: string } }>(
    running.url,
    'POST',
    `/api/members/${encodeURIComponent(evan.data.member.id)}/reject`,
    { headers: adminHeaders },
  );
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.member.status, 'disabled');
  assert.equal((await login(running.url, 'evan', evanPassword)).status, 401);
  const approveRejected = await requestJson<{ error: { code: string } }>(
    running.url,
    'POST',
    `/api/members/${encodeURIComponent(evan.data.member.id)}/approve`,
    { headers: adminHeaders },
  );
  assert.equal(approveRejected.status, 409);
  assert.equal(approveRejected.data.error.code, 'invalid_member_status');

  // Pending/approved/rejected states survive a restart.
  await running.app.close();
  runningRef = await startTestApp(buildTestConfig({ dataDir }));
  const restartedDana = await login(runningRef.url, 'dana', danaPassword);
  assert.equal(restartedDana.status, 200);
  assert.equal((await login(runningRef.url, 'evan', evanPassword)).status, 401);
  const restartedAdmin = await login(runningRef.url, 'admin', ADMIN_PASSWORD);
  const restartedHeaders = authHeaders(cookiePair(cookieHeaderFrom(restartedAdmin)), restartedAdmin.data.session.id);
  const restartedMembers = await requestJson<{ members: Array<{ username: string; status: string }> }>(
    runningRef.url,
    'GET',
    '/api/members',
    { headers: restartedHeaders },
  );
  assert.equal(restartedMembers.data.members.find((member) => member.username === 'dana')?.status, 'active');
  assert.equal(restartedMembers.data.members.find((member) => member.username === 'evan')?.status, 'disabled');
});

test('legacy users CHECK constraint migrates to allow pending registrations while preserving accounts and sessions', async (t) => {
  const dataDir = makeTempDir('offclock-users-migration-');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'offclock.sqlite');
  const adminHash = await hashPassword(ADMIN_PASSWORD);
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'disabled')),
      actor_agent_id TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      password_updated_at TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      remember INTEGER NOT NULL DEFAULT 1 CHECK (remember IN (0, 1)),
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at TEXT,
      revoked_at TEXT
    );
  `);
  const nowText = '2026-01-01T00:00:00.000Z';
  raw.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, status, actor_agent_id, created_at, updated_at, password_updated_at)
     VALUES ('usr_seed_admin', 'admin', 'admin', ?, 'admin', 'active', NULL, ?, ?, ?)`,
  ).run(adminHash, nowText, nowText, nowText);
  raw.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, remember, created_at, expires_at, last_seen_at, revoked_at)
     VALUES ('ses_seed', 'usr_seed_admin', 'seed_session_hash', 1, ?, 4102444800000, ?, NULL)`,
  ).run(nowText, nowText);
  raw.close();

  const store = new BoardStore(dataDir);
  t.after(() => {
    store.close();
    cleanupDir(dataDir);
  });
  assert.equal(
    store.get<{ username: string }>("SELECT username FROM users WHERE id = 'usr_seed_admin'")?.username,
    'admin',
  );
  assert.equal(
    store.get<{ id: string }>("SELECT id FROM sessions WHERE id = 'ses_seed'")?.id,
    'ses_seed',
  );
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
  const usersSql = store.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'")?.sql ?? '';
  assert.match(usersSql, /'pending'/);

  const accounts = new AccountService(store);
  const registered = await accounts.registerMember({ username: 'migrated', password: 'MigratedPassw0rd!' });
  assert.equal(registered.member.status, 'pending');
  assert.equal(
    store.get<{ status: string }>("SELECT status FROM users WHERE username = 'migrated'")?.status,
    'pending',
  );
  assert.equal(verifyPasswordSync(ADMIN_PASSWORD, adminHash), true);
});
