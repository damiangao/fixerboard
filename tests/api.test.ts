import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { applyPatch } from 'diff';
import { loadConfig } from '../src/config.ts';
import {
  TEST_ADMIN_TOKEN,
  buildTestConfig,
  cleanupDir,
  makeTempDir,
  registerAgentHttp,
  requestJson,
  startTestApp,
} from './helpers.ts';
import type { RunningApp } from './helpers.ts';

test('HTTP auth, registration, token handling, setup, static serving, and inbox injection on agent operations', async (t) => {
  const baseDir = makeTempDir('offclock-api-auth-');
  const workspaceRoot = path.join(baseDir, 'workspace');
  const dataDir = path.join(baseDir, 'data');
  mkdirSync(workspaceRoot, { recursive: true });
  const config = buildTestConfig({ dataDir, workspaceRoot });
  const running = await startTestApp(config);
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });

  // Public minimal health.
  const publicHealth = await requestJson(running.url, 'GET', '/api/health');
  assert.equal(publicHealth.status, 200);
  assert.equal(publicHealth.data.ok, true);
  assert.equal('actor' in publicHealth.data, false);
  assert.equal('inbox' in publicHealth.data, false);
  assert.equal(publicHealth.headers.get('x-content-type-options'), 'nosniff');
  assert.match(publicHealth.headers.get('content-security-policy') ?? '', /default-src 'self'/);

  // Protected reads reject missing/invalid tokens and query-string tokens.
  for (const apiPath of ['/api/tasks', '/api/agents', '/api/messages', '/api/setup', '/api/events', '/api/context/state']) {
    const response = await requestJson(running.url, 'GET', apiPath);
    assert.equal(response.status, 401, `${apiPath} should require auth`);
    assert.equal((response.data.error as { code: string }).code, 'unauthorized');
  }
  const queryToken = await requestJson(running.url, 'GET', `/api/tasks?token=${encodeURIComponent(TEST_ADMIN_TOKEN)}`);
  assert.equal(queryToken.status, 401);
  const badToken = await requestJson(running.url, 'GET', '/api/tasks', { token: 'definitely-wrong' });
  assert.equal(badToken.status, 401);
  const badHealthToken = await requestJson(running.url, 'GET', '/api/health', { token: 'definitely-wrong' });
  assert.equal(badHealthToken.status, 401);

  const adminMe = await requestJson<{ actor: { kind: string; name: string }; capabilities: { admin: boolean; contextEnabled: boolean } }>(
    running.url,
    'GET',
    '/api/me',
    { token: TEST_ADMIN_TOKEN },
  );
  assert.equal(adminMe.status, 200);
  assert.equal(adminMe.data.actor.kind, 'admin');
  assert.equal(adminMe.data.capabilities.admin, true);
  assert.equal(adminMe.data.capabilities.contextEnabled, true);
  assert.equal('inbox' in adminMe.data, false, 'admin responses do not have an agent inbox');
  assert.equal(adminMe.text.includes(TEST_ADMIN_TOKEN), false);

  // Register creates a server-generated token; duplicate name returns 409 and never the existing token.
  const registered = await requestJson<{ agent: { id: string; name: string; token?: string }; token: string }>(
    running.url,
    'POST',
    '/api/agents/register',
    { token: TEST_ADMIN_TOKEN, body: { name: 'researcher', role: 'analyst' } },
  );
  assert.equal(registered.status, 201);
  const agent = registered.data.agent;
  const aliceToken = registered.data.token;
  assert.ok(aliceToken.startsWith('offclock_agent_'));
  assert.equal('token' in agent, false);
  assert.equal('inbox' in registered.data, false, 'registration is admin-only and carries no inbox');
  assert.equal(registered.text.includes(TEST_ADMIN_TOKEN), false);
  const duplicate = await requestJson(running.url, 'POST', '/api/agents/register', {
    token: TEST_ADMIN_TOKEN,
    body: { name: 'RESEARCHER' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal((duplicate.data.error as { code: string }).code, 'agent_name_taken');
  assert.equal(duplicate.text.includes(aliceToken), false);
  assert.equal(duplicate.text.includes('"token"'), false);

  // Agents cannot register other agents; the error still carries their inbox summary.
  const agentRegisterAttempt = await requestJson<{ error: { code: string }; inbox: { pendingCount: number } }>(
    running.url,
    'POST',
    '/api/agents/register',
    { token: aliceToken, body: { name: 'escalated' } },
  );
  assert.equal(agentRegisterAttempt.status, 403);
  assert.equal(agentRegisterAttempt.data.error.code, 'forbidden');
  assert.equal(agentRegisterAttempt.data.inbox.pendingCount, 0);

  // Rotating invalidates the old token immediately and returns only the new token once.
  const rotated = await requestJson<{ agent: { id: string }; token: string }>(
    running.url,
    'POST',
    `/api/agents/${encodeURIComponent(agent.id)}/rotate-token`,
    { token: TEST_ADMIN_TOKEN, body: {} },
  );
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.data.token, aliceToken);
  assert.equal((await requestJson(running.url, 'GET', '/api/me', { token: aliceToken })).status, 401);
  const agentToken = rotated.data.token;
  assert.equal((await requestJson(running.url, 'GET', '/api/me', { token: agentToken })).status, 200);

  // Send a message to agent 1.
  const sent = await requestJson<{ message: { id: string; status: string } }>(running.url, 'POST', '/api/messages', {
    token: TEST_ADMIN_TOKEN,
    body: { toAgentId: agent.id, subject: 'Hello agent', body: 'Please process this' },
  });
  assert.equal(sent.status, 201);
  assert.equal(sent.data.message.status, 'pending');

  // Every authenticated agent operation carries pending inbox summary + unread count, including errors and health.
  const agentHealth = await requestJson<{ actor: { kind: string }; inbox: { unreadCount: number; pendingCount: number; pending: Array<{ id: string }> } }>(
    running.url,
    'GET',
    '/api/health',
    { token: agentToken },
  );
  assert.equal(agentHealth.status, 200);
  assert.equal(agentHealth.data.actor.kind, 'agent');
  assert.equal(agentHealth.data.inbox.unreadCount, 1);
  assert.equal(agentHealth.data.inbox.pendingCount, 1);
  assert.equal(agentHealth.data.inbox.pending[0]?.id, sent.data.message.id);

  const agentTasks = await requestJson<{ tasks: unknown[]; inbox: { pendingCount: number } }>(running.url, 'GET', '/api/tasks', { token: agentToken });
  assert.equal(agentTasks.status, 200);
  assert.equal(agentTasks.data.inbox.pendingCount, 1);

  const missingTask = await requestJson<{ error: { code: string }; inbox: { pendingCount: number } }>(
    running.url,
    'GET',
    '/api/tasks/tsk_missing',
    { token: agentToken },
  );
  assert.equal(missingTask.status, 404);
  assert.equal(missingTask.data.error.code, 'task_not_found');
  assert.equal(missingTask.data.inbox.pendingCount, 1, 'authenticated error responses also carry pending mail');

  const claimMissing = await requestJson<{ error: { code: string }; inbox: { pendingCount: number } }>(
    running.url,
    'POST',
    '/api/tasks/tsk_missing/claim',
    { token: agentToken, body: {} },
  );
  assert.equal(claimMissing.status, 404);
  assert.equal(claimMissing.data.inbox.pendingCount, 1);

  const agentMe = await requestJson<{ actor: { id: string; name: string; role: string }; inbox: { pendingCount: number } }>(
    running.url,
    'GET',
    '/api/me',
    { token: agentToken },
  );
  assert.equal(agentMe.data.actor.name, 'researcher');
  assert.equal(agentMe.data.inbox.pendingCount, 1);

  const inboxList = await requestJson<{ messages: Array<{ id: string; status: string }>; inbox: { pendingCount: number } }>(
    running.url,
    'GET',
    '/api/messages?box=inbox',
    { token: agentToken },
  );
  assert.equal(inboxList.data.messages.length, 1);
  assert.equal(inboxList.data.inbox.pendingCount, 1);

  // Reading does not acknowledge; the response still reports it pending.
  const readMessage = await requestJson<{ message: { id: string; status: string; ackedAt: string | null }; inbox: { pendingCount: number } }>(
    running.url,
    'GET',
    `/api/messages/${encodeURIComponent(sent.data.message.id)}`,
    { token: agentToken },
  );
  assert.equal(readMessage.status, 200);
  assert.equal(readMessage.data.message.status, 'pending');
  assert.equal(readMessage.data.message.ackedAt, null);
  assert.equal(readMessage.data.inbox.pendingCount, 1);
  const stillPending = await requestJson<{ inbox: { pendingCount: number } }>(running.url, 'GET', '/api/me', { token: agentToken });
  assert.equal(stillPending.data.inbox.pendingCount, 1);

  const acked = await requestJson<{ message: { status: string; ackedBy: { agentId: string } }; alreadyAcked: boolean; inbox: { pendingCount: number } }>(
    running.url,
    'POST',
    `/api/messages/${encodeURIComponent(sent.data.message.id)}/ack`,
    { token: agentToken, body: {} },
  );
  assert.equal(acked.status, 200);
  assert.equal(acked.data.message.status, 'acked');
  assert.equal(acked.data.message.ackedBy.agentId, agent.id);
  assert.equal(acked.data.alreadyAcked, false);
  assert.equal(acked.data.inbox.pendingCount, 0);

  // Setup is admin-only and contains no secrets.
  const agentSetup = await requestJson<{ error: { code: string }; inbox: { pendingCount: number } }>(running.url, 'GET', '/api/setup', { token: agentToken });
  assert.equal(agentSetup.status, 403);
  assert.equal(agentSetup.data.inbox.pendingCount, 0);
  const adminSetup = await requestJson<{
    boardUrl: string;
    contextEnabled: boolean;
    workspaceRoot: string;
    mcpServerPath: string;
    installDryRunCommand: string;
    limits: { leaseSeconds: { min: number; max: number; default: number }; longPollMaxSeconds: number; contextMaxBytes: number };
  }>(running.url, 'GET', '/api/setup', { token: TEST_ADMIN_TOKEN });
  assert.equal(adminSetup.status, 200);
  assert.equal(adminSetup.data.contextEnabled, true);
  assert.equal(adminSetup.data.workspaceRoot, realpathSync(workspaceRoot));
  assert.match(adminSetup.data.mcpServerPath, /src[\\/]mcp-server\.ts$/);
  assert.match(adminSetup.data.installDryRunCommand, /install-skill\.mjs --dry-run/);
  assert.equal(adminSetup.data.limits.longPollMaxSeconds, 25);
  assert.equal(adminSetup.data.limits.leaseSeconds.min, 5);
  assert.equal(adminSetup.data.limits.leaseSeconds.max, 3600);
  assert.equal(adminSetup.text.includes(TEST_ADMIN_TOKEN), false);
  assert.equal(adminSetup.text.includes(agentToken), false);

  // Static UI and API errors.
  const index = await fetch(`${running.url}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type') ?? '', /text\/html/);
  const indexText = await index.text();
  assert.match(indexText, /offclock/);
  assert.equal(indexText.includes(TEST_ADMIN_TOKEN), false);
  assert.equal((await fetch(`${running.url}/app.js`)).status, 200);
  assert.equal((await fetch(`${running.url}/task-pagination.js`)).status, 200);
  assert.equal((await fetch(`${running.url}/styles.css`)).status, 200);
  assert.equal((await fetch(`${running.url}/..%2Fpackage.json`)).status, 404);
  assert.equal((await requestJson(running.url, 'GET', '/api/nope', { token: TEST_ADMIN_TOKEN })).status, 404);
  const methodNotAllowed = await requestJson(running.url, 'DELETE', '/api/tasks', { token: TEST_ADMIN_TOKEN });
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get('allow'), 'GET, POST');
  const malformed = await fetch(`${running.url}/api/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(malformed.status, 400);
  assert.equal(((await malformed.json()) as { error: { code: string } }).error.code, 'invalid_json');
});

test('HTTP task workflow: idempotent creates, atomic concurrent claims, strict review/done gates, and validation errors', async (t) => {
  const baseDir = makeTempDir('offclock-api-tasks-');
  const config = buildTestConfig({ dataDir: path.join(baseDir, 'data') });
  const running = await startTestApp(config);
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const alice = await registerAgentHttp(running.url, TEST_ADMIN_TOKEN, 'alice');
  const bob = await registerAgentHttp(running.url, TEST_ADMIN_TOKEN, 'bob');

  // Idempotent create.
  const createGoal = () =>
    requestJson<{ task: { id: string; status: string; kind: string }; replayed: boolean }>(running.url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      body: { kind: 'goal', title: 'HTTP Goal', description: 'Deliver via HTTP' },
      headers: { 'Idempotency-Key': 'http-goal-1' },
    });
  const firstCreate = await createGoal();
  assert.equal(firstCreate.status, 201);
  assert.equal(firstCreate.data.replayed, false);
  assert.equal(firstCreate.data.task.kind, 'goal');
  assert.equal(firstCreate.data.task.status, 'open');
  const replayCreate = await createGoal();
  assert.equal(replayCreate.status, 200);
  assert.equal(replayCreate.data.replayed, true);
  assert.equal(replayCreate.data.task.id, firstCreate.data.task.id);
  assert.equal(replayCreate.headers.get('idempotency-replayed'), 'true');
  const conflictCreate = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'goal', title: 'Different title' },
    headers: { 'Idempotency-Key': 'http-goal-1' },
  });
  assert.equal(conflictCreate.status, 409);
  assert.equal(conflictCreate.data.error.code, 'idempotency_conflict');
  const listAfterCreate = await requestJson<{ tasks: Array<{ id: string }>; count: number }>(running.url, 'GET', '/api/tasks', { token: TEST_ADMIN_TOKEN });
  assert.equal(listAfterCreate.data.count, 1);

  // Atomic claim race: exactly one 200 and one 409 task_already_claimed.
  const raceTask = (
    await requestJson<{ task: { id: string } }>(running.url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      body: { kind: 'goal', title: 'Race to claim' },
    })
  ).data.task;
  const [claimA, claimB] = await Promise.all([
    requestJson<{ task: { assignee: { id: string } }; lease: { token: string; generation: number } }>(
      running.url,
      'POST',
      `/api/tasks/${encodeURIComponent(raceTask.id)}/claim`,
      { token: alice.token, body: { leaseSeconds: 60 } },
    ),
    requestJson<{ task: { assignee: { id: string } }; lease: { token: string; generation: number } }>(
      running.url,
      'POST',
      `/api/tasks/${encodeURIComponent(raceTask.id)}/claim`,
      { token: bob.token, body: { leaseSeconds: 60 } },
    ),
  ]);
  const statuses = [claimA.status, claimB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);
  const winner = claimA.status === 200 ? { ...claimA, actor: alice } : { ...claimB, actor: bob };
  const loser = claimA.status === 409 ? claimA : claimB;
  assert.equal((loser.data as unknown as { error?: { code: string } }).error?.code, 'task_already_claimed');
  assert.match(winner.data.lease.token, /^offclock_lease_/);
  assert.equal(winner.data.lease.generation, 1);
  assert.equal(winner.data.task.assignee.id, winner.actor.id);
  assert.equal(JSON.stringify(winner.data.task).includes(winner.data.lease.token), false, 'claim response task must not echo lease token outside lease');

  const wrongActorProgress = await requestJson(running.url, 'POST', `/api/tasks/${encodeURIComponent(raceTask.id)}/progress`, {
    token: (winner.actor.id === alice.id ? bob : alice).token,
    body: { leaseToken: winner.data.lease.token, message: 'steal' },
  });
  assert.equal(wrongActorProgress.status, 403);

  // Full workflow with child + dependency gates.
  const goal = (
    await requestJson<{ task: { id: string } }>(running.url, 'POST', '/api/tasks', {
      token: alice.token,
      body: { kind: 'goal', title: 'Gated goal' },
    })
  ).data.task;
  const goalClaim = await requestJson<{ lease: { token: string } }>(running.url, 'POST', `/api/tasks/${encodeURIComponent(goal.id)}/claim`, {
    token: alice.token,
    body: {},
  });
  assert.equal(goalClaim.status, 200);
  const goalLease = goalClaim.data.lease.token;

  const child = (
    await requestJson<{ task: { id: string } }>(running.url, 'POST', '/api/tasks', {
      token: alice.token,
      body: { kind: 'task', title: 'Child step', parentId: goal.id },
    })
  ).data.task;
  const dependency = (
    await requestJson<{ task: { id: string } }>(running.url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      body: { kind: 'task', title: 'Prerequisite step' },
    })
  ).data.task;
  const addDep = await requestJson(running.url, 'POST', `/api/tasks/${encodeURIComponent(goal.id)}/dependencies`, {
    token: alice.token,
    body: { dependsOn: [dependency.id] },
  });
  assert.equal(addDep.status, 200);

  const prematureReview = await requestJson<{
    error: { code: string; details: { children: Array<{ id: string }>; dependencies: Array<{ id: string }> } };
    inbox: { pendingCount: number };
  }>(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(goal.id)}`, {
    token: alice.token,
    body: { leaseToken: goalLease, status: 'review' },
  });
  assert.equal(prematureReview.status, 409);
  assert.equal(prematureReview.data.error.code, 'completion_blocked');
  assert.equal(prematureReview.data.error.details.children[0]?.id, child.id);
  assert.equal(prematureReview.data.error.details.dependencies[0]?.id, dependency.id);
  assert.ok('inbox' in prematureReview.data);

  // Dependency: claim, review, admin done.
  const depClaim = await requestJson<{ lease: { token: string } }>(running.url, 'POST', `/api/tasks/${encodeURIComponent(dependency.id)}/claim`, {
    token: bob.token,
    body: {},
  });
  assert.equal(depClaim.status, 200);
  const depReview = await requestJson(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(dependency.id)}`, {
    token: bob.token,
    body: { leaseToken: depClaim.data.lease.token, status: 'review', note: 'Ready' },
  });
  assert.equal(depReview.status, 200);
  const depDone = await requestJson<{ task: { status: string } }>(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(dependency.id)}`, {
    token: TEST_ADMIN_TOKEN,
    body: { status: 'done' },
  });
  assert.equal(depDone.data.task.status, 'done');

  // Child: claim, review, admin done.
  const childClaim = await requestJson<{ lease: { token: string } }>(running.url, 'POST', `/api/tasks/${encodeURIComponent(child.id)}/claim`, {
    token: alice.token,
    body: {},
  });
  assert.equal(childClaim.status, 200);
  assert.equal(
    (
      await requestJson(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(child.id)}`, {
        token: alice.token,
        body: { leaseToken: childClaim.data.lease.token, status: 'review' },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await requestJson(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(child.id)}`, {
        token: TEST_ADMIN_TOKEN,
        body: { status: 'done' },
      })
    ).status,
    200,
  );

  // Parent review now passes. Agent cannot mark done; admin can only from review.
  const reviewGoal = await requestJson<{ task: { status: string; progress: number } }>(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(goal.id)}`, {
    token: alice.token,
    body: { leaseToken: goalLease, status: 'review' },
  });
  assert.equal(reviewGoal.status, 200);
  assert.equal(reviewGoal.data.task.status, 'review');
  assert.equal(reviewGoal.data.task.progress, 100);
  const agentDoneAttempt = await requestJson(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(goal.id)}`, {
    token: alice.token,
    body: { status: 'done' },
  });
  assert.equal(agentDoneAttempt.status, 403);
  const adminDone = await requestJson<{ task: { status: string; completedByName: string } }>(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(goal.id)}`, {
    token: TEST_ADMIN_TOKEN,
    body: { status: 'done' },
  });
  assert.equal(adminDone.status, 200);
  assert.equal(adminDone.data.task.status, 'done');
  assert.equal(adminDone.data.task.completedByName, 'admin');
  const terminalAttempt = await requestJson<{ error: { code: string }; inbox: { pendingCount: number } }>(running.url, 'PATCH', `/api/tasks/${encodeURIComponent(goal.id)}`, {
    token: TEST_ADMIN_TOKEN,
    body: { progress: 10 },
  });
  assert.equal(terminalAttempt.status, 409);
  assert.equal(terminalAttempt.data.error.code, 'terminal_task');

  const detail = await requestJson<{ task: { status: string; children: Array<{ id: string; status: string }>; dependencies: Array<{ id: string; status: string }>; blockers: { children: unknown[]; dependencies: unknown[] }; completionReady: boolean } }>(
    running.url,
    'GET',
    `/api/tasks/${encodeURIComponent(goal.id)}`,
    { token: TEST_ADMIN_TOKEN },
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.data.task.status, 'done');
  assert.equal(detail.data.task.children[0]?.id, child.id);
  assert.equal(detail.data.task.children[0]?.status, 'done');
  assert.equal(detail.data.task.dependencies[0]?.id, dependency.id);
  assert.equal(detail.data.task.dependencies[0]?.status, 'done');
  assert.equal(detail.data.task.completionReady, true);
  assert.deepEqual(detail.data.task.blockers, { children: [], dependencies: [] });

  // Validation + payload bounds + method errors.
  const boundFailure = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'goal', title: 'x'.repeat(201) },
  });
  assert.equal(boundFailure.status, 400);
  assert.equal(boundFailure.data.error.code, 'validation_error');
  const tooLarge = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'goal', title: 'huge', description: 'x'.repeat(1_100_000) },
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.data.error.code, 'payload_too_large');
  const idempotencyBad = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'goal', title: 'bad key' },
    headers: { 'Idempotency-Key': 'not a valid key!' },
  });
  assert.equal(idempotencyBad.status, 400);
});

test('HTTP check-in long-poll heartbeat, unread independence, and message idempotency', async (t) => {
  const baseDir = makeTempDir('offclock-api-checkin-');
  const config = buildTestConfig({ dataDir: path.join(baseDir, 'data') });
  const running = await startTestApp(config);
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const waiter = await registerAgentHttp(running.url, TEST_ADMIN_TOKEN, 'waiter');

  const firstCheck = await requestJson<{
    agent: { id: string; lastSeenAt: string | null };
    inbox: { pendingCount: number; unreadCount: number; pending: unknown[] };
    events: Array<{ id: number; type: string }>;
    nextCursor: number;
    hasMore: boolean;
    tasks: { assigned: unknown[]; available: unknown[] };
    waitedMs: number;
  }>(running.url, 'POST', '/api/check-in', { token: waiter.token, body: { cursor: 0, waitSeconds: 0 } });
  assert.equal(firstCheck.status, 200);
  assert.equal(firstCheck.data.inbox.pendingCount, 0);
  assert.equal(firstCheck.data.hasMore, false);
  assert.ok(firstCheck.data.events.length >= 1);
  assert.ok(firstCheck.data.agent.lastSeenAt);
  assert.equal(firstCheck.data.waitedMs, 0);
  const cursor = firstCheck.data.nextCursor;

  // Long-poll wakes when mail arrives while waiting.
  const started = Date.now();
  const waitingFetch = requestJson<typeof firstCheck.data>(running.url, 'POST', '/api/check-in', {
    token: waiter.token,
    body: { cursor, waitSeconds: 1.2, limit: 50 },
  });
  setTimeout(async () => {
    await requestJson(running.url, 'POST', '/api/messages', {
      token: TEST_ADMIN_TOKEN,
      body: { toAgentId: waiter.id, subject: 'Wake up', body: 'New task available' },
      headers: { 'Idempotency-Key': 'http-mail-wake-1' },
    });
  }, 90);
  const woken = await waitingFetch;
  const elapsed = Date.now() - started;
  assert.equal(woken.status, 200);
  assert.ok(elapsed >= 70, `returned too early: ${elapsed}ms`);
  assert.ok(elapsed < 850, `long-poll took too long: ${elapsed}ms`);
  assert.equal(woken.data.inbox.pendingCount, 1);
  assert.equal(woken.data.inbox.unreadCount, 1);
  assert.equal(woken.data.inbox.pending.length, 1);
  assert.ok(woken.data.events.some((event) => event.type === 'message.sent'));
  assert.ok(woken.data.nextCursor > cursor);
  assert.ok(woken.data.waitedMs >= 50);

  // Existing unread mail is returned immediately, not held for the long-poll timeout.
  const startedImmediate = Date.now();
  const immediate = await requestJson<typeof firstCheck.data>(running.url, 'POST', '/api/check-in', {
    token: waiter.token,
    body: { cursor: woken.data.nextCursor, waitSeconds: 1.0 },
  });
  assert.equal(immediate.status, 200);
  assert.equal(immediate.data.inbox.pendingCount, 1);
  assert.equal(immediate.data.waitedMs, 0);
  assert.ok(Date.now() - startedImmediate < 500);

  // Cursor advances independently of unread state: with no new events, unread stays until ack.
  const latest = await requestJson<{ events: unknown[]; nextCursor: number; hasMore: boolean }>(running.url, 'GET', '/api/events?limit=200', {
    token: waiter.token,
  });
  assert.equal(latest.status, 200);
  const caughtUp = await requestJson<typeof firstCheck.data>(running.url, 'POST', '/api/check-in', {
    token: waiter.token,
    body: { cursor: latest.data.nextCursor, waitSeconds: 0 },
  });
  assert.equal(caughtUp.data.events.length, 0);
  assert.equal(caughtUp.data.inbox.pendingCount, 1, 'cursor catch-up must not acknowledge mail');

  // Admin can inspect but cannot check in as an agent; heartbeat made the agent online.
  const adminCheckIn = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/check-in', {
    token: TEST_ADMIN_TOKEN,
    body: {},
  });
  assert.equal(adminCheckIn.status, 403);
  const agents = await requestJson<{ agents: Array<{ id: string; online: boolean; lastSeenAt: string | null }> }>(running.url, 'GET', '/api/agents', {
    token: TEST_ADMIN_TOKEN,
  });
  const waiterPublic = agents.data.agents.find((agent) => agent.id === waiter.id);
  assert.equal(waiterPublic?.online, true);
  assert.ok(waiterPublic?.lastSeenAt);
  assert.equal((await requestJson(running.url, 'GET', '/api/check-in', { token: waiter.token })).status, 405);

  // Message send idempotency via HTTP headers.
  const sendPayload = { toAgentId: waiter.id, subject: 'Duplicate-safe', body: 'Once' };
  const sendOnce = await requestJson<{ message: { id: string }; replayed: boolean }>(running.url, 'POST', '/api/messages', {
    token: TEST_ADMIN_TOKEN,
    body: sendPayload,
    headers: { 'Idempotency-Key': 'http-mail-dup-1' },
  });
  assert.equal(sendOnce.status, 201);
  const sendTwice = await requestJson<{ message: { id: string }; replayed: boolean }>(running.url, 'POST', '/api/messages', {
    token: TEST_ADMIN_TOKEN,
    body: sendPayload,
    headers: { 'Idempotency-Key': 'http-mail-dup-1' },
  });
  assert.equal(sendTwice.status, 200);
  assert.equal(sendTwice.data.replayed, true);
  assert.equal(sendTwice.data.message.id, sendOnce.data.message.id);
  const inboxAfter = await requestJson<{ inbox: { pendingCount: number } }>(running.url, 'GET', '/api/me', { token: waiter.token });
  assert.equal(inboxAfter.data.inbox.pendingCount, 2, 'replayed send must not create a second pending message');
});

test('HTTP context sync, auth/error mapping, disabled mode, and persistence across restart', async (t) => {
  const baseDir = makeTempDir('offclock-api-restart-');
  const workspaceRoot = path.join(baseDir, 'workspace');
  const dataDir = path.join(baseDir, 'data');
  mkdirSync(workspaceRoot, { recursive: true });
  const config = buildTestConfig({ dataDir, workspaceRoot });
  const notesPath = path.join(workspaceRoot, 'notes.txt');
  writeFileSync(notesPath, 'v1 content\nline two\n');

  const first = await startTestApp(config);
  let firstClosed = false;
  t.after(async () => {
    if (!firstClosed) await first.app.close();
    cleanupDir(baseDir);
  });
  const adminToken = TEST_ADMIN_TOKEN;
  const agent = await registerAgentHttp(first.url, adminToken, 'context-agent');
  const actorId = agent.id;

  const initialRead = await requestJson<{
    status: string;
    content: string;
    hash: string;
    needsAck: boolean;
    acknowledgement: { kind: string; path: string; hash: string };
    inbox: { pendingCount: number };
  }>(first.url, 'POST', '/api/context/read', { token: agent.token, body: { path: 'notes.txt' } });
  assert.equal(initialRead.status, 200);
  assert.equal(initialRead.data.status, 'full');
  assert.equal(initialRead.data.content, 'v1 content\nline two\n');
  assert.equal(initialRead.data.needsAck, true);
  assert.equal(initialRead.data.acknowledgement.kind, 'content');
  assert.equal(initialRead.data.inbox.pendingCount, 0);
  const v1Hash = initialRead.data.hash;

  const firstAck = await requestJson<{ acked: boolean; version: number; hash: string; inbox: unknown }>(
    first.url,
    'POST',
    '/api/context/ack',
    { token: agent.token, body: { path: 'notes.txt', hash: v1Hash } },
  );
  assert.equal(firstAck.status, 200);
  assert.equal(firstAck.data.version, 1);
  assert.equal(firstAck.data.acked, true);
  assert.ok('inbox' in firstAck.data);

  const unchanged = await requestJson<{ status: string; content?: string; needsAck: boolean }>(first.url, 'POST', '/api/context/read', {
    token: agent.token,
    body: { path: 'notes.txt' },
  });
  assert.equal(unchanged.data.status, 'unchanged');
  assert.equal(unchanged.data.content, undefined);
  assert.equal(unchanged.data.needsAck, false);

  // Changed file returns diff against acknowledged snapshot and reconstructs target.
  writeFileSync(notesPath, 'v1 content\nline two changed\nline three\n');
  const changed = await requestJson<{ status: string; diff: string; hash: string; baseVersion: number }>(
    first.url,
    'POST',
    '/api/context/read',
    { token: agent.token, body: { path: 'notes.txt' } },
  );
  assert.equal(changed.status, 200);
  assert.equal(changed.data.status, 'changed');
  assert.equal(changed.data.baseVersion, 1);
  assert.equal(applyPatch('v1 content\nline two\n', changed.data.diff), 'v1 content\nline two changed\nline three\n');
  const v2Ack = await requestJson<{ version: number }>(first.url, 'POST', '/api/context/ack', {
    token: agent.token,
    body: { path: 'notes.txt', hash: changed.data.hash },
  });
  assert.equal(v2Ack.data.version, 2);

  // Stale hash over HTTP returns 409 with structured error and inbox.
  const staleHttp = await requestJson<{ error: { code: string }; inbox: { pendingCount: number } }>(first.url, 'POST', '/api/context/ack', {
    token: agent.token,
    body: { path: 'notes.txt', hash: v1Hash },
  });
  assert.equal(staleHttp.status, 409);
  assert.equal(staleHttp.data.error.code, 'stale_delivery');
  assert.ok('inbox' in staleHttp.data);

  // Paths and roles are protected over HTTP.
  writeFileSync(path.join(workspaceRoot, '.env'), 'SECRET=1');
  const blockedEnv = await requestJson<{ error: { code: string }; inbox: unknown }>(first.url, 'POST', '/api/context/read', {
    token: agent.token,
    body: { path: '.env' },
  });
  assert.equal(blockedEnv.status, 403);
  assert.equal(blockedEnv.data.error.code, 'path_not_allowed');
  assert.equal(blockedEnv.text.includes('SECRET=1'), false);
  assert.ok('inbox' in blockedEnv.data);
  const adminRead = await requestJson<{ error: { code: string } }>(first.url, 'POST', '/api/context/read', {
    token: adminToken,
    body: { path: 'notes.txt' },
  });
  assert.equal(adminRead.status, 403);
  const agentState = await requestJson<{ agentId: string; states: Array<{ path: string; acknowledgedVersion: number; snapshotCount: number }>; inbox: unknown }>(
    first.url,
    'GET',
    '/api/context/state',
    { token: agent.token },
  );
  assert.equal(agentState.status, 200);
  assert.equal(agentState.data.agentId, actorId);
  assert.equal(agentState.data.states[0]?.acknowledgedVersion, 2);
  assert.equal(agentState.data.states[0]?.snapshotCount, 2);
  assert.ok('inbox' in agentState.data);
  const adminState = await requestJson<{ states: unknown[] }>(first.url, 'GET', `/api/context/state?agentId=${encodeURIComponent(actorId)}`, {
    token: adminToken,
  });
  assert.equal(adminState.status, 200);
  assert.equal(adminState.data.states.length, 1);
  const adminStateMissing = await requestJson<{ error: { code: string } }>(first.url, 'GET', '/api/context/state', { token: adminToken });
  assert.equal(adminStateMissing.status, 400);

  // Prepare durable state for restart: task + lease + unacked mail + context snapshot.
  const task = (
    await requestJson<{ task: { id: string } }>(first.url, 'POST', '/api/tasks', {
      token: adminToken,
      body: { kind: 'goal', title: 'Survives restart' },
    })
  ).data.task;
  const claim = await requestJson<{ lease: { token: string; generation: number } }>(
    first.url,
    'POST',
    `/api/tasks/${encodeURIComponent(task.id)}/claim`,
    { token: agent.token, body: { leaseSeconds: 600 } },
  );
  assert.equal(claim.status, 200);
  const mail = await requestJson<{ message: { id: string } }>(first.url, 'POST', '/api/messages', {
    token: adminToken,
    body: { toAgentId: actorId, subject: 'Unacked across restart', body: 'Still pending', taskId: task.id },
  });
  assert.equal(mail.status, 201);

  await first.app.close();
  firstClosed = true;

  // Restart on the same data dir and workspace root.
  const second = await startTestApp(config);
  try {
    const health = await requestJson<{ ok: boolean }>(second.url, 'GET', '/api/health', { token: agent.token });
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    const me = await requestJson<{ actor: { id: string }; inbox: { pendingCount: number; pending: Array<{ id: string }> } }>(
      second.url,
      'GET',
      '/api/me',
      { token: agent.token },
    );
    assert.equal(me.status, 200);
    assert.equal(me.data.actor.id, actorId);
    assert.equal(me.data.inbox.pendingCount, 1);
    assert.equal(me.data.inbox.pending[0]?.id, mail.data.message.id);

    const detail = await requestJson<{ task: { status: string; assignee: { id: string }; leaseActive: boolean; leaseGeneration: number; progressLog: unknown[]; messages: Array<{ id: string }> } }>(
      second.url,
      'GET',
      `/api/tasks/${encodeURIComponent(task.id)}`,
      { token: agent.token },
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.data.task.status, 'in_progress');
    assert.equal(detail.data.task.assignee.id, actorId);
    assert.equal(detail.data.task.leaseActive, true);
    assert.equal(detail.data.task.leaseGeneration, 1);
    assert.equal(detail.data.task.messages[0]?.id, mail.data.message.id);

    // The lease token survived restart and still authorizes progress.
    const progress = await requestJson<{ task: { progress: number; progressLog: Array<{ message: string }> }; inbox: unknown }>(
      second.url,
      'POST',
      `/api/tasks/${encodeURIComponent(task.id)}/progress`,
      { token: agent.token, body: { leaseToken: claim.data.lease.token, message: 'After restart', progress: 55 } },
    );
    assert.equal(progress.status, 200);
    assert.equal(progress.data.task.progress, 55);
    assert.equal(progress.data.task.progressLog.at(-1)?.message, 'After restart');
    const staleLease = await requestJson<{ error: { code: string } }>(second.url, 'POST', `/api/tasks/${encodeURIComponent(task.id)}/renew`, {
      token: agent.token,
      body: { leaseToken: 'old-or-wrong-token' },
    });
    assert.equal(staleLease.status, 409);
    assert.equal(staleLease.data.error.code, 'stale_lease');

    // Context state and snapshots also survived restart.
    const postRestartRead = await requestJson<{ status: string; hash: string; needsAck: boolean }>(second.url, 'POST', '/api/context/read', {
      token: agent.token,
      body: { path: 'notes.txt' },
    });
    assert.equal(postRestartRead.status, 200);
    assert.equal(postRestartRead.data.status, 'unchanged');
    assert.equal(postRestartRead.data.needsAck, false);
    const postRestartState = await requestJson<{ states: Array<{ acknowledgedVersion: number; snapshotCount: number; acknowledgedHash: string }> }>(
      second.url,
      'GET',
      '/api/context/state',
      { token: agent.token },
    );
    assert.equal(postRestartState.data.states[0]?.acknowledgedVersion, 2);
    assert.equal(postRestartState.data.states[0]?.snapshotCount, 2);
    assert.equal(postRestartState.data.states[0]?.acknowledgedHash, changed.data.hash);
  } finally {
    await second.app.close();
  }
});

test('generated admin token persists across restart without env; context-disabled mode and remote-host config guard', async (t) => {
  const baseDir = makeTempDir('offclock-api-generated-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir, adminToken: null });
  const first = await startTestApp(config);
  let firstClosed = false;
  t.after(async () => {
    if (!firstClosed) await first.app.close();
    cleanupDir(baseDir);
  });
  assert.equal(first.app.adminTokenInfo.source, 'generated');
  const tokenPath = first.app.adminTokenInfo.tokenFile;
  const adminToken = readFileSync(tokenPath, 'utf8').trim();
  assert.ok(adminToken.startsWith('offclock_admin_'));
  const healthPublic = await requestJson<{ ok: boolean }>(first.url, 'GET', '/api/health');
  assert.equal(healthPublic.status, 200);
  const me = await requestJson<{ actor: { kind: string }; capabilities: { contextEnabled: boolean } }>(first.url, 'GET', '/api/me', {
    token: adminToken,
  });
  assert.equal(me.status, 200);
  assert.equal(me.data.actor.kind, 'admin');
  assert.equal(me.data.capabilities.contextEnabled, false);
  const disabledRead = await requestJson<{ error: { code: string }; inbox?: unknown }>(first.url, 'POST', '/api/context/read', {
    token: adminToken,
    body: { path: 'any.txt' },
  });
  assert.equal(disabledRead.status, 503);
  assert.equal(disabledRead.data.error.code, 'context_disabled');
  const registered = await registerAgentHttp(first.url, adminToken, 'disabled-agent');
  const disabledAgentRead = await requestJson<{ error: { code: string }; inbox: { pendingCount: number } }>(
    first.url,
    'POST',
    '/api/context/read',
    { token: registered.token, body: { path: 'any.txt' } },
  );
  assert.equal(disabledAgentRead.status, 503);
  assert.equal(disabledAgentRead.data.error.code, 'context_disabled');
  assert.ok('inbox' in disabledAgentRead.data);
  const setup = await requestJson<{ contextEnabled: boolean; workspaceRoot: string | null }>(first.url, 'GET', '/api/setup', {
    token: adminToken,
  });
  assert.equal(setup.data.contextEnabled, false);
  assert.equal(setup.data.workspaceRoot, null);

  await first.app.close();
  firstClosed = true;
  const restarted = await startTestApp(config);
  try {
    assert.equal(restarted.app.adminTokenInfo.source, 'file');
    const meAgain = await requestJson<{ actor: { kind: string } }>(restarted.url, 'GET', '/api/me', { token: adminToken });
    assert.equal(meAgain.status, 200);
    assert.equal(meAgain.data.actor.kind, 'admin');
    const agentAgain = await requestJson<{ actor: { name: string } }>(restarted.url, 'GET', '/api/me', { token: registered.token });
    assert.equal(agentAgain.data.actor.name, 'disabled-agent');
    assert.equal(readFileSync(tokenPath, 'utf8').trim(), adminToken);
  } finally {
    await restarted.app.close();
  }

  // Defaults are loopback; non-loopback requires explicit opt-in.
  const defaults = loadConfig({});
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.port, 4317);
  assert.throws(() => loadConfig({ OFFCLOCK_HOST: '0.0.0.0' }), /OFFCLOCK_ALLOW_REMOTE/);
  assert.equal(loadConfig({ OFFCLOCK_HOST: '0.0.0.0', OFFCLOCK_ALLOW_REMOTE: '1' }).host, '0.0.0.0');
  assert.throws(() => loadConfig({ OFFCLOCK_ADMIN_TOKEN: 'short' }), /OFFCLOCK_ADMIN_TOKEN/);
});

test('HTTP concurrent writes stay consistent across two app instances on one data dir', async (t) => {
  const baseDir = makeTempDir('offclock-api-multi-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const app1 = await startTestApp(config);
  const app2 = await startTestApp(config);
  t.after(async () => {
    await app1.app.close();
    await app2.app.close();
    cleanupDir(baseDir);
  });
  const [alice, bob] = await Promise.all([
    registerAgentHttp(app1.url, TEST_ADMIN_TOKEN, 'alice'),
    registerAgentHttp(app2.url, TEST_ADMIN_TOKEN, 'bob'),
  ]);
  const task = (
    await requestJson<{ task: { id: string } }>(app1.url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      body: { kind: 'goal', title: 'Cross-process claim race' },
    })
  ).data.task;
  const results = await Promise.all([
    requestJson<{ lease?: { token: string }; task?: { assignee: { id: string } } }>(app1.url, 'POST', `/api/tasks/${encodeURIComponent(task.id)}/claim`, {
      token: alice.token,
      body: {},
    }),
    requestJson<{ lease?: { token: string }; task?: { assignee: { id: string } } }>(app2.url, 'POST', `/api/tasks/${encodeURIComponent(task.id)}/claim`, {
      token: bob.token,
      body: {},
    }),
  ]);
  const winners = results.filter((result) => result.status === 200);
  const losers = results.filter((result) => result.status !== 200);
  assert.equal(winners.length, 1, 'exactly one claim may win across app instances');
  assert.equal(losers.length, 1);
  assert.equal(losers[0]?.status, 409);
  const winnerToken = winners[0]?.data.lease?.token;
  assert.ok(winnerToken);
  // The winner's lease token works through the other app instance and the DB persists one claim generation.
  const winnerActor = winners[0]?.data.task?.assignee?.id === alice.id ? alice : bob;
  const otherUrl = winnerActor.id === alice.id ? app2.url : app1.url;
  const progress = await requestJson<{ task: { progress: number } }>(otherUrl, 'POST', `/api/tasks/${encodeURIComponent(task.id)}/progress`, {
    token: winnerActor.token,
    body: { leaseToken: winnerToken, message: 'cross-instance', progress: 33 },
  });
  assert.equal(progress.status, 200);
  assert.equal(progress.data.task.progress, 33);
  const detail = await requestJson<{ task: { leaseGeneration: number; leaseActive: boolean } }>(app2.url, 'GET', `/api/tasks/${encodeURIComponent(task.id)}`, {
    token: bob.token,
  });
  assert.equal(detail.data.task.leaseGeneration, 1);
  assert.equal(detail.data.task.leaseActive, true);
});

test('HTTP stale approve is fenced by expectedLeaseGeneration after reopen, reclaim, and resubmit', async (t) => {
  const baseDir = makeTempDir('offclock-api-stale-approve-');
  const dataDir = path.join(baseDir, 'data');
  const running = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const alice = await registerAgentHttp(running.url, TEST_ADMIN_TOKEN, 'alice');
  const task = (
    await requestJson<{ task: { id: string } }>(running.url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      body: { kind: 'goal', title: 'Reopened submission' },
    })
  ).data.task;
  const claim = async (): Promise<string> => {
    const response = await requestJson<{ lease: { token: string } }>(
      running.url,
      'POST',
      `/api/tasks/${encodeURIComponent(task.id)}/claim`,
      { token: alice.token, body: { leaseSeconds: 600 } },
    );
    assert.equal(response.status, 200, response.text);
    return response.data.lease.token;
  };
  const patch = async (token: string, body: Record<string, unknown>) =>
    requestJson<{ task: { status: string; leaseGeneration: number }; error?: { code: string; details: { leaseGeneration: number } } }>(
      running.url,
      'PATCH',
      `/api/tasks/${encodeURIComponent(task.id)}`,
      { token, body },
    );
  const getTask = async () =>
    (
      await requestJson<{ task: { status: string; leaseGeneration: number } }>(
        running.url,
        'GET',
        `/api/tasks/${encodeURIComponent(task.id)}`,
        { token: TEST_ADMIN_TOKEN },
      )
    ).data.task;

  const firstLease = await claim();
  assert.equal((await patch(alice.token, { leaseToken: firstLease, status: 'review' })).status, 200);
  const staleGeneration = (await getTask()).leaseGeneration;
  assert.equal(staleGeneration, 1);

  // Reopen, reclaim (generation 2), and resubmit: the stale tab's generation is obsolete.
  assert.equal((await patch(TEST_ADMIN_TOKEN, { status: 'open', changesRequestedReason: 'Fix the reopen proof' })).status, 200);
  const secondLease = await claim();
  assert.equal((await patch(alice.token, { leaseToken: secondLease, status: 'review' })).status, 200);
  const replacement = await getTask();
  assert.equal(replacement.leaseGeneration, 2);

  const staleApprove = await patch(TEST_ADMIN_TOKEN, {
    status: 'done',
    expectedLeaseGeneration: staleGeneration,
  });
  assert.equal(staleApprove.status, 409, staleApprove.text);
  assert.equal(staleApprove.data.error?.code, 'stale_lease_generation');
  assert.equal(staleApprove.data.error?.details.leaseGeneration, 2);
  assert.equal((await getTask()).status, 'review', 'stale approve must not approve the replacement submission');

  const approved = await patch(TEST_ADMIN_TOKEN, {
    status: 'done',
    expectedLeaseGeneration: replacement.leaseGeneration,
  });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.data.task.status, 'done');
});
