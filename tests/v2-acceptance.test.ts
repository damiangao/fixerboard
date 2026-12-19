import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
// @ts-ignore -- public browser ESM module ships without TypeScript declarations
import { t, stringKeys, placeholdersOf } from '../public/i18n.js';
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
import {
  createTaskDetailBrowser,
  elementOptionValues,
  setSelectValue,
} from './browser-harness.ts';
import type { BrowserActor } from './browser-harness.ts';
import type { HttpError } from '../src/errors.ts';

function cookieFrom(response: { headers: Headers }): string {
  const setCookie = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()[0]
    : response.headers.get('set-cookie');
  assert.ok(setCookie, 'expected a Set-Cookie header');
  return (setCookie as string).split(';')[0] as string;
}

interface HumanSession {
  actor: BrowserActor;
  session: { id: string; userId: string; username: string; role: string };
  cookie: string;
}

interface AcceptanceFixture {
  url: string;
  dataDir: string;
  adminToken: string;
  admin: HumanSession;
  keeper: HumanSession;
  keeper2: HumanSession;
  outsider: HumanSession;
  agent: { id: string; name: string; token: string };
  createGroup(creatorCookie: string, name: string, members: Array<Record<string, unknown>>): Promise<string>;
  createGroupAsAdmin(name: string, members: Array<Record<string, unknown>>): Promise<string>;
  createTask(body: Record<string, unknown>): Promise<string>;
  claim(taskId: string, leaseSeconds?: number): Promise<{ token: string; generation: number; expiresAt: string }>;
  progress(taskId: string, leaseToken: string, body: Record<string, unknown>): Promise<Record<string, any>>;
  expireLease(taskId: string): void;
  getDetail(taskId: string, cookie: string): Promise<Record<string, any>>;
  getSummary(taskId: string): Promise<Record<string, any>>;
  listTasks(): Promise<Record<string, any>[]>;
  cookieRequest(method: string, apiPath: string, cookie: string, body?: unknown): Promise<{ status: number; data: any; text: string }>;
  close(): Promise<void>;
}

async function startAcceptanceFixture(): Promise<AcceptanceFixture> {
  const dataDir = makeTempDir('offclock-v2-acceptance-');
  const running = await startTestApp(buildTestConfig({ dataDir }));
  const url = running.url;
  const adminToken = TEST_ADMIN_TOKEN;
  const boot = await requestJson<{
    actor: BrowserActor;
    session: { id: string; userId: string; username: string; role: string };
  }>(url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'tester', password: 'TesterPassw0rd!' }, headers: { Origin: url },
  });
  assert.equal(boot.status, 201, boot.text);
  const admin: HumanSession = { actor: boot.data.actor, session: boot.data.session, cookie: cookieFrom(boot) };
  const createAndLogin = async (username: string, password: string): Promise<HumanSession> => {
    const created = await requestJson(url, 'POST', '/api/members', {
      token: adminToken, body: { username, password },
    });
    assert.equal(created.status, 201, created.text);
    const login = await requestJson<{
      actor: BrowserActor;
      session: { id: string; userId: string; username: string; role: string };
    }>(url, 'POST', '/api/auth/login', { body: { username, password }, headers: { Origin: url } });
    assert.equal(login.status, 200, login.text);
    return { actor: login.data.actor, session: login.data.session, cookie: cookieFrom(login) };
  };
  const keeper = await createAndLogin('keeper', 'KeeperPassw0rd!');
  const keeper2 = await createAndLogin('keeper2', 'Keeper2Passw0rd!');
  const outsider = await createAndLogin('outsider', 'OutsiderPassw0rd!');
  const agent = await registerAgentHttp(url, adminToken, 'demo-agent');

  async function cookieRequest(method: string, apiPath: string, cookie: string, body?: unknown) {
    const response = await requestJson<any>(url, method, apiPath, {
      headers: { Cookie: cookie, Origin: url },
      body,
    });
    return response;
  }

  async function createGroup(creatorCookie: string, name: string, members: Array<Record<string, unknown>>) {
    const response = await cookieRequest('POST', '/api/chat/conversations', creatorCookie, { kind: 'group', name, members });
    assert.equal(response.status, 201, response.text);
    return response.data.conversation.id as string;
  }

  async function createTask(body: Record<string, unknown>) {
    const response = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', { token: adminToken, body });
    assert.equal(response.status, 201, response.text);
    return response.data.task.id;
  }

  async function claim(taskId: string, leaseSeconds = 30) {
    const response = await requestJson<{ lease: { token: string; generation: number; expiresAt: string } }>(
      url, 'POST', `/api/tasks/${encodeURIComponent(taskId)}/claim`,
      { token: agent.token, body: { leaseSeconds } },
    );
    assert.equal(response.status, 200, response.text);
    return response.data.lease;
  }

  async function progress(taskId: string, leaseToken: string, body: Record<string, unknown>) {
    const response = await requestJson<{ task: Record<string, any> }>(
      url, 'POST', `/api/tasks/${encodeURIComponent(taskId)}/progress`,
      { token: agent.token, body: { leaseToken, ...body } },
    );
    assert.equal(response.status, 200, response.text);
    return response.data.task;
  }

  return {
    url,
    dataDir,
    adminToken,
    admin,
    keeper,
    keeper2,
    outsider,
    agent,
    createGroup,
    createGroupAsAdmin(name, members) {
      return createGroup(admin.cookie, name, members);
    },
    createTask,
    claim,
    progress,
    expireLease(taskId) {
      running.app.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, taskId);
    },
    async getDetail(taskId, cookie) {
      const response = await cookieRequest('GET', `/api/tasks/${encodeURIComponent(taskId)}`, cookie);
      assert.equal(response.status, 200, response.text);
      return response.data.task;
    },
    async getSummary(taskId) {
      const response = await requestJson<{ task: Record<string, any> }>(
        url, 'GET', `/api/tasks/${encodeURIComponent(taskId)}`, { token: adminToken },
      );
      assert.equal(response.status, 200, response.text);
      return response.data.task;
    },
    async listTasks() {
      const response = await requestJson<{ tasks: Record<string, any>[] }>(url, 'GET', '/api/tasks', { token: adminToken });
      assert.equal(response.status, 200, response.text);
      return response.data.tasks;
    },
    cookieRequest,
    async close() {
      await running.app.close();
      cleanupDir(dataDir);
    },
  };
}

async function authorize(fixture: AcceptanceFixture, groupId: string, kind: 'human' | 'agent', subjectId: string) {
  const response = await requestJson(fixture.url, 'PUT', `/api/groups/${encodeURIComponent(groupId)}/representatives/${kind}/${encodeURIComponent(subjectId)}`, {
    token: fixture.adminToken, body: {},
  });
  assert.equal(response.status, 200, response.text);
}

async function setGroupLevel(fixture: AcceptanceFixture, groupId: string, groupLevel: 'G1' | 'G2' | 'G3') {
  const response = await requestJson(fixture.url, 'PATCH', `/api/groups/${encodeURIComponent(groupId)}`, {
    token: fixture.adminToken, body: { groupLevel },
  });
  assert.equal(response.status, 200, response.text);
}

test('executionState is server-authoritative for unclaimed, agent, awaiting takeover, human, frozen, terminal, release, and L1/L2', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, keeper, agent } = fixture;
    const groupId = await fixture.createGroupAsAdmin('状态分类组', [
      { kind: 'member', username: 'keeper' },
      { kind: 'agent', agentId: agent.id },
    ]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');

    // L1/L2: active lease -> agent, expired -> unclaimed (never awaiting human takeover).
    for (const level of ['L1', 'L2'] as const) {
      const taskId = await fixture.createTask({ title: `${level} state`, authorizationLevel: level, responsibleGroupId: groupId });
      const initial = await fixture.getDetail(taskId, admin.cookie);
      assert.equal(initial.executionState, 'unclaimed', `${level} starts unclaimed`);
      assert.equal(initial.executionInterruption, null);
      assert.equal(initial.permissions.canTakeOver, false);
      const lease = await fixture.claim(taskId);
      const active = await fixture.getDetail(taskId, admin.cookie);
      assert.equal(active.executionState, 'agent');
      assert.equal(active.permissions.canTakeOver, false);
      fixture.expireLease(taskId);
      const expired = await fixture.getDetail(taskId, admin.cookie);
      assert.equal(expired.executionState, 'unclaimed', `${level} expiry is not an L3 human-takeover state`);
      assert.equal(expired.executionInterruption, null);
      assert.equal(expired.permissions.canTakeOver, false);
      assert.equal((await fixture.getSummary(taskId)).executionState, 'unclaimed');
      assert.ok(lease.token);
    }

    // L3 never claimed: unclaimed, no false takeover prompt.
    const l3 = await fixture.createTask({ title: 'L3 state', authorizationLevel: 'L3', responsibleGroupId: groupId });
    const never = await fixture.getDetail(l3, admin.cookie);
    assert.equal(never.executionState, 'unclaimed');
    assert.equal(never.executionInterruption, null);
    assert.equal(never.permissions.canTakeOver, false);
    assert.equal(never.permissions.canClaim, false);

    // Agent lease active: agent state, no takeover.
    await fixture.claim(l3);
    const active = await fixture.getDetail(l3, admin.cookie);
    assert.equal(active.executionState, 'agent');
    assert.equal(active.permissions.canTakeOver, false);
    assert.equal((await fixture.getSummary(l3)).executionState, 'agent');
    const agentDetail = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${l3}`, { token: agent.token });
    assert.equal(agentDetail.status, 200, agentDetail.text);
    assert.equal(agentDetail.data.task.permissions.canClaim, false, 'active lease blocks claim');

    // Expiry: awaiting takeover with current-generation interruption metadata.
    fixture.expireLease(l3);
    const lost = await fixture.getDetail(l3, admin.cookie);
    assert.equal(lost.executionState, 'awaiting_takeover');
    assert.equal(lost.status, 'open', 'formal status is untouched');
    assert.deepEqual(lost.executionInterruption?.reason, 'expired');
    assert.equal(lost.executionInterruption?.previousAgentName, 'demo-agent');
    assert.match(lost.executionInterruption?.detectedAt ?? '', /^\d{4}-/);
    assert.equal(lost.permissions.canTakeOver, true);
    assert.equal((await fixture.getSummary(l3)).executionState, 'awaiting_takeover');
    const agentLost = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${l3}`, { token: agent.token });
    assert.equal(agentLost.data.task.permissions.canClaim, false, 'L3 awaiting takeover cannot be re-claimed by an agent');
    assert.equal(agentLost.data.task.permissions.canTakeOver, false);

    // Human takeover: human state; takeover metadata is gone.
    const generation = lost.leaseGeneration as number;
    const taken = await fixture.cookieRequest('POST', `/api/tasks/${l3}/takeover`, admin.cookie, { expectedLeaseGeneration: generation });
    assert.equal(taken.status, 200, taken.text);
    assert.equal(taken.data.task.executionState, 'human');
    assert.equal(taken.data.task.executionInterruption, null);
    assert.equal(taken.data.task.executor.userId, admin.session.userId);
    assert.equal(taken.data.task.permissions.canTakeOver, false);

    // Freeze takes priority over the recorded lost-lease alert, then unfreezing restores awaiting takeover.
    const revoke = await requestJson(fixture.url, 'DELETE', `/api/groups/${groupId}/representatives/human/${admin.session.userId}`, { token: adminToken });
    assert.equal(revoke.status, 200, revoke.text);
    const frozen = await fixture.getDetail(l3, admin.cookie);
    assert.equal(frozen.executionState, 'frozen');
    assert.equal(frozen.executionInterruption, null, 'frozen state is reported instead of interruption');
    assert.equal(frozen.permissions.canTakeOver, false);
    assert.equal((await fixture.getSummary(l3)).executionState, 'frozen');
    await authorize(fixture, groupId, 'human', admin.session.userId);
    const restored = await fixture.getDetail(l3, admin.cookie);
    assert.equal(restored.executionState, 'awaiting_takeover');
    assert.equal(restored.executor, null, 're-authorization never restores execution rights');
    assert.equal(restored.executionInterruption?.reason, 'frozen');
    assert.equal(restored.executionInterruption?.previousHumanName, 'tester');
    assert.equal(restored.permissions.canTakeOver, true);

    // Explicit L3 release clears execution without creating a lost-lease state.
    const releasedTask = await fixture.createTask({ title: 'L3 release', authorizationLevel: 'L3', responsibleGroupId: groupId });
    const explicitLease = await fixture.claim(releasedTask);
    const release = await requestJson(fixture.url, 'POST', `/api/tasks/${releasedTask}/release`, {
      token: agent.token, body: { leaseToken: explicitLease.token },
    });
    assert.equal(release.status, 200, release.text);
    const releasedDetail = await fixture.getDetail(releasedTask, admin.cookie);
    assert.equal(releasedDetail.executionState, 'unclaimed');
    assert.equal(releasedDetail.executionInterruption, null);
    assert.equal(releasedDetail.permissions.canTakeOver, false);

    // Terminal state is terminal.
    const cancelled = await fixture.cookieRequest('PATCH', `/api/tasks/${l3}`, admin.cookie, { status: 'cancelled' });
    assert.equal(cancelled.status, 200, cancelled.text);
    const terminal = await fixture.getDetail(l3, admin.cookie);
    assert.equal(terminal.executionState, 'terminal');
    assert.equal(terminal.permissions.canTakeOver, false);
    assert.equal((await fixture.getSummary(l3)).executionState, 'terminal');

    // Executor invalidation with another remaining representative: awaiting takeover with human metadata.
    const multiGroup = await fixture.createGroupAsAdmin('状态多代表组', [
      { kind: 'member', username: 'keeper' },
      { kind: 'agent', agentId: agent.id },
    ]);
    await authorize(fixture, multiGroup, 'human', admin.session.userId);
    await authorize(fixture, multiGroup, 'human', keeper.session.userId);
    await setGroupLevel(fixture, multiGroup, 'G3');
    const multiTask = await fixture.createTask({ title: 'L3 multi rep', authorizationLevel: 'L3', responsibleGroupId: multiGroup });
    await fixture.claim(multiTask);
    fixture.expireLease(multiTask);
    const lostMulti = await fixture.getDetail(multiTask, admin.cookie);
    const multiTake = await fixture.cookieRequest('POST', `/api/tasks/${multiTask}/takeover`, admin.cookie, {
      expectedLeaseGeneration: lostMulti.leaseGeneration,
    });
    assert.equal(multiTake.status, 200, multiTake.text);
    const revokeAdmin = await requestJson(fixture.url, 'DELETE', `/api/groups/${multiGroup}/representatives/human/${admin.session.userId}`, { token: adminToken });
    assert.equal(revokeAdmin.status, 200, revokeAdmin.text);
    const invalidated = await fixture.getDetail(multiTask, keeper.cookie);
    assert.equal(invalidated.frozenAt, null, 'another effective representative keeps the group unfrozen');
    assert.equal(invalidated.executionState, 'awaiting_takeover');
    assert.equal(invalidated.executor, null);
    assert.equal(invalidated.executionInterruption?.reason, 'executor_invalidated');
    assert.equal(invalidated.executionInterruption?.previousHumanName, 'tester');
    assert.equal(invalidated.permissions.canTakeOver, true);
  } finally {
    await fixture.close();
  }
});

test('acceptance steps 5-6: 60% -> takeover -> 75% -> stale lease rejected -> revoke freezes -> re-auth does not restore execution -> takeover -> 100% keeps L3 formal status', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, agent } = fixture;
    const groupId = await fixture.createGroupAsAdmin('研发组', [
      { kind: 'agent', agentId: agent.id },
    ]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const taskId = await fixture.createTask({
      kind: 'goal',
      title: '验收交接',
      description: '完成登录页并验证错误提示',
      authorizationLevel: 'L3',
      responsibleGroupId: groupId,
    });
    const lease = await fixture.claim(taskId, 30);
    const after60 = await fixture.progress(taskId, lease.token, {
      progress: 60,
      message: '登录页已完成',
      remainingWork: '验证错误提示',
      resourceRefs: ['repo://demo/login'],
    });
    assert.equal(after60.status, 'open');
    assert.equal(after60.progress, 60);
    assert.equal(after60.assignee.name, 'demo-agent');
    assert.equal(after60.executionState, 'agent');

    fixture.expireLease(taskId);
    const lost = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(lost.status, 'open', 'L3 formal status stays open after lease expiry');
    assert.equal(lost.executionState, 'awaiting_takeover');
    assert.equal(lost.progress, 60);
    assert.equal(lost.remainingWork, '验证错误提示');
    assert.deepEqual(lost.resourceRefs, ['repo://demo/login']);
    assert.equal(lost.permissions.canTakeOver, true);

    const takeover = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/takeover`, admin.cookie, {
      expectedLeaseGeneration: lost.leaseGeneration,
    });
    assert.equal(takeover.status, 200, takeover.text);
    assert.equal(takeover.data.task.status, 'open');
    assert.equal(takeover.data.task.executor.name, 'tester');
    assert.equal(takeover.data.task.progress, 60);
    assert.equal(takeover.data.task.responsibleGroup.name, '研发组');
    assert.equal(takeover.data.task.remainingWork, '验证错误提示');
    assert.deepEqual(takeover.data.task.resourceRefs, ['repo://demo/login']);
    assert.ok(takeover.data.task.progressLog.some((entry: any) => entry.message === '登录页已完成' && entry.progress === 60));

    const report75 = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/progress`, admin.cookie, {
      progress: 75, message: '真人已复核登录页',
    });
    assert.equal(report75.status, 200, report75.text);
    assert.equal(report75.data.task.status, 'open');
    assert.equal(report75.data.task.progress, 75);
    assert.equal(report75.data.task.executor.name, 'tester');

    // Old agent lease cannot overwrite after the human took over.
    const stale = await requestJson<any>(url, 'POST', `/api/tasks/${taskId}/progress`, {
      token: agent.token,
      body: { leaseToken: lease.token, progress: 10, message: '旧执行者测试' },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error.code, 'stale_lease');
    const afterStale = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(afterStale.progress, 75);
    assert.equal(afterStale.executor.name, 'tester');
    assert.equal(afterStale.status, 'open');
    assert.equal(afterStale.progressLog.filter((entry: any) => entry.progress === 10).length, 0);

    // Revoke the last effective human representative: group and unfinished task freeze; progress/history stay.
    const logsBeforeFreeze = afterStale.progressLog.length;
    const revoke = await requestJson<{ group: { frozen: boolean } }>(fixture.url, 'DELETE', `/api/groups/${groupId}/representatives/human/${admin.session.userId}`, { token: adminToken });
    assert.equal(revoke.status, 200, revoke.text);
    assert.equal(revoke.data.group.frozen, true);
    const frozen = await fixture.getDetail(taskId, admin.cookie);
    assert.ok(frozen.frozenAt);
    assert.equal(frozen.executionState, 'frozen');
    assert.equal(frozen.status, 'open');
    assert.equal(frozen.progress, 75);
    assert.equal(frozen.progressLog.length, logsBeforeFreeze);
    assert.equal(frozen.permissions.canReportProgress, false);
    assert.equal(frozen.permissions.canTakeOver, false);

    // Neither the signed-in member nor the bearer admin can bypass the freeze.
    const adminBearerWrite = await requestJson<any>(url, 'PATCH', `/api/tasks/${taskId}`, {
      token: adminToken, body: { note: '冻结期间越权写入', progress: 90 },
    });
    assert.equal(adminBearerWrite.status, 409);
    assert.equal(adminBearerWrite.data.error.code, 'task_frozen');
    const adminCookieWrite = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/progress`, admin.cookie, {
      progress: 90, message: '冻结期间越权写入',
    });
    assert.ok([403, 409].includes(adminCookieWrite.status), `unexpected status ${adminCookieWrite.status}: ${adminCookieWrite.text}`);
    const frozenCheck = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(frozenCheck.progress, 75);
    assert.equal(frozenCheck.progressLog.length, logsBeforeFreeze);

    // Re-authorize explicitly with G3 unchanged: unfreezes, but execution rights do not auto-restore.
    const reauth = await requestJson<{ group: { groupLevel: string; frozen: boolean } }>(fixture.url, 'PUT', `/api/groups/${groupId}/representatives/human/${admin.session.userId}`, {
      token: adminToken, body: {},
    });
    assert.equal(reauth.status, 200, reauth.text);
    assert.equal(reauth.data.group.groupLevel, 'G3');
    assert.equal(reauth.data.group.frozen, false);
    const restored = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(restored.frozenAt, null);
    assert.equal(restored.executor, null, 'execution rights are not restored automatically');
    assert.equal(restored.status, 'open');
    assert.equal(restored.progress, 75);
    assert.equal(restored.executionState, 'awaiting_takeover');
    assert.equal(restored.permissions.canTakeOver, true);

    const takeoverAgain = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/takeover`, admin.cookie, {
      expectedLeaseGeneration: restored.leaseGeneration,
    });
    assert.equal(takeoverAgain.status, 200, takeoverAgain.text);
    assert.equal(takeoverAgain.data.task.status, 'open');
    assert.equal(takeoverAgain.data.task.executor.name, 'tester');

    const report100 = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/progress`, admin.cookie, {
      progress: 100, message: '恢复后验证通过',
    });
    assert.equal(report100.status, 200, report100.text);
    assert.equal(report100.data.task.progress, 100);
    assert.equal(report100.data.task.status, 'open', '100% never auto-completes L3');

    const finalDetail = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(finalDetail.status, 'open', 'L3 formal status stayed open through the whole flow');
    assert.equal(finalDetail.progress, 100);
    assert.equal(finalDetail.executor.name, 'tester');
    assert.equal(finalDetail.authorizationLevel, 'L3');
    assert.equal(finalDetail.responsibleGroup.level, 'G3');
    const ordered = finalDetail.progressLog
      .filter((entry: any) => entry.progress !== null && entry.message !== undefined && !entry.message.startsWith('Taken over by '))
      .map((entry: any) => `${entry.progress}:${entry.message}`);
    assert.deepEqual(ordered, [
      '60:登录页已完成',
      '75:真人已复核登录页',
      '100:恢复后验证通过',
    ]);
    assert.equal(finalDetail.progressLog.length, 5, 'both takeover audit entries and all three reports are preserved');
    const takeoverEvents = (await requestJson<{ events: any[] }>(url, 'GET', `/api/events?taskId=${taskId}&limit=200`, { token: adminToken }))
      .data.events.filter((event) => event.type === 'task.taken_over');
    assert.equal(takeoverEvents.length, 2);
    const frozenEvents = (await requestJson<{ events: any[] }>(url, 'GET', `/api/events?taskId=${taskId}&limit=200`, { token: adminToken }))
      .data.events.filter((event) => event.type === 'task.frozen');
    assert.equal(frozenEvents.length, 1);
  } finally {
    await fixture.close();
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('browser: an open task detail refreshes at lease expiry through its timer and shows the interruption at the top', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const groupId = await fixture.createGroupAsAdmin('定时刷新组', [{ kind: 'agent', agentId: fixture.agent.id }]);
    await authorize(fixture, groupId, 'human', fixture.admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const taskId = await fixture.createTask({
      title: '定时交接', description: '登录页', authorizationLevel: 'L3', responsibleGroupId: groupId,
    });
    const lease = await fixture.claim(taskId, 30);
    await fixture.progress(taskId, lease.token, {
      progress: 60, message: '登录页已完成', remainingWork: '验证错误提示', resourceRefs: ['repo://demo/login'],
    });

    const browser = createTaskDetailBrowser({
      baseUrl: fixture.url,
      cookie: fixture.admin.cookie,
      actor: fixture.admin.actor,
      sessionId: fixture.admin.session.id,
      session: fixture.admin.session,
    });
    await browser.openTaskDetail(taskId);
    assert.match(browser.bodyText(), /Formal statusOpen/);
    assert.match(browser.bodyText(), /Execution statusAgent working/);
    assert.equal(browser.findButton('Take over'), undefined, 'active lease offers no takeover');
    const leaseTimers = browser.timeouts().filter((item) => item.delay > 5_000);
    assert.equal(leaseTimers.length, 1, 'an active lease schedules one expiry check');

    fixture.expireLease(taskId);
    await browser.fireTimeout(leaseTimers[0]!.id);
    const updated = browser.bodyText();
    assert.match(updated, /Formal statusOpen/, 'formal status is unchanged and still shown');
    assert.match(updated, /Execution statusInterrupted · awaiting human takeover/);
    assert.match(updated, /Execution interrupted — human takeover required/);
    assert.match(updated, /demo-agent/);
    assert.match(updated, /60%/);
    assert.match(updated, /定时刷新组/);
    assert.match(updated, /Requires an effective authorized human representative of the responsible group “定时刷新组” to take over/);
    assert.ok(browser.findButton('Take over'), 'authorized representative can take over without reopening');
    assert.equal(browser.document.getElementById('modal-root')!.hidden, false);
    assert.equal(browser.timeouts().filter((item) => item.delay > 5_000).length, 0, 'expiry check is not left running');
  } finally {
    await fixture.close();
  }
});

test('browser: auto refresh preserves unsaved drafts, focus, selection, scroll, and open details; unchanged polls do not redraw', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const groupId = await fixture.createGroupAsAdmin('草稿保留组', [
      { kind: 'member', username: 'keeper' },
      { kind: 'agent', agentId: fixture.agent.id },
    ]);
    await authorize(fixture, groupId, 'human', fixture.admin.session.userId);
    await authorize(fixture, groupId, 'human', fixture.keeper.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const taskId = await fixture.createTask({ title: '草稿任务', authorizationLevel: 'L3', responsibleGroupId: groupId });
    const lease = await fixture.claim(taskId, 30);
    await fixture.progress(taskId, lease.token, { progress: 40, message: 'agent forty' });
    fixture.expireLease(taskId);
    const lost = await fixture.getDetail(taskId, fixture.admin.cookie);
    const take = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/takeover`, fixture.admin.cookie, {
      expectedLeaseGeneration: lost.leaseGeneration,
    });
    assert.equal(take.status, 200, take.text);

    const browser = createTaskDetailBrowser({
      baseUrl: fixture.url,
      cookie: fixture.admin.cookie,
      actor: fixture.admin.actor,
      sessionId: fixture.admin.session.id,
      session: fixture.admin.session,
    });
    await browser.openTaskDetail(taskId);
    const form = browser.progressForm();
    assert.ok(form, 'human executor sees the progress form');
    const note = form.querySelector('textarea')!;
    const percent = form.querySelector('input[type="number"]')!;
    note.value = '尚未提交的草稿';
    percent.value = '88';
    note.setSelectionRange(2, 4);
    browser.document.activeElement = note;
    const modalBody = browser.document.getElementById('modal-body')!;
    const modalPanel = browser.document.getElementById('modal-panel')!;
    modalBody.scrollTop = 140;
    modalPanel.scrollTop = 35;
    const details = modalBody.querySelector('.details-panel');
    assert.ok(details, 'admin detail exposes the metadata editor');
    details.open = true;

    // A poll with no server change must leave the DOM untouched.
    const appliedNoChange = await browser.refreshOpenTaskDetail();
    assert.equal(appliedNoChange, false);
    assert.equal(browser.progressForm()?.querySelector('textarea'), note, 'unchanged polls do not rebuild the form');
    assert.equal(note.value, '尚未提交的草稿');
    assert.equal(browser.document.activeElement, note);
    assert.equal(modalBody.scrollTop, 140);

    // A real server change re-renders but keeps every unsaved draft detail.
    const moved = await fixture.cookieRequest('PATCH', `/api/tasks/${taskId}`, fixture.keeper.cookie, { status: 'review' });
    assert.equal(moved.status, 200, moved.text);
    const appliedChange = await browser.refreshOpenTaskDetail();
    assert.equal(appliedChange, true);
    const refreshedBody = browser.document.getElementById('modal-body')!;
    assert.match(browser.bodyText(), /Needs review/, 'the new formal status reached the open detail');
    const refreshedForm = browser.progressForm();
    assert.ok(refreshedForm, 'the human executor keeps the progress form during review');
    const refreshedNote = refreshedForm.querySelector('textarea')!;
    const refreshedPercent = refreshedForm.querySelector('input[type="number"]')!;
    assert.notEqual(refreshedNote, note, 'the change did trigger a re-render');
    assert.equal(refreshedNote.value, '尚未提交的草稿');
    assert.equal(refreshedPercent.value, '88');
    assert.equal(browser.document.activeElement, refreshedNote, 'focus returns to the same field');
    assert.equal(refreshedNote.selectionStart, 2);
    assert.equal(refreshedNote.selectionEnd, 4);
    assert.equal(refreshedBody.scrollTop, 140);
    assert.equal(modalPanel.scrollTop, 35);
    assert.equal(refreshedBody.querySelector('.details-panel')?.open, true, 'open editor panel stays open');
    const persisted = await fixture.getDetail(taskId, fixture.admin.cookie);
    assert.equal(persisted.progressLog.some((entry: any) => entry.message === '尚未提交的草稿'), false, 'draft was not submitted');
  } finally {
    await fixture.close();
  }
});

test('browser: stale task responses are ignored on switch/session change, failures keep the dialog, and timers are cleaned up', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin } = fixture;
    const taskA = await fixture.createTask({ title: 'Original A', description: 'Original description A' });
    const taskB = await fixture.createTask({ title: 'Task B' });
    let delayPath: string | null = null;
    let gate: PromiseWithResolvers<void> | null = null;
    let delayTriggered = 0;
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl) => {
        const pathname = new URL(fetchUrl).pathname;
        if (delayPath && pathname === delayPath && gate) {
          const current = gate;
          const shouldReturn = delayTriggered === 0;
          delayTriggered += 1;
          if (shouldReturn) {
            return (async () => {
              await current.promise;
              return globalThis.fetch(fetchUrl, { headers: { Cookie: admin.cookie, Origin: url } });
            })();
          }
        }
        return null;
      },
    });

    await browser.openTaskDetail(taskA);
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Original A');

    // Switch while an old response is still in flight: the old response must not overwrite task B.
    delayPath = `/api/tasks/${taskA}`;
    gate = Promise.withResolvers<void>();
    delayTriggered = 0;
    const staleRefresh = browser.refreshOpenTaskDetail();
    await waitFor(() => delayTriggered >= 1, 'delayed refresh request');
    await browser.openTaskDetail(taskB);
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Task B');
    gate.resolve();
    await staleRefresh;
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Task B');
    assert.match(browser.bodyText(), /Execution statusUnclaimed/);
    assert.doesNotMatch(browser.bodyText(), /Original A/);

    // A session change invalidates an in-flight response.
    delayPath = null;
    gate = null;
    delayTriggered = 0;
    await browser.openTaskDetail(taskA);
    delayPath = `/api/tasks/${taskA}`;
    gate = Promise.withResolvers<void>();
    delayTriggered = 0;
    const sessionRefresh = browser.refreshOpenTaskDetail();
    await waitFor(() => delayTriggered >= 1, 'delayed session refresh');
    const edited = await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskA)}`, {
      token: adminToken, body: { description: 'Changed description A' },
    });
    assert.equal(edited.status, 200, edited.text);
    browser.state.sessionId = 'ses_other';
    gate.resolve();
    await sessionRefresh;
    assert.match(browser.bodyText(), /Original description A/, 'response from an old session is discarded');
    assert.doesNotMatch(browser.bodyText(), /Changed description A/);
    browser.state.sessionId = admin.session.id;

    // Request failure keeps the dialog and its previous content; later refresh recovers.
    delayPath = null;
    gate = null;
    let failNextGet = false;
    browser.state.sessionId = admin.session.id;
    const failingBrowser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (failNextGet && method === 'GET' && new URL(fetchUrl).pathname === `/api/tasks/${taskA}`) {
          failNextGet = false;
          return jsonResponse({ error: { code: 'boom', message: 'temporary failure' } }, 500);
        }
        return null;
      },
    });
    await failingBrowser.openTaskDetail(taskA);
    assert.match(failingBrowser.bodyText(), /Changed description A/);
    failNextGet = true;
    const failedRefresh = await failingBrowser.refreshOpenTaskDetail();
    assert.equal(failedRefresh, false);
    assert.equal(failingBrowser.document.getElementById('modal-root')!.hidden, false, 'auto refresh failure does not close the dialog');
    assert.match(failingBrowser.bodyText(), /Changed description A/);
    const recovered = await failingBrowser.refreshOpenTaskDetail();
    assert.equal(recovered, false, 'unchanged content needs no redraw after recovery');
    assert.match(failingBrowser.bodyText(), /Changed description A/);

    // Closing clears the lease timer and invalidates the watch.
    const groupId = await fixture.createGroupAsAdmin('定时清理组', [{ kind: 'agent', agentId: fixture.agent.id }]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const leaseTask = await fixture.createTask({ title: 'Lease timer cleanup', authorizationLevel: 'L3', responsibleGroupId: groupId });
    await fixture.claim(leaseTask, 30);
    const timerBrowser = createTaskDetailBrowser({
      baseUrl: url, cookie: admin.cookie, actor: admin.actor, sessionId: admin.session.id, session: admin.session,
    });
    await timerBrowser.openTaskDetail(leaseTask);
    assert.ok(timerBrowser.timeouts().some((item) => item.delay > 5_000), 'lease check scheduled');
    await timerBrowser.openTaskDetail(taskA);
    assert.equal(timerBrowser.timeouts().some((item) => item.delay > 5_000), false, 'switching tasks clears the old lease check');
    await timerBrowser.openTaskDetail(leaseTask);
    assert.ok(timerBrowser.timeouts().some((item) => item.delay > 5_000), 'lease check scheduled again');
    timerBrowser.closeModal();
    assert.equal(timerBrowser.timeouts().some((item) => item.delay > 5_000), false, 'closing clears the timer');
    await timerBrowser.refreshOpenTaskDetail();
    assert.equal(timerBrowser.document.getElementById('modal-root')!.hidden, true, 'no refresh runs after closing');
  } finally {
    await fixture.close();
  }
});

test('browser: execution classification, unauthorized and agent guidance, and frozen-priority takeover UI', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, keeper, outsider, agent } = fixture;
    const groupId = await fixture.createGroupAsAdmin('执行状态界面组', [
      { kind: 'member', username: 'keeper' },
      { kind: 'agent', agentId: agent.id },
    ]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const taskId = await fixture.createTask({ title: '执行状态任务', authorizationLevel: 'L3', responsibleGroupId: groupId });
    await fixture.claim(taskId, 30);
    fixture.expireLease(taskId);

    const adminBrowser = createTaskDetailBrowser({
      baseUrl: url, cookie: admin.cookie, actor: admin.actor, sessionId: admin.session.id, session: admin.session,
    });
    await adminBrowser.openTaskDetail(taskId);
    assert.match(adminBrowser.bodyText(), /Interrupted · awaiting human takeover/);
    assert.ok(adminBrowser.findButton('Take over'));

    // An unauthorized group member sees no takeover action and gets the next-step guidance.
    const outsiderBrowser = createTaskDetailBrowser({
      baseUrl: url, cookie: outsider.cookie, actor: outsider.actor, sessionId: outsider.session.id, session: outsider.session,
    });
    await outsiderBrowser.openTaskDetail(taskId);
    assert.equal(outsiderBrowser.findButton('Take over'), undefined);
    assert.match(outsiderBrowser.bodyText(), /Your account cannot take over/);
    assert.match(outsiderBrowser.bodyText(), /explicitly authorize your human account as a representative/);

    // Agent view (server permissions: no claim, no takeover) explains why it stays paused.
    const realDetail = await fixture.getDetail(taskId, admin.cookie);
    const agentViewTask = {
      ...realDetail,
      permissions: {
        ...realDetail.permissions,
        canTakeOver: false,
        canClaim: false,
        canReportProgress: false,
        canDecide: false,
      },
    };
    const agentBrowser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: { kind: 'agent', id: agent.id, name: agent.name, role: 'worker' },
      sessionId: null,
      session: null,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method === 'GET' && new URL(fetchUrl).pathname === `/api/tasks/${taskId}`) {
          return jsonResponse({ task: agentViewTask });
        }
        return null;
      },
    });
    await agentBrowser.openTaskDetail(taskId);
    assert.equal(agentBrowser.findButton('Take over'), undefined);
    assert.equal(agentBrowser.findButton('Claim task'), undefined);
    assert.match(agentBrowser.bodyText(), /Agents cannot take over/);
    assert.match(agentBrowser.bodyText(), /Interrupted · awaiting human takeover/);

    // Freezing the group outranks the interrupted state in both detail and card data.
    const revoke = await requestJson(url, 'DELETE', `/api/groups/${groupId}/representatives/human/${admin.session.userId}`, { token: adminToken });
    assert.equal(revoke.status, 200, revoke.text);
    await adminBrowser.refreshOpenTaskDetail();
    assert.match(adminBrowser.bodyText(), /Task frozen — execution and changes are blocked/);
    assert.match(adminBrowser.bodyText(), /Execution statusFrozen/);
    assert.equal(adminBrowser.findButton('Take over'), undefined, 'frozen tasks expose no takeover');
    assert.match(adminBrowser.bodyText(), /Execution rights are never restored automatically/);

    // Re-authorizing clears the freeze but still requires a fresh takeover.
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await adminBrowser.refreshOpenTaskDetail();
    assert.match(adminBrowser.bodyText(), /Execution statusInterrupted · awaiting human takeover/);
    assert.ok(adminBrowser.findButton('Take over'), 'fresh takeover appears after unfreezing');
    assert.match(adminBrowser.bodyText(), /The agent lease for demo-agent expired|A group qualification freeze cleared/);
    assert.equal((await fixture.getDetail(taskId, admin.cookie)).executor, null);

    // Keeper is a member but not authorized either; the same guidance applies.
    const keeperBrowser = createTaskDetailBrowser({
      baseUrl: url, cookie: keeper.cookie, actor: keeper.actor, sessionId: keeper.session.id, session: keeper.session,
    });
    await keeperBrowser.openTaskDetail(taskId);
    assert.equal(keeperBrowser.findButton('Take over'), undefined);
    assert.match(keeperBrowser.bodyText(), /Your account cannot take over/);
  } finally {
    await fixture.close();
  }
});

test('browser: agent cards show interruption/frozen state and never offer wrong claim entries', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, agent } = fixture;
    const groupId = await fixture.createGroupAsAdmin('卡片执行组', [{ kind: 'agent', agentId: agent.id }]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');

    const claimable = await fixture.createTask({ title: '可认领 L3', authorizationLevel: 'L3', responsibleGroupId: groupId });
    const active = await fixture.createTask({ title: 'Agent 执行中 L3', authorizationLevel: 'L3', responsibleGroupId: groupId });
    await fixture.claim(active, 30);
    const lost = await fixture.createTask({ title: '待真人接手 L3', authorizationLevel: 'L3', responsibleGroupId: groupId });
    await fixture.claim(lost, 30);
    fixture.expireLease(lost);
    const human = await fixture.createTask({ title: '真人执行中 L3', authorizationLevel: 'L3', responsibleGroupId: groupId });
    await fixture.claim(human, 30);
    fixture.expireLease(human);
    const humanLost = await fixture.getDetail(human, admin.cookie);
    const taken = await fixture.cookieRequest('POST', `/api/tasks/${human}/takeover`, admin.cookie, {
      expectedLeaseGeneration: humanLost.leaseGeneration,
    });
    assert.equal(taken.status, 200, taken.text);
    const l1 = await fixture.createTask({ title: 'L1 租约过期', authorizationLevel: 'L1', responsibleGroupId: groupId });
    const l1Lease = await fixture.claim(l1, 30);
    fixture.expireLease(l1);
    assert.ok(l1Lease.token);

    const tasks = await fixture.listTasks();
    const base = tasks.find((task) => task.id === claimable)!;
    const synthetic = [
      {
        ...base, id: 'tsk_frozen_synthetic', title: '冻结任务', executionState: 'frozen',
        frozenAt: '2026-01-01T00:00:00.000Z', freezeReason: 'group_frozen',
      },
      {
        ...base, id: 'tsk_terminal_synthetic', title: '结束任务', status: 'done', executionState: 'terminal',
      },
    ];
    const browser = createTaskDetailBrowser({
      baseUrl: url, cookie: admin.cookie, actor: { kind: 'agent', id: agent.id, name: agent.name, role: 'worker' }, sessionId: null, session: null,
    });
    browser.state.agents = [{ id: agent.id, name: agent.name, role: 'worker' }];
    browser.renderBoard([...tasks, ...synthetic]);
    const columns = browser.document.getElementById('board-columns')!;
    const cards = columns.querySelectorAll('.task-card');
    const cardFor = (id: string) => cards.find((card) => card.dataset.taskId === id);
    const buttonLabels = (card: any) => card.querySelectorAll('button').map((button: any) => button.textContent.trim());

    const lostCard = cardFor(lost)!;
    assert.ok(lostCard);
    assert.match(lostCard.textContent, /Awaiting human takeover/);
    assert.match(lostCard.textContent, /待真人接手 L3/);
    assert.equal(buttonLabels(lostCard).includes('Claim'), false, 'L3 awaiting takeover is not claimable by agents');

    assert.equal(buttonLabels(cardFor(active)!).includes('Claim'), false, 'active agent lease blocks claim');
    assert.equal(buttonLabels(cardFor(human)!).includes('Claim'), false, 'human executor blocks agent claim');
    assert.match(cardFor(human)!.textContent, /tester/);
    assert.match(cardFor(claimable)!.textContent, /可认领 L3/);
    assert.equal(buttonLabels(cardFor(claimable)!).includes('Claim'), true, 'unclaimed L3 remains claimable');
    assert.equal(buttonLabels(cardFor(l1)!).includes('Claim'), true, 'expired L1 returns to open and stays claimable');
    assert.equal(buttonLabels(cardFor('tsk_frozen_synthetic')!).includes('Claim'), false, 'frozen tasks cannot be claimed');
    assert.match(cardFor('tsk_frozen_synthetic')!.textContent, /Frozen/);
    assert.equal(buttonLabels(cardFor('tsk_terminal_synthetic')!).includes('Claim'), false);
    assert.equal(cardFor(lost)!.getAttribute('data-execution-state'), null, 'execution state is carried via dataset rather than a fake interactive control');
    assert.equal(cardFor(lost)!.dataset.executionState, 'awaiting_takeover');
  } finally {
    await fixture.close();
  }
});

test('browser: whole-card click and keyboard open details while title, description, subtask, review, claim, and keyboard targets stay independent', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, agent } = fixture;
    const parent = await fixture.createTask({ kind: 'goal', title: 'Card parent', description: 'Parent description' });
    const child = await fixture.createTask({ kind: 'task', title: 'Card child', parentId: parent });
    const openTask = await fixture.createTask({ kind: 'task', title: 'Card open', description: 'Open description' });
    const claimTaskId = await fixture.createTask({ kind: 'task', title: 'Card claimable' });
    const childLease = await fixture.claim(child, 30);
    const review = await requestJson(url, 'PATCH', `/api/tasks/${child}`, {
      token: agent.token, body: { leaseToken: childLease.token, status: 'review' },
    });
    assert.equal(review.status, 200, review.text);
    const tasks = await fixture.listTasks();

    const detailGets: string[] = [];
    const claimPosts: string[] = [];
    let claimOverride = false;
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        const pathname = new URL(fetchUrl).pathname;
        if (method === 'GET' && pathname.startsWith('/api/tasks/')) detailGets.push(pathname);
        if (method === 'POST' && pathname.endsWith('/claim')) {
          claimPosts.push(pathname);
          if (claimOverride) {
            const id = pathname.split('/')[3];
            return jsonResponse({
              task: { ...tasks.find((task) => task.id === id), id, assignee: { id: agent.id, name: agent.name, role: 'worker' } },
              lease: {
                token: 'offclock_lease_test', expiresAt: new Date(Date.now() + 30_000).toISOString(), generation: 1, leaseSeconds: 30,
              },
            });
          }
        }
        return null;
      },
    });
    browser.renderBoard(tasks);
    const columns = browser.document.getElementById('board-columns')!;
    const cards = columns.querySelectorAll('.task-card');
    const cardFor = (id: string) => cards.find((card) => card.dataset.taskId === id)!;
    const parentCard = cardFor(parent);
    assert.ok(parentCard);
    assert.equal(parentCard.tagName.toLowerCase(), 'article', 'the card is not a nested button');
    assert.equal(parentCard.getAttribute('tabindex'), '0');
    assert.equal(parentCard.getAttribute('role'), 'group');
    assert.equal(parentCard.getAttribute('aria-label'), 'Open details for Card parent');
    const css = await readFile(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
    assert.match(css, /\.task-card:focus-visible \{/);

    // Non-interactive card area opens detail once.
    await parentCard.dispatch('click');
    assert.equal(browser.document.getElementById('modal-root')!.hidden, false);
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Card parent');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${parent}`).length, 1);
    browser.closeModal();

    // Title button remains its own control: click bubbles to the card but does not open twice.
    detailGets.length = 0;
    await parentCard.querySelector('.task-title-btn')!.click();
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Card parent');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${parent}`).length, 1, 'title click opens exactly once');
    browser.closeModal();

    // Description is non-interactive card area.
    detailGets.length = 0;
    const openCard = cardFor(openTask);
    await openCard.querySelector('.task-desc')!.click();
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Card open');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${openTask}`).length, 1);
    browser.closeModal();

    // Subtask mini button opens the child, not the parent.
    detailGets.length = 0;
    await parentCard.querySelector('.subtask-mini')!.click();
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Card child');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${child}`).length, 1);
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${parent}`).length, 0);
    browser.closeModal();

    // Review footer button opens the detail exactly once.
    detailGets.length = 0;
    const childCard = cardFor(child);
    const reviewButton = childCard.querySelectorAll('button').find((button: any) => button.textContent.trim() === 'Review');
    assert.ok(reviewButton, 'review control remains its own button');
    await reviewButton.click();
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Card child');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${child}`).length, 1);
    browser.closeModal();

    // Keyboard: Enter/Space on the card opens; key events originating in children do not.
    detailGets.length = 0;
    await parentCard.pressKey('Enter');
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Card parent');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${parent}`).length, 1);
    browser.closeModal();
    detailGets.length = 0;
    await parentCard.pressKey(' ');
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Card parent');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${parent}`).length, 1);
    browser.closeModal();
    detailGets.length = 0;
    await parentCard.querySelector('.task-desc')!.pressKey('Enter');
    assert.equal(browser.document.getElementById('modal-root')!.hidden, true, 'Enter on a child element does not trigger the card');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${parent}`).length, 0);

    // Claim button inside an agent card claims once without opening detail.
    browser.state.actor = { kind: 'agent', id: agent.id, name: agent.name, role: 'worker' };
    claimOverride = true;
    browser.renderBoard([...tasks, { ...tasks.find((task) => task.id === claimTaskId)! }]);
    const refreshedColumns = browser.document.getElementById('board-columns')!;
    const claimCard = refreshedColumns.querySelectorAll('.task-card').find((card: any) => card.dataset.taskId === claimTaskId)!;
    const claimButton = claimCard.querySelectorAll('button').find((button: any) => button.textContent.trim() === 'Claim');
    assert.ok(claimButton, 'unclaimed card offers claim to agents');
    detailGets.length = 0;
    await claimButton.click();
    assert.equal(claimPosts.filter((pathname) => pathname === `/api/tasks/${claimTaskId}/claim`).length, 1);
    assert.equal(browser.document.getElementById('modal-root')!.hidden, true, 'claiming does not also open the detail');
    assert.equal(detailGets.filter((pathname) => pathname === `/api/tasks/${claimTaskId}`).length, 0);
    assert.equal(browser.state.leaseTokens.get(claimTaskId)?.token, 'offclock_lease_test');
    assert.ok(adminToken);
  } finally {
    await fixture.close();
  }
});

test('manual away recording is removed: no entry UI, no client calls, no styles or copy, brand intact', async () => {
  const html = await readFile(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /offclock-entry-hint|offclock-start-btn|offclock-panel/);
  assert.match(html, /offclock/, 'the offclock brand remains');

  const app = await readFile(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.doesNotMatch(app, /\/api\/offclock/);
  for (const name of ['setOffclockState', 'loadOffclock', 'startOffclock', 'endOffclock', 'offclockStat', 'offclockTaskCard', 'offclockSection', 'renderOffclock']) {
    assert.doesNotMatch(app, new RegExp(name), `app.js must not define ${name}`);
  }
  assert.doesNotMatch(app, /state\.offclock\b|offclockRequest|offclockMutationRequest/);
  // The unrelated approve generation fence survives the removal.
  assert.ok(app.includes('expectedLeaseGeneration: task.leaseGeneration'), 'Approve still sends the displayed generation');

  const css = await readFile(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.offclock-/);

  for (const locale of ['en', 'zh']) {
    assert.equal(stringKeys(locale).some((key: string) => key.startsWith('offclock.') || key.startsWith('board.offclock')), false, `${locale} dictionary has no away-recording keys`);
  }
  assert.ok(stringKeys('en').includes('app.title'));
  assert.ok(stringKeys('zh').includes('app.title'));
});

function createChatBrowser(options: {
  actor: BrowserActor;
  session?: { id?: string; userId?: string; username?: string; role?: string } | null;
}) {
  const browser = createTaskDetailBrowser({
    baseUrl: 'http://127.0.0.1:9',
    cookie: '',
    actor: options.actor,
    sessionId: options.session?.id ?? null,
    session: options.session ?? null,
  });
  browser.state.view = 'chat';
  browser.state.tasks = [];
  browser.state.chat = {
    conversations: [],
    activeId: null,
    messages: [],
    nextCursor: 0,
    prevCursor: 0,
    hasMore: false,
    hasBefore: false,
    drafts: {},
    taskLinks: {},
    sendKeys: {},
    sending: {},
    historyEpoch: 0,
    initialRequest: null,
    readPending: null,
    polling: false,
    loading: false,
    loadingOlder: false,
    loaded: true,
  };
  return browser;
}

test('browser chat group: header drops comma member lists, roster shows trusted self name, accurate creator identity, roles, same names, and creator-left', async () => {
  const adminMember = { kind: 'admin', agentId: null, name: 'admin' };
  const keeper = { kind: 'member', agentId: null, userId: 'usr_keeper', name: 'keeper' };
  const sameA = { kind: 'member', agentId: null, userId: 'usr_a', name: 'same' };
  const sameB = { kind: 'member', agentId: null, userId: 'usr_b', name: 'same' };
  const agentMember = { kind: 'agent', agentId: 'agt_1', name: 'demo-agent' };
  const conversation: Record<string, any> = {
    id: 'chat_g',
    kind: 'group',
    name: '研发组',
    createdBy: sameB,
    members: [adminMember, keeper, sameA, sameB, agentMember],
    groupLevel: 'G3',
    frozen: false,
    representatives: [],
    unreadCount: 0,
    mentionCount: 0,
    lastReadSeq: 0,
    lastMessage: null,
  };
  const browser = createChatBrowser({
    actor: { kind: 'admin', id: 'admin', name: 'admin', role: 'admin' },
    session: { id: 'ses_1', userId: 'usr_admin', username: 'tester', role: 'admin' },
  });
  browser.state.chat.conversations = [conversation];
  browser.state.chat.activeId = 'chat_g';
  browser.state.chat.drafts = { chat_g: '未发送的群聊草稿' };
  browser.renderChat();
  const paneText = browser.chatPaneText();
  assert.match(paneText, /研发组/);
  assert.match(paneText, /Group chat/);
  assert.match(paneText, /5 members/);
  assert.match(paneText, /G3/);
  assert.doesNotMatch(paneText, /admin, keeper|keeper, same|same, demo-agent/, 'top header must not comma-join member names');
  const membersButton = browser.document.querySelector('#chat-members-btn');
  assert.ok(membersButton);
  assert.equal(membersButton.tagName.toLowerCase(), 'button');
  assert.equal(membersButton.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(membersButton.textContent.trim(), '5 members');
  const chatInput = browser.document.querySelector('#chat-input');
  assert.equal(chatInput?.value, '未发送的群聊草稿', 'chat draft renders normally');

  await membersButton.click();
  assert.equal(browser.document.getElementById('modal-title')!.textContent, '研发组 · 5 members');
  const roster = browser.document.querySelector('.chat-roster-list')!;
  assert.equal(roster.tagName.toLowerCase(), 'ul');
  assert.equal(roster.getAttribute('tabindex'), '0', 'the scrollable roster is keyboard-focusable');
  const rows = roster.querySelectorAll('.chat-roster-row');
  assert.equal(rows.length, 5);
  const rowByKey = (key: string) => rows.find((row) => row.dataset.memberKey === key)!;
  const selfRow = rowByKey('admin');
  assert.match(selfRow.textContent, /tester/, 'own row shows the trusted session registered name, not the shared admin name');
  assert.doesNotMatch(selfRow.querySelector('.chat-roster-name')!.textContent, /^admin$/);
  assert.match(selfRow.textContent, /Admin/);
  assert.match(selfRow.textContent, /You/);
  assert.equal(selfRow.dataset.self, 'true');
  assert.equal(selfRow.dataset.creator, 'false', 'viewer is not defaulted as creator');
  assert.equal(rowByKey('member:usr_b').dataset.creator, 'true', 'creator matches by stable user id even with duplicate names');
  assert.equal(rowByKey('member:usr_a').dataset.creator, 'false', 'same-name non-creator is not marked');
  assert.match(rowByKey('member:usr_b').textContent, /Creator/);
  assert.doesNotMatch(rowByKey('member:usr_a').textContent, /Creator/);
  assert.match(rowByKey('member:usr_keeper').textContent, /Member/);
  assert.match(rowByKey('agt_1').textContent, /Agent/);
  browser.closeModal();
  assert.equal(browser.state.chat.drafts.chat_g, '未发送的群聊草稿');
  assert.equal(browser.state.chat.activeId, 'chat_g');

  // A group created by the admin marks the admin identity as creator while
  // still showing the viewer's trusted registered name.
  conversation.createdBy = adminMember;
  browser.renderChat();
  await browser.document.querySelector('#chat-members-btn')!.click();
  const adminCreatorRows = browser.document.querySelector('.chat-roster-list')!.querySelectorAll('.chat-roster-row');
  const adminSelfCreatorRow = adminCreatorRows.find((row) => row.dataset.memberKey === 'admin')!;
  assert.equal(adminSelfCreatorRow.dataset.creator, 'true');
  assert.equal(adminSelfCreatorRow.dataset.self, 'true');
  assert.match(adminSelfCreatorRow.textContent, /tester/);
  assert.equal(adminCreatorRows.filter((row) => row.dataset.creator === 'true').length, 1);
  browser.closeModal();

  // Creator left the group: still labeled accurately without pretending the viewer is creator.
  conversation.createdBy = { kind: 'member', agentId: null, userId: 'usr_gone', name: 'ghost' };
  browser.renderChat();
  await browser.document.querySelector('#chat-members-btn')!.click();
  const leftRoster = browser.document.querySelector('.chat-roster-list')!;
  const leftRows = leftRoster.querySelectorAll('.chat-roster-row');
  assert.equal(leftRows.length, 6, 'creator-left row is added alongside current members');
  const leftCreator = leftRows.find((row) => row.dataset.memberKey === 'member:usr_gone')!;
  assert.ok(leftCreator);
  assert.equal(leftCreator.dataset.creator, 'true');
  assert.equal(leftCreator.dataset.self, 'false');
  assert.match(leftCreator.textContent, /ghost/);
  assert.match(leftCreator.textContent, /Creator/);
  assert.match(leftCreator.textContent, /No longer in group/);
  assert.ok(leftRows.filter((row) => row.dataset.creator === 'true').length === 1);
  assert.match(browser.bodyText(), /The group creator is no longer a member of this group/);
  browser.closeModal();

  // Member self row uses trusted session registered name; creator identity is stable by userId.
  const memberBrowser = createChatBrowser({
    actor: { kind: 'member', id: 'mbr_1', name: 'stored-old', userId: 'usr_keeper', role: 'member' },
    session: { id: 'ses_2', userId: 'usr_keeper', username: 'keeper-registered', role: 'member' },
  });
  const memberConversation = {
    ...conversation,
    id: 'chat_m',
    name: '成员群',
    createdBy: sameB,
    members: [
      { kind: 'member', agentId: null, userId: 'usr_keeper', name: 'stored-old' },
      { kind: 'member', agentId: null, userId: 'usr_b', name: 'same' },
      { kind: 'member', agentId: null, userId: 'usr_a', name: 'same' },
    ],
    groupLevel: 'G1',
  };
  memberBrowser.state.chat.conversations = [memberConversation];
  memberBrowser.state.chat.activeId = 'chat_m';
  memberBrowser.renderChat();
  await memberBrowser.document.querySelector('#chat-members-btn')!.click();
  const memberRows = memberBrowser.document.querySelector('.chat-roster-list')!.querySelectorAll('.chat-roster-row');
  const memberSelfRow = memberRows.find((row) => row.dataset.memberKey === 'member:usr_keeper')!;
  assert.equal(memberSelfRow.dataset.self, 'true');
  assert.equal(memberSelfRow.querySelector('.chat-roster-name')!.textContent, 'keeper-registered');
  assert.doesNotMatch(memberSelfRow.textContent, /stored-old/);
  assert.match(memberSelfRow.textContent, /You/);
  assert.equal(memberRows.find((row) => row.dataset.memberKey === 'member:usr_b')!.dataset.creator, 'true');
  assert.equal(memberRows.find((row) => row.dataset.memberKey === 'member:usr_a')!.dataset.creator, 'false');
  memberBrowser.closeModal();

  // Direct chats keep a compact header and their two-person roster, preserving drafts.
  const directBrowser = createChatBrowser({
    actor: { kind: 'admin', id: 'admin', name: 'admin', role: 'admin' },
    session: { id: 'ses_3', userId: 'usr_admin', username: 'tester', role: 'admin' },
  });
  directBrowser.state.chat.conversations = [{
    id: 'chat_d', kind: 'direct', name: null, createdBy: adminMember, members: [adminMember, keeper],
    groupLevel: null, frozen: false, representatives: [], unreadCount: 0, mentionCount: 0, lastReadSeq: 0, lastMessage: null,
  }];
  directBrowser.state.chat.activeId = 'chat_d';
  directBrowser.state.chat.drafts = { chat_d: 'direct draft' };
  directBrowser.renderChat();
  const directPane = directBrowser.chatPaneText();
  assert.match(directPane, /keeper/);
  assert.match(directPane, /Direct chat/);
  assert.match(directPane, /2 members/);
  assert.doesNotMatch(directPane, /admin, keeper/);
  assert.equal(directBrowser.document.querySelector('#chat-input')?.value, 'direct draft');
  await directBrowser.document.querySelector('#chat-members-btn')!.click();
  const directRows = directBrowser.document.querySelector('.chat-roster-list')!.querySelectorAll('.chat-roster-row');
  assert.equal(directRows.length, 2);
  assert.ok(directRows.every((row) => row.dataset.creator === 'false'), 'direct conversations do not invent a group creator marker');
  directBrowser.closeModal();
  assert.equal(directBrowser.state.chat.drafts.chat_d, 'direct draft');
  assert.equal(directBrowser.state.chat.activeId, 'chat_d');
});

test('browser chat: 100-person UI fixture renders a scrollable roster with long names and both locales; server cap stays 50', async () => {
  const longName = 'very-long-member-name-'.repeat(8) + 'end';
  const members: Array<Record<string, any>> = [
    { kind: 'admin', agentId: null, name: 'admin' },
  ];
  for (let index = 0; index < 99; index += 1) {
    if (index % 11 === 0) {
      members.push({ kind: 'agent', agentId: `agt_${index}`, name: `agent-${index}` });
    } else if (index === 1) {
      members.push({ kind: 'member', agentId: null, userId: 'usr_long', name: longName });
    } else if (index === 2 || index === 3) {
      members.push({ kind: 'member', agentId: null, userId: `usr_same_${index}`, name: 'same-name' });
    } else {
      members.push({ kind: 'member', agentId: null, userId: `usr_${index}`, name: `member-${index}` });
    }
  }
  assert.equal(members.length, 100);
  const conversation = {
    id: 'chat_100',
    kind: 'group',
    name: '百人群夹具',
    createdBy: members[2],
    members,
    groupLevel: 'G3',
    frozen: false,
    representatives: [],
    unreadCount: 0,
    mentionCount: 0,
    lastReadSeq: 0,
    lastMessage: null,
  };
  const browser = createChatBrowser({
    actor: { kind: 'admin', id: 'admin', name: 'admin', role: 'admin' },
    session: { id: 'ses_100', userId: 'usr_admin', username: 'tester', role: 'admin' },
  });
  browser.state.chat.conversations = [conversation];
  browser.state.chat.activeId = 'chat_100';
  browser.state.chat.drafts = { chat_100: '百人草稿' };
  browser.renderChat();
  const paneText = browser.chatPaneText();
  assert.match(paneText, /百人群夹具/);
  assert.match(paneText, /100 members/);
  assert.doesNotMatch(paneText, /admin, /, '100-member header has no comma-joined names');
  assert.equal(browser.document.querySelector('#chat-input')?.value, '百人草稿');
  await browser.document.querySelector('#chat-members-btn')!.click();
  const roster = browser.document.querySelector('.chat-roster-list')!;
  const rows = roster.querySelectorAll('.chat-roster-row');
  assert.equal(rows.length, 100, 'the UI roster is not truncated to the 50-member server cap');
  assert.ok(roster.textContent.includes(longName), 'long names are rendered in full');
  assert.equal(rows.filter((row) => row.querySelector('.chat-roster-name')!.textContent === 'same-name').length, 2);
  assert.equal(rows.filter((row) => row.dataset.creator === 'true').length, 1);
  assert.equal(roster.getAttribute('tabindex'), '0');
  browser.closeModal();
  assert.equal(browser.state.chat.drafts.chat_100, '百人草稿');

  // Chinese locale updates the compact header and roster entry.
  browser.state.locale = 'zh';
  browser.renderChat();
  const zhPane = browser.chatPaneText();
  assert.match(zhPane, /百人群夹具/);
  assert.match(zhPane, /群聊/);
  assert.match(zhPane, /100 人/);
  const zhMembersButton = browser.document.querySelector('#chat-members-btn')!;
  assert.match(zhMembersButton.getAttribute('aria-label') ?? '', /查看成员（100）/);
  await zhMembersButton.click();
  assert.equal(browser.document.querySelector('.chat-roster-list')!.querySelectorAll('.chat-roster-row').length, 100);
  assert.match(browser.bodyText(), /成员/);
  browser.closeModal();

  // Static layout guarantees for scrolling, keyboard focus, long names, and narrow screens.
  const css = await readFile(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
  const rosterCss = css.slice(css.indexOf('.chat-roster-list {'), css.indexOf('.chat-roster-row {'));
  assert.match(rosterCss, /max-height:/);
  assert.match(rosterCss, /overflow-y:\s*auto/);
  assert.match(rosterCss, /:focus-visible/);
  const nameCss = css.slice(css.indexOf('.chat-roster-name {'), css.indexOf('.chat-roster-tags {'));
  assert.match(nameCss, /overflow-wrap:\s*anywhere/);
  assert.match(css, /\.chat-pane-head \{[^}]*flex-wrap:\s*wrap/s);
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*\.chat-pane-head \{[\s\S]*flex-direction:\s*column/);

  // Server capacity remains the documented 50-person limit.
  const chatSource = await readFile(path.join(REPO_ROOT, 'src', 'chat.ts'), 'utf8');
  assert.match(chatSource, /const MAX_MEMBERS = 50;/);
});

test('browser publish flow: level explanations, qualification reasons, independent group settings, explicit self authorization, draft retention, and task creation', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, keeper } = fixture;
    const groupId = await fixture.createGroupAsAdmin('研发组', [{ kind: 'agent', agentId: fixture.agent.id }]);
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
    });
    await browser.openCreateTaskModal({ kind: 'goal' });
    const publishText = browser.bodyText();
    assert.match(publishText, /Group capacity vs task authorization/);
    assert.match(publishText, /Group capacity \(G1\/G2\/G3\)/);
    assert.match(publishText, /Task authorization \(L1\/L2\/L3\)/);
    assert.match(publishText, /Priority \(high\/normal\/low\) only affects ordering/);
    assert.equal(browser.findButton('Authorize representative (business decisions)'), undefined, 'governance is not inline in the publish form');
    assert.equal(browser.findSelect(browser.tr('governance.levelLabel')), undefined);

    const titleInput = browser.findById('create-title')!;
    const descriptionInput = browser.findById('create-description')!;
    const prioritySelect = browser.findById('create-priority')!;
    const authSelect = browser.findById('create-auth')!;
    const groupSelect = browser.findById('create-group')!;
    titleInput.value = '验收交接';
    descriptionInput.value = '完成登录页并验证错误提示';
    setSelectValue(prioritySelect, 'high');
    setSelectValue(authSelect, 'L3');
    setSelectValue(groupSelect, groupId);
    await groupSelect.dispatch('change');
    const blockedText = browser.tr('create.groupLevelInsufficient', { name: '研发组', groupLevel: 'G1', taskLevel: 'L3' });
    assert.ok(browser.bodyText().includes(blockedText), 'publish form explains why the group is not qualified');
    assert.ok(browser.findById('create-group-settings-btn'), 'publish flow offers a visible settings entry');
    await browser.clickButton(browser.tr('create.submitGoal'));
    assert.ok(browser.bodyText().includes(blockedText));
    assert.equal((await requestJson<{ tasks: unknown[] }>(url, 'GET', '/api/tasks', { token: adminToken })).data.tasks.length, 0);
    assert.equal(browser.findById('create-title')?.value, '验收交接', 'blocked submit preserves the draft');
    assert.equal(browser.findById('create-description')?.value, '完成登录页并验证错误提示');
    assert.equal(browser.findById('create-priority')?.value, 'high');
    assert.equal(browser.findById('create-auth')?.value, 'L3');

    await browser.findById('create-group-settings-btn')!.click();
    assert.match(browser.document.getElementById('modal-title')!.textContent, /Group settings · 研发组/);
    const settingsText = browser.bodyText();
    assert.match(settingsText, /Admin governs the system/);
    assert.match(settingsText, /Creating or joining a group, or being an admin, never grants representative decision rights/);
    assert.match(settingsText, /These actions are separate/);
    assert.match(settingsText, /Changing group capacity applies to the whole group/);
    assert.match(settingsText, /Signed-in account: tester \(admin\)/);
    assert.match(settingsText, /Group membership: in the group/);
    assert.match(settingsText, /Representative grant: not authorized/);
    assert.match(settingsText, /Missing conditions: explicit representative authorization/);
    const selfAuthorize = browser.findById('governance-authorize-self');
    assert.ok(selfAuthorize, 'admin can explicitly authorize their own human account');
    assert.equal(selfAuthorize.textContent.trim(), 'Authorize my human account (tester) as representative');
    assert.match(browser.bodyText(), /This only grants representative status/);

    const beforeAuth = await requestJson<{ group: Record<string, any> }>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(beforeAuth.data.group.groupLevel, 'G1');
    assert.equal(beforeAuth.data.group.representatives.length, 0);
    assert.equal(beforeAuth.data.group.memberCount, 2);

    await selfAuthorize.click();
    const afterAuth = await requestJson<{ group: Record<string, any> }>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(afterAuth.data.group.groupLevel, 'G1', 'authorizing self never upgrades the group');
    assert.equal(afterAuth.data.group.memberCount, 2, 'authorizing self never adds members implicitly');
    assert.equal(afterAuth.data.group.representatives.length, 1);
    assert.equal(afterAuth.data.group.representatives[0].kind, 'human');
    assert.equal(afterAuth.data.group.representatives[0].effective, true);
    assert.match(browser.bodyText(), /Representative grant: authorized and effective/);
    assert.match(browser.bodyText(), /Missing conditions: none/);
    assert.equal(browser.findById('governance-authorize-self'), undefined, 'authorize entry disappears once effective');
    assert.ok(browser.findButton(browser.tr('governance.revoke')), 'revoke stays available in the representative list');

    const levelSelect = browser.findSelect(browser.tr('governance.levelLabel'))!;
    assert.ok(levelSelect);
    setSelectValue(levelSelect, 'G3');
    await browser.clickButton(browser.tr('governance.levelSubmit'));
    const afterLevel = await requestJson<{ group: Record<string, any> }>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(afterLevel.data.group.groupLevel, 'G3');
    assert.equal(afterLevel.data.group.frozen, false);
    assert.equal(afterLevel.data.group.representatives.length, 1);

    await browser.clickButton(browser.tr('governance.settingsDone'));
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Publish a goal');
    assert.equal(browser.findById('create-title')?.value, '验收交接', 'returning keeps the title draft');
    assert.equal(browser.findById('create-description')?.value, '完成登录页并验证错误提示');
    assert.equal(browser.findById('create-priority')?.value, 'high');
    assert.equal(browser.findById('create-auth')?.value, 'L3');
    assert.equal(browser.findById('create-group')?.value, groupId, 'returning keeps the responsible group');
    const readyText = browser.tr('create.groupQualified', { name: '研发组', level: 'G3', taskLevel: 'L3' });
    assert.ok(browser.bodyText().includes(readyText), 'returning refreshes group qualification');
    assert.equal(browser.bodyText().includes(blockedText), false, 'stale group qualification error is cleared after settings return');
    await browser.clickButton(browser.tr('create.submitGoal'));
    const created = await requestJson<{ tasks: Array<Record<string, any>> }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(created.data.tasks.length, 1);
    const task = created.data.tasks[0]!;
    assert.equal(task.title, '验收交接');
    assert.equal(task.description, '完成登录页并验证错误提示');
    assert.equal(task.priority, 'high');
    assert.equal(task.authorizationLevel, 'L3');
    assert.equal(task.responsibleGroupId, groupId);
    assert.equal(task.status, 'open');

    // Non-admin publish flow shows qualification but no group settings entry or governance actions.
    const memberGroup = await fixture.createGroupAsAdmin('成员发布组', [{ kind: 'member', username: 'keeper' }]);
    const memberBrowser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: keeper.cookie,
      actor: keeper.actor,
      sessionId: keeper.session.id,
      session: keeper.session,
    });
    await memberBrowser.openCreateTaskModal({ kind: 'task' });
    const memberGroupSelect = memberBrowser.findById('create-group')!;
    setSelectValue(memberGroupSelect, memberGroup);
    await memberGroupSelect.dispatch('change');
    assert.equal(memberBrowser.findById('create-group-settings-btn'), undefined, 'members cannot open admin group settings');
    assert.ok(memberBrowser.bodyText().includes(memberBrowser.tr('create.groupSettingsAdminOnly')));
    assert.ok(memberBrowser.bodyText().includes(memberBrowser.tr('create.groupQualified', { name: '成员发布组', level: 'G1', taskLevel: 'L1' })));
    assert.equal(memberBrowser.findButton('Authorize representative (business decisions)'), undefined);
  } finally {
    await fixture.close();
  }
});

test('browser publish flow: cancel preserves draft and refreshes qualification; server-side group failure keeps the draft and exact error before recovery', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin } = fixture;
    const groupId = await fixture.createGroupAsAdmin('取消与失败组', [{ kind: 'agent', agentId: fixture.agent.id }]);
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
    });
    await browser.openCreateTaskModal({ kind: 'goal' });
    browser.findById('create-title')!.value = '取消后的草稿';
    browser.findById('create-description')!.value = '保留描述';
    setSelectValue(browser.findById('create-priority')!, 'low');
    setSelectValue(browser.findById('create-auth')!, 'L2');
    const groupSelect = browser.findById('create-group')!;
    setSelectValue(groupSelect, groupId);
    await groupSelect.dispatch('change');
    assert.ok(browser.bodyText().includes(browser.tr('create.groupLevelInsufficient', { name: '取消与失败组', groupLevel: 'G1', taskLevel: 'L2' })));
    await browser.findById('create-group-settings-btn')!.click();
    await browser.findById('governance-authorize-self')!.click();
    const levelSelect = browser.findSelect(browser.tr('governance.levelLabel'))!;
    setSelectValue(levelSelect, 'G2');
    await browser.clickButton(browser.tr('governance.levelSubmit'));

    await browser.clickButton(browser.tr('governance.settingsCancel'));
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Publish a goal');
    assert.equal(browser.findById('create-title')?.value, '取消后的草稿', 'cancel returning keeps title draft');
    assert.equal(browser.findById('create-description')?.value, '保留描述');
    assert.equal(browser.findById('create-priority')?.value, 'low');
    assert.equal(browser.findById('create-auth')?.value, 'L2');
    assert.equal(browser.findById('create-group')?.value, groupId);
    assert.ok(
      browser.bodyText().includes(browser.tr('create.groupQualified', { name: '取消与失败组', level: 'G2', taskLevel: 'L2' })),
      'cancel returning refreshes group qualification',
    );
    assert.equal((await requestJson<{ tasks: unknown[] }>(url, 'GET', '/api/tasks', { token: adminToken })).data.tasks.length, 0);

    // Group changes externally before submit: server rejects; the UI refreshes qualification without losing the draft.
    const revoke = await requestJson<{ group: { frozen: boolean } }>(url, 'DELETE', `/api/groups/${groupId}/representatives/human/${admin.session.userId}`, { token: adminToken });
    assert.equal(revoke.status, 200, revoke.text);
    assert.equal(revoke.data.group.frozen, true);
    await browser.clickButton(browser.tr('create.submitGoal'));
    assert.ok(browser.bodyText().includes(browser.tr('create.groupErrorFrozen')), 'the server group error is shown accurately');
    assert.ok(browser.bodyText().includes(browser.tr('create.groupFrozenReason', {
      name: '取消与失败组', reason: browser.tr('freeze.no_effective_human_representative'),
    })), 'group qualification is refreshed after the failed submit');
    assert.equal(browser.findById('create-title')?.value, '取消后的草稿', 'failed submit keeps the draft');
    assert.equal(browser.findById('create-description')?.value, '保留描述');
    assert.equal(browser.findById('create-priority')?.value, 'low');
    assert.equal(browser.findById('create-auth')?.value, 'L2');
    assert.equal(browser.findById('create-group')?.value, groupId);
    assert.equal((await requestJson<{ tasks: unknown[] }>(url, 'GET', '/api/tasks', { token: adminToken })).data.tasks.length, 0);

    // Recovery: authorize self again from settings, return, and publish the preserved draft.
    await browser.findById('create-group-settings-btn')!.click();
    assert.ok(browser.findById('governance-authorize-self'), 'frozen group still offers the explicit self authorization');
    await browser.findById('governance-authorize-self')!.click();
    await browser.clickButton(browser.tr('governance.settingsDone'));
    assert.equal(browser.findById('create-title')?.value, '取消后的草稿');
    assert.ok(browser.bodyText().includes(browser.tr('create.groupQualified', { name: '取消与失败组', level: 'G2', taskLevel: 'L2' })));
    await browser.clickButton(browser.tr('create.submitGoal'));
    const tasks = await requestJson<{ tasks: Array<Record<string, any>> }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(tasks.data.tasks.length, 1);
    assert.equal(tasks.data.tasks[0]?.title, '取消后的草稿');
    assert.equal(tasks.data.tasks[0]?.description, '保留描述');
    assert.equal(tasks.data.tasks[0]?.priority, 'low');
    assert.equal(tasks.data.tasks[0]?.authorizationLevel, 'L2');
    assert.equal(tasks.data.tasks[0]?.responsibleGroupId, groupId);
  } finally {
    await fixture.close();
  }
});

test('browser acceptance steps 4-6: interrupted detail -> takeover -> 75% -> revoke/freeze -> explicit re-authorize -> takeover -> 100% with L3 formal status intact', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, agent } = fixture;
    const groupId = await fixture.createGroupAsAdmin('研发组', [{ kind: 'agent', agentId: agent.id }]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const taskId = await fixture.createTask({
      kind: 'goal',
      title: '验收交接',
      description: '完成登录页并验证错误提示',
      authorizationLevel: 'L3',
      responsibleGroupId: groupId,
    });
    const lease = await fixture.claim(taskId, 30);
    await fixture.progress(taskId, lease.token, {
      progress: 60, message: '登录页已完成', remainingWork: '验证错误提示', resourceRefs: ['repo://demo/login'],
    });
    fixture.expireLease(taskId);

    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
    });
    await browser.openTaskDetail(taskId);
    const interrupted = browser.bodyText();
    assert.match(interrupted, /Formal statusOpen/);
    assert.match(interrupted, /Execution statusInterrupted · awaiting human takeover/);
    assert.match(interrupted, /Execution interrupted — human takeover required/);
    assert.match(interrupted, /demo-agent/);
    assert.match(interrupted, /60%/);
    assert.match(interrupted, /研发组/);
    assert.ok(browser.findButton('Take over'));

    await browser.clickButton('Take over');
    assert.match(browser.bodyText(), /Assigneetester/);
    let form = browser.progressForm();
    assert.ok(form, 'human takeover exposes the progress form');
    let note = form.querySelector('textarea')!;
    let percent = form.querySelector('input[type="number"]')!;
    note.value = '真人已复核登录页';
    percent.value = '75';
    await browser.clickButton('Add update');
    const after75 = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(after75.status, 'open');
    assert.equal(after75.progress, 75);
    assert.equal(after75.executor.name, 'tester');
    assert.match(browser.bodyText(), /75%/);

    const stale = await requestJson<any>(url, 'POST', `/api/tasks/${taskId}/progress`, {
      token: agent.token, body: { leaseToken: lease.token, progress: 10, message: '旧执行者测试' },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error.code, 'stale_lease');
    await browser.refreshOpenTaskDetail();
    assert.equal((await fixture.getDetail(taskId, admin.cookie)).progress, 75);
    assert.match(browser.bodyText(), /75%/);

    // Revoke the last effective human representative from task detail governance.
    assert.ok(browser.findButton(browser.tr('governance.revoke')));
    await browser.clickButton(browser.tr('governance.revoke'));
    const frozenState = await requestJson<{ group: { frozen: boolean } }>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(frozenState.data.group.frozen, true);
    const frozenTask = await fixture.getDetail(taskId, admin.cookie);
    assert.ok(frozenTask.frozenAt);
    assert.equal(frozenTask.progress, 75);
    assert.equal(frozenTask.executionState, 'frozen');
    assert.match(browser.bodyText(), /Task frozen — execution and changes are blocked/);
    assert.match(browser.bodyText(), /75%/);
    assert.equal(browser.progressForm(), undefined, 'frozen tasks expose no progress form');
    assert.equal(browser.findButton('Take over'), undefined, 'frozen tasks expose no takeover');
    const bearerWrite = await requestJson<any>(url, 'PATCH', `/api/tasks/${taskId}`, {
      token: adminToken, body: { note: '管理员绕过尝试', progress: 90 },
    });
    assert.equal(bearerWrite.status, 409);
    assert.equal(bearerWrite.data.error.code, 'task_frozen');
    assert.equal((await fixture.getDetail(taskId, admin.cookie)).progress, 75);

    // Re-authorize explicitly from the task detail self panel; take over again; finish at 100%.
    const selfAuthorize = browser.findById('governance-authorize-self');
    assert.ok(selfAuthorize, 'task detail governance offers explicit self re-authorization');
    await selfAuthorize.click();
    const restoredGroup = await requestJson<{ group: { frozen: boolean; groupLevel: string } }>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(restoredGroup.data.group.frozen, false);
    assert.equal(restoredGroup.data.group.groupLevel, 'G3');
    const restoredTask = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(restoredTask.executor, null, 're-authorization does not auto-restore execution');
    assert.equal(restoredTask.executionState, 'awaiting_takeover');
    assert.equal(restoredTask.status, 'open');
    assert.match(browser.bodyText(), /Execution statusInterrupted · awaiting human takeover/);
    assert.ok(browser.findButton('Take over'), 'takeover entry appears again after re-authorization');

    await browser.clickButton('Take over');
    form = browser.progressForm();
    assert.ok(form, 'second takeover restores the progress form');
    note = form.querySelector('textarea')!;
    percent = form.querySelector('input[type="number"]')!;
    note.value = '恢复后验证通过';
    percent.value = '100';
    await browser.clickButton('Add update');
    const finalDetail = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(finalDetail.status, 'open', '100% never auto-completes an L3 task');
    assert.equal(finalDetail.progress, 100);
    assert.equal(finalDetail.executor.name, 'tester');
    assert.equal(finalDetail.executionState, 'human');
    const ordered = finalDetail.progressLog
      .filter((entry: any) => entry.progress !== null && !String(entry.message).startsWith('Taken over by '))
      .map((entry: any) => `${entry.progress}:${entry.message}`);
    assert.deepEqual(ordered, [
      '60:登录页已完成',
      '75:真人已复核登录页',
      '100:恢复后验证通过',
    ]);
    assert.match(browser.bodyText(), /Formal statusOpen/);
    assert.match(browser.bodyText(), /Execution statusHuman working/);
    assert.match(browser.bodyText(), /100%/);
    const summary = await fixture.getSummary(taskId);
    assert.equal(summary.executionState, 'human');
    assert.equal(summary.status, 'open');
  } finally {
    await fixture.close();
  }
});

test('browser: lease renewal reschedules the timer, concurrent polls do not duplicate requests, and a stale takeover click reconciles to the winner', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, keeper, agent } = fixture;
    const groupId = await fixture.createGroupAsAdmin('并发与续租组', [
      { kind: 'member', username: 'keeper' },
      { kind: 'agent', agentId: agent.id },
    ]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await authorize(fixture, groupId, 'human', keeper.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const taskId = await fixture.createTask({ title: '并发交接', authorizationLevel: 'L3', responsibleGroupId: groupId });
    const lease = await fixture.claim(taskId, 30);

    let getCalls = 0;
    let activeGets = 0;
    let maxConcurrent = 0;
    let delayNext = false;
    let gate: PromiseWithResolvers<void> | null = null;
    let delayedCount = 0;
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        const pathname = new URL(fetchUrl).pathname;
        if (method !== 'GET' || pathname !== `/api/tasks/${taskId}`) return null;
        getCalls += 1;
        activeGets += 1;
        maxConcurrent = Math.max(maxConcurrent, activeGets);
        const requestGate = delayNext && gate ? gate : null;
        if (requestGate) {
          delayNext = false;
          delayedCount += 1;
        }
        return (async () => {
          try {
            if (requestGate) await requestGate.promise;
            return await globalThis.fetch(fetchUrl, { method: 'GET', headers: init.headers as Record<string, string> });
          } finally {
            activeGets -= 1;
          }
        })();
      },
    });
    await browser.openTaskDetail(taskId);
    const initialTimers = browser.timeouts().filter((item) => item.delay > 5_000);
    assert.equal(initialTimers.length, 1);
    const oldDelay = initialTimers[0]!.delay;

    // Concurrent auto polls are serialized: the second call queues instead of issuing a duplicate request.
    delayNext = true;
    gate = Promise.withResolvers<void>();
    delayedCount = 0;
    const firstPoll = browser.refreshOpenTaskDetail();
    await waitFor(() => delayedCount >= 1, 'first poll delayed');
    const callsDuringFirst = getCalls;
    const secondPoll = browser.refreshOpenTaskDetail();
    assert.equal(await secondPoll, false, 'a concurrent poll queues without issuing another request');
    assert.equal(getCalls, callsDuringFirst, 'no duplicate overlapping task GET');
    gate.resolve();
    await firstPoll;
    await waitFor(() => getCalls >= callsDuringFirst + 1, 'queued poll runs after the first resolves');
    assert.equal(maxConcurrent, 1, 'task detail GETs never overlap');

    // Renewing the lease externally extends the open detail and replaces the expiry timer.
    const renewed = await requestJson<{ lease: { expiresAt: string; generation: number } }>(url, 'POST', `/api/tasks/${taskId}/renew`, {
      token: agent.token, body: { leaseToken: lease.token, leaseSeconds: 120 },
    });
    assert.equal(renewed.status, 200, renewed.text);
    delayNext = false;
    gate = null;
    await browser.refreshOpenTaskDetail();
    const renewedTimers = browser.timeouts().filter((item) => item.delay > 5_000);
    assert.equal(renewedTimers.length, 1, 'the old expiry timer is cleared and replaced');
    assert.ok(renewedTimers[0]!.delay > oldDelay + 10_000, 'the new timer waits for the renewed expiry');
    assert.match(browser.bodyText(), /Leaseactive/);
    assert.equal(browser.findButton('Take over'), undefined, 'renewed active lease still blocks takeover');

    // Expire, then let another authorized representative win the race before this stale tab clicks Take over.
    fixture.expireLease(taskId);
    delayNext = false;
    gate = null;
    await browser.refreshOpenTaskDetail();
    assert.ok(browser.findButton('Take over'), 'admin sees the takeover entry after expiry');
    const lost = await fixture.getDetail(taskId, admin.cookie);
    const winner = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/takeover`, keeper.cookie, {
      expectedLeaseGeneration: lost.leaseGeneration,
    });
    assert.equal(winner.status, 200, winner.text);
    assert.equal(winner.data.task.executor.name, 'keeper');
    await browser.clickButton('Take over');
    // The stale click is rejected, then the dialog refreshes to the winner's authoritative state.
    assert.equal(browser.findButton('Take over'), undefined, 'stale takeover entry disappears after conflict reconciliation');
    assert.match(browser.bodyText(), /Assigneekeeper|Human executorkeeper/);
    assert.match(browser.bodyText(), /Execution statusHuman working/);
    assert.equal(browser.document.getElementById('modal-root')!.hidden, false, 'the dialog reconciles instead of closing');
    const final = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(final.executor.name, 'keeper');
    assert.equal(final.leaseGeneration, winner.data.task.leaseGeneration);
  } finally {
    await fixture.close();
  }
});

test('browser: auto refresh keeps only edited metadata drafts, untouched fields show new server values, and metadata PATCH sends only changed fields', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin } = fixture;
    const taskId = await fixture.createTask({
      kind: 'task',
      title: 'Original title',
      description: 'Original description',
      priority: 'normal',
    });
    const patchBodies: Array<Record<string, unknown>> = [];
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && new URL(fetchUrl).pathname === `/api/tasks/${taskId}`) {
          patchBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        return null;
      },
    });
    await browser.openTaskDetail(taskId);
    const modalBody = browser.document.getElementById('modal-body')!;
    const titleInput = () => modalBody.querySelector('[data-draft-key="detail-edit-title"]')!;
    const descInput = () => modalBody.querySelector('[data-draft-key="detail-edit-description"]')!;
    const prioritySelect = () => modalBody.querySelector('[data-draft-key="detail-edit-priority"]')!;
    assert.equal(titleInput().value, 'Original title');
    assert.equal(descInput().value, 'Original description');
    assert.equal(prioritySelect().value, 'normal');

    // Reviewer reproducer: the user edits only the description; another actor
    // changes the title before an auto refresh. The untouched title field must
    // take the new server title, and saving must not PATCH the old title back.
    modalBody.querySelector('.details-panel')!.open = true;
    const unrelatedNote = modalBody.querySelector('[data-draft-key="detail-progress-note"]')!;
    unrelatedNote.value = 'unrelated progress note';
    const firstDesc = descInput();
    firstDesc.value = 'My draft description';
    firstDesc.setSelectionRange(3, 7);
    browser.document.activeElement = firstDesc;
    const otherTitle = await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { title: 'Other new title' },
    });
    assert.equal(otherTitle.status, 200, otherTitle.text);
    await browser.refreshOpenTaskDetail();
    assert.equal(titleInput().value, 'Other new title', 'untouched title reflects the new server value');
    assert.equal(descInput().value, 'My draft description', 'edited description draft is preserved');
    assert.equal(prioritySelect().value, 'normal');
    assert.equal(browser.document.getElementById('modal-body')!.querySelector('.details-panel')!.open, true);
    assert.equal(browser.document.activeElement, descInput(), 'focus returns to the edited field');
    assert.equal(descInput().selectionStart, 3);
    assert.equal(descInput().selectionEnd, 7);
    await browser.clickButton('Save details');
    assert.deepEqual(patchBodies, [{ description: 'My draft description' }], 'metadata PATCH sends only the changed field');
    const afterFirstSave = await fixture.getSummary(taskId);
    assert.equal(afterFirstSave.title, 'Other new title', 'the other actor title is not overwritten');
    assert.equal(afterFirstSave.description, 'My draft description');
    assert.equal(afterFirstSave.priority, 'normal');
    assert.equal(
      browser.document.getElementById('modal-body')!.querySelector('[data-draft-key="detail-progress-note"]')!.value,
      'unrelated progress note',
      'a successful metadata save keeps unrelated progress-note draft',
    );
    await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { description: 'Server after save desc' },
    });
    await browser.refreshOpenTaskDetail();
    assert.equal(descInput().value, 'Server after save desc', 'the submitted description draft does not revive');
    assert.equal(
      browser.document.getElementById('modal-body')!.querySelector('[data-draft-key="detail-progress-note"]')!.value,
      'unrelated progress note',
      'unrelated progress-note draft still survives another refresh',
    );

    // Consecutive refreshes keep a real title draft while every untouched
    // field (description, priority) follows the latest server values.
    patchBodies.length = 0;
    await browser.openTaskDetail(taskId);
    const secondTitle = titleInput();
    secondTitle.value = 'My title draft';
    secondTitle.setSelectionRange(2, 5);
    browser.document.activeElement = secondTitle;
    let other = await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { description: 'Other desc v1' },
    });
    assert.equal(other.status, 200, other.text);
    await browser.refreshOpenTaskDetail();
    assert.equal(titleInput().value, 'My title draft');
    assert.equal(descInput().value, 'Other desc v1');
    assert.equal(prioritySelect().value, 'normal');
    assert.equal(browser.document.activeElement, titleInput());
    assert.equal(titleInput().selectionStart, 2);
    assert.equal(titleInput().selectionEnd, 5);

    other = await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { description: 'Other desc v2', priority: 'high' },
    });
    assert.equal(other.status, 200, other.text);
    await browser.refreshOpenTaskDetail();
    assert.equal(titleInput().value, 'My title draft', 'dirty title survives a consecutive refresh');
    assert.equal(descInput().value, 'Other desc v2', 'untouched description updates on consecutive refresh');
    assert.equal(prioritySelect().value, 'high', 'untouched priority reflects the new server value');
    assert.equal(browser.document.activeElement, titleInput());
    await browser.clickButton('Save details');
    assert.deepEqual(patchBodies, [{ title: 'My title draft' }], 'only title is submitted');
    const afterSecondSave = await fixture.getSummary(taskId);
    assert.equal(afterSecondSave.title, 'My title draft');
    assert.equal(afterSecondSave.description, 'Other desc v2');
    assert.equal(afterSecondSave.priority, 'high');
    await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { title: 'Server title after save' },
    });
    await browser.refreshOpenTaskDetail();
    assert.equal(titleInput().value, 'Server title after save', 'the submitted title draft does not revive');

    // Saving with no edits sends no PATCH at all.
    patchBodies.length = 0;
    await browser.openTaskDetail(taskId);
    await browser.clickButton('Save details');
    assert.deepEqual(patchBodies, [], 'no-op metadata save sends no request');
  } finally {
    await fixture.close();
  }
});

test('browser: untouched progress percentage follows server updates, real progress/note drafts survive consecutive refreshes, and reports only send changed progress', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, admin } = fixture;
    const groupId = await fixture.createGroupAsAdmin('进度草稿组', [{ kind: 'agent', agentId: fixture.agent.id }]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const taskId = await fixture.createTask({ title: '进度草稿任务', authorizationLevel: 'L3', responsibleGroupId: groupId });
    const lease = await fixture.claim(taskId, 30);
    await fixture.progress(taskId, lease.token, { progress: 40, message: 'agent forty' });
    fixture.expireLease(taskId);
    const lost = await fixture.getDetail(taskId, admin.cookie);
    const take = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/takeover`, admin.cookie, {
      expectedLeaseGeneration: lost.leaseGeneration,
    });
    assert.equal(take.status, 200, take.text);

    const progressBodies: Array<Record<string, unknown>> = [];
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method === 'POST' && new URL(fetchUrl).pathname === `/api/tasks/${taskId}/progress`) {
          progressBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        return null;
      },
    });
    await browser.openTaskDetail(taskId);
    const progressControls = () => {
      const form = browser.progressForm()!;
      return {
        note: form.querySelector('textarea')!,
        percent: form.querySelector('input[type="number"]')!,
      };
    };
    let controls = progressControls();
    assert.equal(controls.percent.value, '40');

    // The user types only a note; the untouched percentage must follow a
    // server-side progress change instead of restoring the old 40%.
    controls.note.value = 'only note draft';
    controls.note.setSelectionRange(2, 6);
    browser.document.activeElement = controls.note;
    let external = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/progress`, admin.cookie, {
      progress: 65, message: 'server progress 65',
    });
    assert.equal(external.status, 200, external.text);
    await browser.refreshOpenTaskDetail();
    const oldNote = controls.note;
    controls = progressControls();
    assert.notEqual(controls.note, oldNote, 'the refresh redrew the form');
    assert.equal(controls.note.value, 'only note draft', 'typed note draft is preserved');
    assert.equal(controls.percent.value, '65', 'untouched percentage takes the new server value, not the stale 40');
    assert.equal(browser.document.activeElement, controls.note);
    assert.equal(controls.note.selectionStart, 2);
    assert.equal(controls.note.selectionEnd, 6);
    assert.match(browser.bodyText(), /Progress65%/);

    progressBodies.length = 0;
    await browser.clickButton('Add update');
    assert.deepEqual(progressBodies, [{ message: 'only note draft' }], 'unchanged progress is omitted from the report');
    let afterNote = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(afterNote.progress, 65, 'the untouched field did not overwrite server progress');
    assert.ok(afterNote.progressLog.some((entry: any) => entry.message === 'only note draft' && entry.progress === 65));
    controls = progressControls();
    assert.equal(controls.note.value, '', 'the successfully submitted note does not revive');
    assert.equal(controls.percent.value, '65');
    external = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/progress`, admin.cookie, {
      progress: 67, message: 'server progress 67',
    });
    assert.equal(external.status, 200, external.text);
    await browser.refreshOpenTaskDetail();
    controls = progressControls();
    assert.equal(controls.note.value, '', 'submitted note stays empty after another refresh');
    assert.equal(controls.percent.value, '67', 'after submit the fresh server percentage is shown');

    // Now the user intentionally edits both fields; both drafts survive two
    // consecutive refreshes and the edited percentage is submitted.
    controls = progressControls();
    controls.note.value = 'second draft';
    controls.percent.value = '80';
    browser.document.activeElement = controls.note;
    external = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/progress`, admin.cookie, {
      progress: 70, message: 'server progress 70',
    });
    assert.equal(external.status, 200, external.text);
    await browser.refreshOpenTaskDetail();
    controls = progressControls();
    assert.equal(controls.note.value, 'second draft');
    assert.equal(controls.percent.value, '80', 'edited percentage draft is preserved');
    assert.equal(browser.document.activeElement, controls.note);
    assert.match(browser.bodyText(), /Progress70%/);

    external = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/progress`, admin.cookie, {
      progress: 75, message: 'server progress 75',
    });
    assert.equal(external.status, 200, external.text);
    await browser.refreshOpenTaskDetail();
    controls = progressControls();
    assert.equal(controls.note.value, 'second draft', 'note draft survives consecutive refreshes');
    assert.equal(controls.percent.value, '80', 'edited percentage survives consecutive refresh baseline changes');
    assert.equal(browser.document.activeElement, controls.note);
    assert.match(browser.bodyText(), /Progress75%/);

    progressBodies.length = 0;
    await browser.clickButton('Add update');
    assert.deepEqual(progressBodies, [{ message: 'second draft', progress: 80 }], 'the edited percentage is submitted');
    const final = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(final.progress, 80);
    assert.ok(final.progressLog.some((entry: any) => entry.message === 'second draft' && entry.progress === 80));
    external = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/progress`, admin.cookie, {
      progress: 85, message: 'server progress 85',
    });
    assert.equal(external.status, 200, external.text);
    await browser.refreshOpenTaskDetail();
    controls = progressControls();
    assert.equal(controls.note.value, '', 'submitted note stays cleared');
    assert.equal(controls.percent.value, '85', 'the submitted 80% draft does not revive over a newer server value');
  } finally {
    await fixture.close();
  }
});

test('browser metadata CRLF normalization uses the initialized control value as baseline and same dirty check on submit', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin } = fixture;
    const crlfDescription = '第一行\r\n第二行';
    const taskId = await fixture.createTask({
      kind: 'task',
      title: 'CRLF title',
      description: crlfDescription,
      priority: 'normal',
    });
    const initial = await fixture.getSummary(taskId);
    assert.equal(initial.description, crlfDescription, 'server stored CRLF description');
    const patchBodies: Array<Record<string, unknown>> = [];
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && new URL(fetchUrl).pathname === `/api/tasks/${taskId}`) {
          patchBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        return null;
      },
    });
    await browser.openTaskDetail(taskId);
    const modalBody = browser.document.getElementById('modal-body')!;
    const titleInput = () => modalBody.querySelector('[data-draft-key="detail-edit-title"]')!;
    const descInput = () => modalBody.querySelector('[data-draft-key="detail-edit-description"]')!;
    assert.equal(descInput().value, '第一行\n第二行', 'textarea normalizes CRLF to LF like a browser');
    assert.equal(descInput().dataset.draftBase, '第一行\n第二行', 'baseline uses the normalized control value');

    // Another actor changes only the title; auto refresh must not treat the
    // untouched CRLF description as a user draft.
    await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { title: 'CRLF other title' },
    });
    await browser.refreshOpenTaskDetail();
    assert.equal(titleInput().value, 'CRLF other title');
    assert.equal(descInput().value, '第一行\n第二行');
    await browser.clickButton('Save details');
    assert.deepEqual(patchBodies, [], 'untouched CRLF description is not misdetected as dirty');

    // Dirty title draft survives a refresh where another actor changes the
    // CRLF description; submit reuses the same baselines and sends only title.
    titleInput().value = 'My CRLF title';
    await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { description: '外部更新\r\n第二行' },
    });
    await browser.refreshOpenTaskDetail();
    assert.equal(titleInput().value, 'My CRLF title', 'title draft preserved');
    assert.equal(descInput().value, '外部更新\n第二行', 'untouched CRLF description reflects normalized new server value');
    assert.equal(descInput().dataset.draftBase, '外部更新\n第二行');
    await browser.clickButton('Save details');
    assert.deepEqual(patchBodies, [{ title: 'My CRLF title' }], 'only the changed title is submitted');
    const after = await fixture.getSummary(taskId);
    assert.equal(after.title, 'My CRLF title');
    assert.equal(after.description, '外部更新\r\n第二行', 'server CRLF description is untouched');
    patchBodies.length = 0;
    await browser.clickButton('Save details');
    assert.deepEqual(patchBodies, [], 'a second no-op save still sends nothing');
  } finally {
    await fixture.close();
  }
});

test('browser: drafts survive frozen controls within the same modal session, are never submitted while frozen, and clear on close', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin, agent } = fixture;
    const groupId = await fixture.createGroupAsAdmin('冻结草稿保留组', [{ kind: 'agent', agentId: agent.id }]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const taskId = await fixture.createTask({
      title: '冻结草稿任务',
      description: 'Original desc',
      authorizationLevel: 'L3',
      responsibleGroupId: groupId,
    });
    const lease = await fixture.claim(taskId, 30);
    await fixture.progress(taskId, lease.token, { progress: 40, message: 'agent forty' });
    fixture.expireLease(taskId);
    const lost = await fixture.getDetail(taskId, admin.cookie);
    const take = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/takeover`, admin.cookie, {
      expectedLeaseGeneration: lost.leaseGeneration,
    });
    assert.equal(take.status, 200, take.text);

    const mutations: Array<{ method: string; path: string; body: unknown }> = [];
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        const pathname = new URL(fetchUrl).pathname;
        if (method !== 'GET' && (pathname === `/api/tasks/${taskId}` || pathname.startsWith(`/api/tasks/${taskId}/`))) {
          mutations.push({
            method,
            path: pathname,
            body: init.body === undefined ? null : JSON.parse(String(init.body)),
          });
        }
        return null;
      },
    });
    await browser.openTaskDetail(taskId);
    const modalBody = browser.document.getElementById('modal-body')!;
    const descInput = () => modalBody.querySelector('[data-draft-key="detail-edit-description"]');
    const noteInput = () => modalBody.querySelector('[data-draft-key="detail-progress-note"]');
    assert.ok(descInput());
    assert.ok(noteInput());
    descInput()!.value = 'description draft kept';
    noteInput()!.value = 'progress note draft kept';
    browser.document.activeElement = noteInput()!;
    const beforeFreeze = await fixture.getDetail(taskId, admin.cookie);
    const logsBefore = beforeFreeze.progressLog.length;

    // Revoke the last representative: controls disappear; drafts stay in the modal session only.
    const revoke = await requestJson<{ group: { frozen: boolean } }>(url, 'DELETE', `/api/groups/${groupId}/representatives/human/${admin.session.userId}`, { token: adminToken });
    assert.equal(revoke.status, 200, revoke.text);
    assert.equal(revoke.data.group.frozen, true);
    await browser.refreshOpenTaskDetail();
    assert.match(browser.bodyText(), /Task frozen — execution and changes are blocked/);
    assert.equal(browser.progressForm(), undefined, 'no progress form while frozen');
    assert.equal(descInput(), null, 'no description editor while frozen');
    assert.equal(noteInput(), null);
    assert.equal(mutations.length, 0, 'no draft was submitted while frozen');
    assert.equal(browser.state.taskDetail.drafts['detail-edit-description']?.value, 'description draft kept');
    assert.equal(browser.state.taskDetail.drafts['detail-progress-note']?.value, 'progress note draft kept');
    let server = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(server.description, 'Original desc');
    assert.equal(server.progress, 40);
    assert.equal(server.progressLog.length, logsBefore);

    // A second refresh while still frozen must not discard the hidden drafts.
    await browser.refreshOpenTaskDetail();
    assert.equal(browser.state.taskDetail.drafts['detail-edit-description']?.value, 'description draft kept');
    assert.equal(browser.state.taskDetail.drafts['detail-progress-note']?.value, 'progress note draft kept');
    assert.equal(mutations.length, 0);

    // Unfreeze: metadata editor returns with the description draft; progress
    // form is still absent until a fresh takeover, and its draft is retained.
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await browser.refreshOpenTaskDetail();
    assert.equal(browser.progressForm(), undefined, 're-authorization does not restore execution');
    assert.equal(descInput()?.value, 'description draft kept');
    assert.equal(browser.state.taskDetail.drafts['detail-progress-note']?.value, 'progress note draft kept');
    server = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(server.description, 'Original desc', 'draft is not auto-submitted on unfreeze');
    assert.equal(server.progress, 40);

    // Fresh takeover returns the progress form with both drafts intact, and
    // still does not submit either draft on its own.
    await browser.clickButton('Take over');
    assert.ok(browser.progressForm());
    assert.equal(noteInput()?.value, 'progress note draft kept');
    assert.equal(descInput()?.value, 'description draft kept');
    server = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(server.description, 'Original desc');
    assert.equal(server.progress, 40);

    // Submitting the progress note clears that submitted draft (no revival)
    // while keeping the unrelated metadata description draft.
    noteInput()!.value = 'submitted note';
    mutations.length = 0;
    await browser.clickButton('Add update');
    let controls = browser.progressForm()!;
    assert.equal(controls.querySelector('textarea')!.value, '', 'submitted note does not revive');
    assert.equal(controls.querySelector('input[type="number"]')!.value, '40');
    assert.equal(descInput()?.value, 'description draft kept', 'unrelated description draft survives progress submit');
    server = await fixture.getDetail(taskId, admin.cookie);
    assert.equal(server.progress, 40);
    assert.ok(server.progressLog.some((entry: any) => entry.message === 'submitted note'));
    assert.equal(server.description, 'Original desc');
    assert.deepEqual(mutations.map((item) => item.path), [`/api/tasks/${taskId}/progress`]);
    assert.equal('progress' in (mutations[0]!.body as Record<string, unknown>), false);

    // Another auto refresh: submitted note stays gone; unrelated description draft stays.
    await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { title: 'Server changed title' },
    });
    await browser.refreshOpenTaskDetail();
    assert.equal(noteInput()?.value, '');
    assert.equal(descInput()?.value, 'description draft kept');
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Server changed title');

    // Closing clears the modal-session draft store; reopening shows server values.
    browser.closeModal();
    assert.equal(Object.keys(browser.state.taskDetail.drafts).length, 0);
    await browser.openTaskDetail(taskId);
    assert.equal(descInput()?.value, 'Original desc');
    assert.equal(noteInput()?.value, '');
  } finally {
    await fixture.close();
  }
});

test('browser: drafts clear on task switch, identity change, and close rather than leaking across modal sessions', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, admin } = fixture;
    const taskA = await fixture.createTask({ kind: 'task', title: 'Task A', description: 'A server desc' });
    const taskB = await fixture.createTask({ kind: 'task', title: 'Task B', description: 'B server desc' });
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
    });
    const descInput = () => browser.document.getElementById('modal-body')!.querySelector('[data-draft-key="detail-edit-description"]');
    await browser.openTaskDetail(taskA);
    descInput()!.value = 'A draft';
    await browser.openTaskDetail(taskB);
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Task B');
    assert.equal(descInput()?.value, 'B server desc');
    assert.equal(Object.keys(browser.state.taskDetail.drafts).length, 0);

    await browser.openTaskDetail(taskA);
    assert.equal(descInput()?.value, 'A server desc', 'switching away did not keep the old task draft');
    descInput()!.value = 'A draft before identity change';
    browser.state.actor = { ...browser.state.actor, userId: 'usr_other_identity' };
    await browser.refreshOpenTaskDetail();
    assert.equal(browser.document.getElementById('modal-title')!.textContent, 'Task A');
    assert.equal(Object.keys(browser.state.taskDetail.drafts).length, 0);
    assert.equal(descInput()?.value, 'A server desc', 'identity change discards the previous identity drafts');

    descInput()!.value = 'A draft before close';
    browser.closeModal();
    assert.equal(Object.keys(browser.state.taskDetail.drafts).length, 0);
    await browser.openTaskDetail(taskA);
    assert.equal(descInput()?.value, 'A server desc', 'closing discards the modal-session drafts');
  } finally {
    await fixture.close();
  }
});

test('browser: formal-status and subtask actions preserve unrelated drafts while submitted controls do not revive', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, admin, agent } = fixture;
    const groupId = await fixture.createGroupAsAdmin('操作草稿保留组', [{ kind: 'agent', agentId: agent.id }]);
    await authorize(fixture, groupId, 'human', admin.session.userId);
    await setGroupLevel(fixture, groupId, 'G3');
    const createExecuted = async (title: string) => {
      const taskId = await fixture.createTask({ title, description: 'Server desc', authorizationLevel: 'L3', responsibleGroupId: groupId });
      await fixture.claim(taskId, 30);
      fixture.expireLease(taskId);
      const lost = await fixture.getDetail(taskId, admin.cookie);
      const take = await fixture.cookieRequest('POST', `/api/tasks/${taskId}/takeover`, admin.cookie, {
        expectedLeaseGeneration: lost.leaseGeneration,
      });
      assert.equal(take.status, 200, take.text);
      return taskId;
    };
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
    });
    const body = () => browser.document.getElementById('modal-body')!;
    const descInput = () => body().querySelector('[data-draft-key="detail-edit-description"]')!;
    const noteInput = () => body().querySelector('[data-draft-key="detail-progress-note"]')!;

    // Formal-status apply keeps unrelated description and note drafts; the
    // submitted formal-status selection draft is cleared.
    const formalTask = await createExecuted('Formal draft task');
    await browser.openTaskDetail(formalTask);
    descInput().value = 'formal desc draft';
    noteInput().value = 'formal note draft';
    const formalSelect = body().querySelector('[data-draft-key="detail-formal-status"]')!;
    setSelectValue(formalSelect, 'review');
    await browser.clickButton(browser.tr('detail.formalApply'));
    assert.equal((await fixture.getSummary(formalTask)).status, 'review');
    assert.equal(descInput().value, 'formal desc draft', 'description draft survives formal-status apply');
    assert.equal(noteInput().value, 'formal note draft', 'note draft survives formal-status apply');
    assert.equal('detail-formal-status' in browser.state.taskDetail.drafts, false, 'submitted formal selection draft is cleared');
    browser.closeModal();

    // Adding a subtask clears the submitted subtask input while keeping an
    // unrelated progress-note draft.
    const subtaskTask = await createExecuted('Subtask draft task');
    await browser.openTaskDetail(subtaskTask);
    noteInput().value = 'note for subtask action';
    const subtaskInput = body().querySelector('[data-draft-key="detail-subtask-title"]')!;
    subtaskInput.value = 'child draft';
    await browser.clickButton(browser.tr('detail.addSubtask'));
    const withChild = await fixture.getSummary(subtaskTask);
    assert.equal(withChild.children.length, 1);
    assert.equal(withChild.children[0].title, 'child draft');
    assert.equal(body().querySelector('[data-draft-key="detail-subtask-title"]')!.value, '', 'submitted subtask input is cleared');
    assert.equal(noteInput().value, 'note for subtask action', 'unrelated note draft survives subtask add');
    assert.equal('detail-subtask-title' in browser.state.taskDetail.drafts, false);
  } finally {
    await fixture.close();
  }
});

test('browser: progress write settlement survives overlapping delayed detail GETs; late GET cannot revive submitted note or stale percentage', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin } = fixture;
    const taskId = await fixture.createTask({ kind: 'task', title: 'Overlap GET task', description: 'Original desc' });
    let taskGetCount = 0;
    let firstProgressGetWaiting = false;
    const releaseFirstGet = Promise.withResolvers<void>();
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method !== 'GET' || new URL(fetchUrl).pathname !== `/api/tasks/${taskId}`) return null;
        taskGetCount += 1;
        if (taskGetCount === 2) {
          firstProgressGetWaiting = true;
          return (async () => {
            await releaseFirstGet.promise;
            return globalThis.fetch(fetchUrl, { method: 'GET', headers: init.headers as Record<string, string> });
          })();
        }
        return null;
      },
    });
    await browser.openTaskDetail(taskId);
    assert.equal(taskGetCount, 1);
    let controls = browser.progressForm()!;
    controls.querySelector('textarea')!.value = 'overlap note';
    controls.querySelector('input[type="number"]')!.value = '80';
    const progressClick = browser.clickButton('Add update');
    await waitFor(() => firstProgressGetWaiting, 'progress refresh GET delayed');
    // Write confirmation settles before the delayed GET can win or lose.
    assert.equal(browser.progressForm()!.querySelector('textarea')!.value, '', 'submitted note is cleared at write confirmation');
    assert.equal(browser.progressForm()!.querySelector('input[type="number"]')!.value, '80');

    // A second form saves while the first progress detail GET is still pending.
    const modalBody = browser.document.getElementById('modal-body')!;
    const descInput = () => modalBody.querySelector('[data-draft-key="detail-edit-description"]')!;
    descInput().value = 'Desc saved while GET1 pending';
    await browser.clickButton('Save details');
    assert.equal(taskGetCount, 3, 'second (description) detail GET completed first');
    assert.equal(browser.progressForm()!.querySelector('textarea')!.value, '');
    assert.equal(browser.progressForm()!.querySelector('input[type="number"]')!.value, '80');
    assert.equal(descInput().value, 'Desc saved while GET1 pending');

    releaseFirstGet.resolve();
    await progressClick;
    const finalTask = await fixture.getSummary(taskId);
    assert.equal(finalTask.progress, 80);
    assert.ok(finalTask.progressLog.some((entry: any) => entry.message === 'overlap note'));
    assert.equal(finalTask.description, 'Desc saved while GET1 pending');
    assert.equal(browser.progressForm()!.querySelector('textarea')!.value, '', 'late GET1 did not restore the old note');
    assert.equal(browser.progressForm()!.querySelector('input[type="number"]')!.value, '80', 'percentage follows server value');
    assert.equal(descInput().value, 'Desc saved while GET1 pending');
  } finally {
    await fixture.close();
  }
});

test('browser: progress writing/new input during write and GET waits is preserved, including reverting percentage to the old baseline', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin } = fixture;

    // During the write request: note continues typing and percentage goes back to old baseline 0.
    const writeTask = await fixture.createTask({ kind: 'task', title: 'Write wait task' });
    let postWaiting = false;
    let gatePost = true;
    const releasePost = Promise.withResolvers<void>();
    const writeBrowser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && gatePost && new URL(fetchUrl).pathname === `/api/tasks/${writeTask}`) {
          const payload = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
          if ('note' in payload) {
            gatePost = false;
            postWaiting = true;
            return (async () => {
              await releasePost.promise;
              return globalThis.fetch(fetchUrl, {
                method: 'PATCH',
                headers: init.headers as Record<string, string>,
                body: init.body,
              });
            })();
          }
        }
        return null;
      },
    });
    await writeBrowser.openTaskDetail(writeTask);
    let form = writeBrowser.progressForm()!;
    form.querySelector('textarea')!.value = 'submit one';
    form.querySelector('input[type="number"]')!.value = '80';
    const writeClick = writeBrowser.clickButton('Add update');
    await waitFor(() => postWaiting, 'progress POST delayed');
    form = writeBrowser.progressForm()!;
    form.querySelector('textarea')!.value = 'edited during write';
    form.querySelector('input[type="number"]')!.value = '0';
    releasePost.resolve();
    await writeClick;
    let controls = {
      note: writeBrowser.progressForm()!.querySelector('textarea')!,
      percent: writeBrowser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'edited during write', 'new input typed during write is kept');
    assert.equal(controls.percent.value, '0', 'reverting to the pre-submit baseline counts as new input');
    let server = await fixture.getSummary(writeTask);
    assert.equal(server.progress, 80);
    assert.ok(server.progressLog.some((entry: any) => entry.message === 'submit one'));
    await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(writeTask)}`, {
      token: adminToken, body: { title: 'Write wait task renamed' },
    });
    await writeBrowser.refreshOpenTaskDetail();
    controls = {
      note: writeBrowser.progressForm()!.querySelector('textarea')!,
      percent: writeBrowser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'edited during write');
    assert.equal(controls.percent.value, '0');

    // During the GET wait after write confirmation: note clears first, then new typing/old baseline value is kept.
    const getTask = await fixture.createTask({ kind: 'task', title: 'GET wait task' });
    let getCount = 0;
    let getWaiting = false;
    const releaseGet = Promise.withResolvers<void>();
    const getBrowser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method !== 'GET' || new URL(fetchUrl).pathname !== `/api/tasks/${getTask}`) return null;
        getCount += 1;
        if (getCount === 2) {
          getWaiting = true;
          return (async () => {
            await releaseGet.promise;
            return globalThis.fetch(fetchUrl, { method: 'GET', headers: init.headers as Record<string, string> });
          })();
        }
        return null;
      },
    });
    await getBrowser.openTaskDetail(getTask);
    form = getBrowser.progressForm()!;
    form.querySelector('textarea')!.value = 'submit two';
    form.querySelector('input[type="number"]')!.value = '70';
    const getClick = getBrowser.clickButton('Add update');
    await waitFor(() => getWaiting, 'progress refresh GET delayed');
    form = getBrowser.progressForm()!;
    assert.equal(form.querySelector('textarea')!.value, '', 'settled note cleared before GET resolves');
    assert.equal(form.querySelector('input[type="number"]')!.value, '70');
    form.querySelector('textarea')!.value = 'typed during GET wait';
    form.querySelector('input[type="number"]')!.value = '0';
    releaseGet.resolve();
    await getClick;
    controls = {
      note: getBrowser.progressForm()!.querySelector('textarea')!,
      percent: getBrowser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'typed during GET wait', 'new input during GET wait survives redraw');
    assert.equal(controls.percent.value, '0', 'old baseline value typed during GET wait is treated as new input');
    server = await fixture.getSummary(getTask);
    assert.equal(server.progress, 70);
    assert.ok(server.progressLog.some((entry: any) => entry.message === 'submit two'));
    await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(getTask)}`, {
      token: adminToken, body: { title: 'GET wait task renamed' },
    });
    await getBrowser.refreshOpenTaskDetail();
    controls = {
      note: getBrowser.progressForm()!.querySelector('textarea')!,
      percent: getBrowser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'typed during GET wait');
    assert.equal(controls.percent.value, '0');
  } finally {
    await fixture.close();
  }
});

test('browser: failed progress write keeps the original draft and starts no refresh', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, adminToken, admin } = fixture;
    const taskId = await fixture.createTask({ kind: 'task', title: 'Failed write task' });
    let taskGets = 0;
    let failPost = true;
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        const pathname = new URL(fetchUrl).pathname;
        if (method === 'GET' && pathname === `/api/tasks/${taskId}`) taskGets += 1;
        if (method === 'PATCH' && failPost && pathname === `/api/tasks/${taskId}`) {
          const payload = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
          if ('note' in payload) {
            failPost = false;
            return jsonResponse({ error: { code: 'boom', message: 'progress write failed' } }, 500);
          }
        }
        return null;
      },
    });
    await browser.openTaskDetail(taskId);
    assert.equal(taskGets, 1);
    const form = browser.progressForm()!;
    form.querySelector('textarea')!.value = 'failed draft note';
    form.querySelector('input[type="number"]')!.value = '80';
    await browser.clickButton('Add update');
    assert.match(browser.bodyText(), /progress write failed/);
    assert.equal(taskGets, 1, 'failed write starts no detail refresh');
    let controls = {
      note: browser.progressForm()!.querySelector('textarea')!,
      percent: browser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'failed draft note');
    assert.equal(controls.percent.value, '80');
    let server = await fixture.getSummary(taskId);
    assert.equal(server.progress, 0);
    assert.equal(server.progressLog.length, 0);

    // The failed draft is still a normal draft on a later redraw.
    await requestJson(url, 'PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, {
      token: adminToken, body: { title: 'Failed write task renamed' },
    });
    await browser.refreshOpenTaskDetail();
    controls = {
      note: browser.progressForm()!.querySelector('textarea')!,
      percent: browser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'failed draft note');
    assert.equal(controls.percent.value, '80');
    server = await fixture.getSummary(taskId);
    assert.equal(server.progress, 0);
  } finally {
    await fixture.close();
  }
});

test('browser: old progress requests cannot overwrite new drafts after close/reopen, task identity change, or pending-write reopen', async () => {
  const fixture = await startAcceptanceFixture();
  try {
    const { url, admin } = fixture;

    // 1. Close/reopen same task while old GET1 is pending; new modal drafts stay.
    const getTask = await fixture.createTask({ kind: 'task', title: 'Reopen during GET' });
    let getCount = 0;
    let oldGetWaiting = false;
    const releaseOldGet = Promise.withResolvers<void>();
    const getBrowser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method !== 'GET' || new URL(fetchUrl).pathname !== `/api/tasks/${getTask}`) return null;
        getCount += 1;
        if (getCount === 2) {
          oldGetWaiting = true;
          return (async () => {
            await releaseOldGet.promise;
            return globalThis.fetch(fetchUrl, { method: 'GET', headers: init.headers as Record<string, string> });
          })();
        }
        return null;
      },
    });
    await getBrowser.openTaskDetail(getTask);
    let form = getBrowser.progressForm()!;
    form.querySelector('textarea')!.value = 'old write before reopen';
    form.querySelector('input[type="number"]')!.value = '60';
    const oldProgressClick = getBrowser.clickButton('Add update');
    await waitFor(() => oldGetWaiting, 'old progress GET delayed');
    getBrowser.closeModal();
    await getBrowser.openTaskDetail(getTask);
    let controls = {
      note: getBrowser.progressForm()!.querySelector('textarea')!,
      percent: getBrowser.progressForm()!.querySelector('input[type="number"]')!,
    };
    controls.note.value = 'new draft after reopen';
    controls.percent.value = '90';
    releaseOldGet.resolve();
    await oldProgressClick;
    controls = {
      note: getBrowser.progressForm()!.querySelector('textarea')!,
      percent: getBrowser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'new draft after reopen', 'old pending GET did not clobber reopened draft');
    assert.equal(controls.percent.value, '90');
    assert.equal((await fixture.getSummary(getTask)).progress, 60);
    getBrowser.closeModal();

    // 2. Identity switch while old GET1 is pending; new identity draft stays.
    const identityTask = await fixture.createTask({ kind: 'task', title: 'Identity switch during GET' });
    let idGetCount = 0;
    let idGetWaiting = false;
    const releaseIdGet = Promise.withResolvers<void>();
    const idBrowser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method !== 'GET' || new URL(fetchUrl).pathname !== `/api/tasks/${identityTask}`) return null;
        idGetCount += 1;
        if (idGetCount === 2) {
          idGetWaiting = true;
          return (async () => {
            await releaseIdGet.promise;
            return globalThis.fetch(fetchUrl, { method: 'GET', headers: init.headers as Record<string, string> });
          })();
        }
        return null;
      },
    });
    await idBrowser.openTaskDetail(identityTask);
    form = idBrowser.progressForm()!;
    form.querySelector('textarea')!.value = 'identity old write';
    form.querySelector('input[type="number"]')!.value = '60';
    const idProgressClick = idBrowser.clickButton('Add update');
    await waitFor(() => idGetWaiting, 'identity progress GET delayed');
    idBrowser.state.actor = { ...idBrowser.state.actor, userId: 'usr_other_identity' };
    form = idBrowser.progressForm()!;
    form.querySelector('textarea')!.value = 'new identity draft';
    form.querySelector('input[type="number"]')!.value = '55';
    releaseIdGet.resolve();
    await idProgressClick;
    controls = {
      note: idBrowser.progressForm()!.querySelector('textarea')!,
      percent: idBrowser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'new identity draft', 'old identity GET did not overwrite new draft');
    assert.equal(controls.percent.value, '55');
    idBrowser.closeModal();

    // 3. Close/reopen same task while the progress write POST is pending:
    // old write settles only if the same modal session still owns the drafts.
    const writeTask = await fixture.createTask({ kind: 'task', title: 'Reopen during write' });
    let writePostWaiting = false;
    let gateWritePost = true;
    const releaseWritePost = Promise.withResolvers<void>();
    let writeGets = 0;
    const writeBrowser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: admin.cookie,
      actor: admin.actor,
      sessionId: admin.session.id,
      session: admin.session,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        const pathname = new URL(fetchUrl).pathname;
        if (method === 'GET' && pathname === `/api/tasks/${writeTask}`) writeGets += 1;
        if (method === 'PATCH' && gateWritePost && pathname === `/api/tasks/${writeTask}`) {
          const payload = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
          if ('note' in payload) {
            gateWritePost = false;
            writePostWaiting = true;
            return (async () => {
              await releaseWritePost.promise;
              return globalThis.fetch(fetchUrl, {
                method: 'PATCH',
                headers: init.headers as Record<string, string>,
                body: init.body,
              });
            })();
          }
        }
        return null;
      },
    });
    await writeBrowser.openTaskDetail(writeTask);
    form = writeBrowser.progressForm()!;
    form.querySelector('textarea')!.value = 'write old before reopen';
    form.querySelector('input[type="number"]')!.value = '70';
    const writeClick = writeBrowser.clickButton('Add update');
    await waitFor(() => writePostWaiting, 'progress write delayed');
    writeBrowser.closeModal();
    await writeBrowser.openTaskDetail(writeTask);
    const getsAfterReopen = writeGets;
    form = writeBrowser.progressForm()!;
    form.querySelector('textarea')!.value = 'fresh draft during old write';
    releaseWritePost.resolve();
    await writeClick;
    controls = {
      note: writeBrowser.progressForm()!.querySelector('textarea')!,
      percent: writeBrowser.progressForm()!.querySelector('input[type="number"]')!,
    };
    assert.equal(controls.note.value, 'fresh draft during old write', 'old write settlement skipped after reopen');
    assert.equal(writeGets, getsAfterReopen, 'stale progress refresh did not start a detail GET');
    assert.equal((await fixture.getSummary(writeTask)).progress, 70);
  } finally {
    await fixture.close();
  }
});
