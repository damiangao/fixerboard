import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AccountService } from '../src/auth.ts';
import { BoardService, adminActor } from '../src/board.ts';
import type { Actor, MemberActor } from '../src/board.ts';
import { ChatService } from '../src/chat.ts';
import { HttpError } from '../src/errors.ts';
import { BoardStore } from '../src/store.ts';
import { sha256Hex } from '../src/util.ts';
import {
  REPO_ROOT,
  TEST_ADMIN_TOKEN,
  buildTestConfig,
  cleanupDir,
  makeDomain,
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

function expectHttpError(fn: () => unknown, status: number, code?: string): HttpError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    assert.equal(error.status, status);
    if (code) assert.equal(error.code, code);
    return error;
  }
  assert.fail('Expected function to throw an HttpError');
}

function cookieFrom(response: { headers: Headers }): string {
  const setCookie = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()[0]
    : response.headers.get('set-cookie');
  assert.ok(setCookie, 'expected a Set-Cookie header');
  return (setCookie as string).split(';')[0] as string;
}

function ws(workspaceId: string): Record<string, string> {
  return { 'x-offclock-workspace': workspaceId };
}

interface HumanFixture {
  accounts: AccountService;
  chat: ChatService;
  sessionAdmin: Actor;
  keeper: MemberActor;
  keeper2: MemberActor;
  outsider: MemberActor;
}

async function createHumans(fixture: ReturnType<typeof makeDomain>): Promise<HumanFixture> {
  const nowFn = () => fixture.now();
  const accounts = new AccountService(fixture.store, { now: nowFn });
  const chat = new ChatService(fixture.store, { now: nowFn });
  await accounts.createAdminAccount({ username: 'boss', password: 'BossPassw0rd!' });
  const sessionAdmin = (await accounts.login({ username: 'boss', password: 'BossPassw0rd!' })).actor;
  await accounts.createMember(fixture.admin, { username: 'keeper', password: 'KeeperPassw0rd!' });
  await accounts.createMember(fixture.admin, { username: 'keeper2', password: 'Keeper2Passw0rd!' });
  await accounts.createMember(fixture.admin, { username: 'outsider', password: 'OutsiderPassw0rd!' });
  const keeper = (await accounts.login({ username: 'keeper', password: 'KeeperPassw0rd!' })).actor as MemberActor;
  const keeper2 = (await accounts.login({ username: 'keeper2', password: 'Keeper2Passw0rd!' })).actor as MemberActor;
  const outsider = (await accounts.login({ username: 'outsider', password: 'OutsiderPassw0rd!' })).actor as MemberActor;
  return { accounts, chat, sessionAdmin, keeper, keeper2, outsider };
}

function configureGroup(
  chat: ChatService,
  admin: Actor,
  groupId: string,
  level: 'G1' | 'G2' | 'G3',
  humans: Array<{ userId: string }> = [],
  agents: Array<{ id: string }> = [],
): void {
  for (const human of humans) {
    chat.authorizeRepresentative(admin, groupId, 'human', human.userId);
  }
  for (const agent of agents) {
    chat.authorizeRepresentative(admin, groupId, 'agent', agent.id);
  }
  chat.setGroupLevel(admin, groupId, { groupLevel: level });
}

async function configureGroupHttp(
  url: string,
  adminToken: string,
  groupId: string,
  level: 'G1' | 'G2' | 'G3',
  humans: string[] = [],
  agents: string[] = [],
  headers: Record<string, string> = {},
): Promise<void> {
  for (const userId of humans) {
    const response = await requestJson(url, 'PUT', `/api/groups/${encodeURIComponent(groupId)}/representatives/human/${encodeURIComponent(userId)}`, {
      token: adminToken, headers, body: {},
    });
    assert.equal(response.status, 200, response.text);
  }
  for (const agentId of agents) {
    const response = await requestJson(url, 'PUT', `/api/groups/${encodeURIComponent(groupId)}/representatives/agent/${encodeURIComponent(agentId)}`, {
      token: adminToken, headers, body: {},
    });
    assert.equal(response.status, 200, response.text);
  }
  const levelResponse = await requestJson(url, 'PATCH', `/api/groups/${encodeURIComponent(groupId)}`, {
    token: adminToken, headers, body: { groupLevel: level },
  });
  assert.equal(levelResponse.status, 200, levelResponse.text);
}

const OLD_TASKS_SQL = `CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('goal', 'task')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'blocked', 'review', 'done', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  parent_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('admin', 'agent')),
  created_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  assignee_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  claimed_at TEXT,
  lease_expires_at INTEGER,
  lease_seconds INTEGER,
  lease_token TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  submitted_at TEXT,
  completed_at TEXT,
  completed_by_name TEXT
)`;

const OLD_AGENTS_SQL = `CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  role TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  token_rotated_at TEXT NOT NULL,
  last_seen_at TEXT
)`;

test('old database migrates twice, preserves legacy rows, and keeps legacy lease lifecycle working', () => {
  const dataDir = makeTempDir('offclock-v2-migrate-');
  const OLD_NOW = 1_700_000_000_000;
  const oldIso = new Date(OLD_NOW).toISOString();
  const legacyAgentToken = 'legacy-agent-token';
  const legacyLeaseToken = 'offclock_lease_legacy_token';
  try {
    const dbPath = path.join(dataDir, 'offclock.sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = OFF');
    raw.exec(OLD_AGENTS_SQL);
    raw.exec(OLD_TASKS_SQL);
    raw.prepare(
      `INSERT INTO agents (id, name, role, description, token_hash, created_at, token_rotated_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run('agt_legacy', 'legacy-worker', 'worker', '', sha256Hex(legacyAgentToken), oldIso, oldIso);
    raw.prepare(
      `INSERT INTO tasks (id, kind, title, description, status, priority, progress, parent_id,
         created_by_kind, created_by_agent_id, created_by_name, assignee_agent_id, claimed_at,
         lease_expires_at, lease_seconds, lease_token, lease_generation, created_at, updated_at,
         submitted_at, completed_at, completed_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    ).run(
      'tsk_legacy', 'task', 'Legacy task', 'old body', 'in_progress', 'high', 42,
      'admin', 'admin', 'agt_legacy', oldIso, OLD_NOW + 60_000, 60, legacyLeaseToken, 3, oldIso, oldIso,
    );
    raw.close();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = new BoardStore(dataDir);
      try {
        const cols = (store.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
        for (const required of ['authorization_level', 'responsible_group_id', 'remaining_work', 'resource_refs', 'deadline_at', 'executor_user_id', 'executor_name']) {
          assert.ok(cols.includes(required), `missing ${required} on open ${attempt}`);
        }
        assert.ok(existsSync(dbPath));
        const row = store.get<{
          id: string;
          title: string;
          status: string;
          progress: number;
          authorization_level: string;
          remaining_work: string;
          resource_refs: string;
          deadline_at: number | null;
          executor_user_id: string | null;
          lease_token: string | null;
          lease_generation: number;
        }>('SELECT * FROM tasks WHERE id = ?', 'tsk_legacy');
        assert.equal(row?.title, 'Legacy task');
        assert.equal(row?.status, 'in_progress');
        assert.equal(row?.progress, 42);
        assert.equal(row?.authorization_level, 'L1');
        assert.equal(row?.remaining_work, '');
        assert.equal(row?.resource_refs, '[]');
        assert.equal(row?.deadline_at, null);
        assert.equal(row?.executor_user_id, null);
        assert.equal(row?.lease_token, legacyLeaseToken);
        assert.equal(row?.lease_generation, 3);
        const fk = store.db.prepare('PRAGMA foreign_key_check').all();
        assert.equal(fk.length, 0);
        const integrity = store.db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
        assert.equal(integrity.length, 1);
        assert.equal(integrity[0]?.integrity_check, 'ok');
      } finally {
        store.close();
      }
    }

    // Exercise the migrated legacy row's lease lifecycle, not just a fresh task.
    const store = new BoardStore(dataDir);
    try {
      let clock = OLD_NOW;
      const service = new BoardService(store, { now: () => clock, defaultLeaseSeconds: 60 });
      const admin = adminActor();
      const legacyAgent = service.authenticate(legacyAgentToken);
      assert.ok(legacyAgent && legacyAgent.kind === 'agent');
      assert.equal(legacyAgent.id, 'agt_legacy');

      const initial = service.getTaskDetail(admin, 'tsk_legacy');
      assert.equal(initial.authorizationLevel, 'L1');
      assert.equal(initial.status, 'in_progress');
      assert.equal(initial.leaseActive, true);
      assert.equal(initial.leaseGeneration, 3);

      const renewed = service.renewLease(legacyAgent, 'tsk_legacy', { leaseToken: legacyLeaseToken, leaseSeconds: 120 });
      assert.equal(renewed.task.status, 'in_progress');
      assert.equal(renewed.lease.generation, 3);
      assert.equal(Date.parse(renewed.lease.expiresAt), OLD_NOW + 120_000);

      clock = OLD_NOW + 121_000;
      assert.equal(service.reapExpiredLeases(), 1);
      const afterExpiry = service.getTaskDetail(admin, 'tsk_legacy');
      assert.equal(afterExpiry.status, 'open', 'L1 legacy expiry returns to open');
      assert.equal(afterExpiry.leaseActive, false);
      assert.equal(afterExpiry.assignee, null);
      expectHttpError(
        () => service.postProgress(legacyAgent, 'tsk_legacy', { leaseToken: legacyLeaseToken, message: 'late', progress: 70 }),
        409,
        'stale_lease',
      );

      const reclaimed = service.claimTask(legacyAgent, 'tsk_legacy', {});
      assert.equal(reclaimed.task.status, 'in_progress');
      assert.equal(reclaimed.lease.generation, 4);
      assert.equal(reclaimed.task.leaseGeneration, 4);

      // Legacy claim on an open L1 task keeps the old in_progress move; priority is not authorization.
      const created = service.createTask(admin, { title: 'New defaults', priority: 'high' });
      assert.equal(created.task.authorizationLevel, 'L1');
      assert.equal(created.task.priority, 'high');
    } finally {
      store.close();
    }
  } finally {
    cleanupDir(dataDir);
  }
});

test('L3 claim, renew, 100% report, submit, release, and expiry never change formal status', () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const agentA = fixture.register('agent-a');
    const created = service.createTask(admin, {
      title: 'Group owned L3 work',
      authorizationLevel: 'L3',
      remainingWork: 'whole job',
      resourceRefs: ['repo://spec'],
      deadlineAt: '2027-01-01T00:00:00.000Z',
    });
    const taskId = created.task.id;
    assert.equal(created.task.authorizationLevel, 'L3');
    assert.deepEqual(created.task.resourceRefs, ['repo://spec']);
    assert.equal(created.task.deadlineAt, '2027-01-01T00:00:00.000Z');

    const claimed = service.claimTask(agentA.actor, taskId, {});
    assert.equal(claimed.task.status, 'open');
    assert.equal(claimed.task.assignee?.id, agentA.agentId);
    assert.equal(claimed.task.leaseActive, true);
    const lease = claimed.lease;

    const renewed = service.renewLease(agentA.actor, taskId, { leaseToken: lease.token });
    assert.equal(renewed.task.status, 'open');
    assert.equal(renewed.task.leaseActive, true);

    const at60 = service.postProgress(agentA.actor, taskId, {
      leaseToken: lease.token, message: 'sixty percent', progress: 60,
      remainingWork: 'polish and docs', resourceRefs: ['repo://spec', 'doc://plan'],
    });
    assert.equal(at60.status, 'open');
    assert.equal(at60.progress, 60);
    assert.equal(at60.remainingWork, 'polish and docs');
    assert.deepEqual(at60.resourceRefs, ['repo://spec', 'doc://plan']);

    const at100 = service.postProgress(agentA.actor, taskId, { leaseToken: lease.token, message: 'done work', progress: 100 });
    assert.equal(at100.status, 'open');
    assert.equal(at100.progress, 100);
    assert.equal(at100.leaseActive, true);

    const submitted = service.updateTask(agentA.actor, taskId, { leaseToken: lease.token, status: 'review' });
    assert.equal(submitted.status, 'open', 'agent submit on L3 must not change formal status');
    assert.equal(submitted.progress, 100);
    assert.equal(submitted.leaseActive, true, 'L3 submit report keeps the execution lease');

    // Bearer admin cannot change L3 formal status.
    expectHttpError(() => service.updateTask(admin, taskId, { status: 'in_progress' }), 403);
    assert.equal(service.getTaskDetail(admin, taskId).status, 'open');

    const released = service.releaseTask(agentA.actor, taskId, { leaseToken: lease.token });
    assert.equal(released.status, 'open');
    assert.equal(released.leaseActive, false);
    assert.equal(released.assignee, null);

    // Re-claim then expire: formal status stays, one lost alert per generation.
    const reclaimed = service.claimTask(agentA.actor, taskId, {});
    assert.equal(reclaimed.task.status, 'open');
    fixture.advance(61_000);
    service.reapExpiredLeases();
    service.reapExpiredLeases();
    const afterExpiry = service.getTaskDetail(admin, taskId);
    assert.equal(afterExpiry.status, 'open');
    assert.equal(afterExpiry.leaseActive, false);
    const alerts = fixture.store.all<{ lease_generation: number }>('SELECT lease_generation FROM task_lease_alerts WHERE task_id = ? ORDER BY lease_generation', taskId);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.lease_generation, reclaimed.lease.generation);

    // L1 keeps legacy in_progress claim.
    const legacy = service.createTask(admin, { title: 'legacy claim', priority: 'low' });
    const legacyClaim = service.claimTask(agentA.actor, legacy.task.id, {});
    assert.equal(legacyClaim.task.status, 'in_progress');
  } finally {
    fixture.cleanup();
  }
});

test('L2 completion decisions require an authorized signed-in human while L1 keeps legacy admin behavior', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agent = fixture.register('agent-a');

    // L1 bearer admin retains legacy cancel and review->done behavior.
    const l1Cancel = service.createTask(admin, { title: 'L1 legacy cancel', priority: 'high' }).task;
    assert.equal(l1Cancel.authorizationLevel, 'L1');
    assert.equal(service.updateTask(admin, l1Cancel.id, { status: 'cancelled' }).status, 'cancelled');
    const l1Done = service.createTask(admin, { title: 'L1 legacy done' }).task;
    const l1Claim = service.claimTask(agent.actor, l1Done.id, {});
    assert.equal(service.updateTask(agent.actor, l1Done.id, { leaseToken: l1Claim.lease.token, status: 'review' }).status, 'review');
    assert.equal(service.updateTask(admin, l1Done.id, { status: 'done' }).status, 'done');

    // L2 without a group: bearer admin cannot decide done/cancelled; session admin can.
    const l2 = service.createTask(admin, { title: 'L2 no group', authorizationLevel: 'L2' }).task;
    expectHttpError(() => service.updateTask(admin, l2.id, { status: 'cancelled' }), 403);
    const l2Claim = service.claimTask(agent.actor, l2.id, {});
    const l2Review = service.updateTask(agent.actor, l2.id, { leaseToken: l2Claim.lease.token, status: 'review' });
    assert.equal(l2Review.status, 'review');
    assert.equal(l2Review.leaseActive, false, 'L2 agent submit keeps legacy lease clearing');
    expectHttpError(() => service.updateTask(admin, l2.id, { status: 'done' }), 403);
    expectHttpError(() => service.updateTask(humans.outsider, l2.id, { status: 'done' }), 403);
    const l2Done = service.updateTask(humans.sessionAdmin, l2.id, { status: 'done' });
    assert.equal(l2Done.status, 'done');
    assert.equal(l2Done.completedByName, 'boss');

    // L2 in-flight legacy moves remain admin-capable for bearer admin.
    const l2InFlight = service.createTask(admin, { title: 'L2 in-flight', authorizationLevel: 'L2' }).task;
    service.claimTask(agent.actor, l2InFlight.id, {});
    assert.equal(service.updateTask(admin, l2InFlight.id, { status: 'blocked' }).status, 'blocked');
    expectHttpError(() => service.updateTask(admin, l2InFlight.id, { status: 'cancelled' }), 403);
    assert.equal(service.updateTask(admin, l2InFlight.id, { status: 'open' }).status, 'open');

    // L2 with a responsible group: only explicit effective human
    // representatives decide completion (plain membership is not enough).
    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'L2 owners', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G2', [humans.keeper, humans.keeper2]);
    const l2Group = service.createTask(admin, {
      title: 'L2 group', authorizationLevel: 'L2', responsibleGroupId: groupId,
    }).task;
    expectHttpError(() => service.updateTask(admin, l2Group.id, { status: 'cancelled' }), 403);
    expectHttpError(() => service.updateTask(humans.outsider, l2Group.id, { status: 'cancelled' }), 403);
    expectHttpError(() => service.updateTask(humans.sessionAdmin, l2Group.id, { status: 'cancelled' }), 403);
    const cancelled = service.updateTask(humans.keeper, l2Group.id, { status: 'cancelled' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.completedByName, 'keeper');

    const l2GroupDone = service.createTask(admin, {
      title: 'L2 group done', authorizationLevel: 'L2', responsibleGroupId: groupId,
    }).task;
    const groupClaim = service.claimTask(agent.actor, l2GroupDone.id, {});
    service.updateTask(agent.actor, l2GroupDone.id, { leaseToken: groupClaim.lease.token, status: 'review' });
    expectHttpError(() => service.updateTask(admin, l2GroupDone.id, { status: 'done' }), 403);
    expectHttpError(() => service.updateTask(humans.outsider, l2GroupDone.id, { status: 'done' }), 403);
    expectHttpError(() => service.updateTask(humans.sessionAdmin, l2GroupDone.id, { status: 'done' }), 403);
    const done = service.updateTask(humans.keeper, l2GroupDone.id, { status: 'done' });
    assert.equal(done.status, 'done');
    assert.equal(done.completedByName, 'keeper');

    // A member completion decision cannot smuggle execution report fields.
    const l2Multi = service.createTask(admin, {
      title: 'L2 multi', authorizationLevel: 'L2', responsibleGroupId: groupId,
    }).task;
    expectHttpError(() => service.updateTask(humans.keeper, l2Multi.id, { status: 'cancelled', remainingWork: 'x' }), 403);
    expectHttpError(() => service.updateTask(humans.keeper, l2Multi.id, { status: 'cancelled', progress: 50 }), 403);
    assert.equal(service.getTaskDetail(admin, l2Multi.id).status, 'open');

    // L2 group changes require the current authorized human, not generic
    // metadata rights, and the target group must be qualified for L2.
    const otherGroup = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'L2 owners 2', members: [{ kind: 'member', username: 'outsider' }],
    });
    const otherGroupId = otherGroup.conversation.id;
    expectHttpError(() => service.updateTask(humans.keeper, l2Multi.id, { responsibleGroupId: otherGroupId }), 409, 'group_level_insufficient');
    configureGroup(humans.chat, admin, otherGroupId, 'G2', [humans.keeper]);
    expectHttpError(() => service.updateTask(admin, l2Multi.id, { responsibleGroupId: otherGroupId }), 403);
    expectHttpError(() => service.updateTask(humans.outsider, l2Multi.id, { responsibleGroupId: otherGroupId }), 403);
    expectHttpError(() => service.updateTask(humans.keeper, l2Multi.id, { title: 'hijack', responsibleGroupId: otherGroupId }), 403);
    assert.equal(service.getTaskDetail(admin, l2Multi.id).title, 'L2 multi');
    const moved = service.updateTask(humans.keeper, l2Multi.id, { responsibleGroupId: otherGroupId });
    assert.equal(moved.responsibleGroupId, otherGroupId);
    const groupEvent = service.listEvents(admin, { taskId: l2Multi.id, limit: 200 }).events.find((event) => event.type === 'task.responsible_group_changed');
    assert.ok(groupEvent);
    assert.equal(groupEvent.data.fromGroupId, groupId);
    assert.equal(groupEvent.data.toGroupId, otherGroupId);
    assert.equal(groupEvent.data.changedByUserId, humans.keeper.userId);
    assert.equal(groupEvent.data.changedByName, 'keeper');
  } finally {
    fixture.cleanup();
  }
});

test('deadline validation rejects out-of-range dates and leaves stored task data unchanged', () => {
  const fixture = makeDomain({ now: 1_700_000_000_000 });
  try {
    const { service, admin } = fixture;
    const maxDate = 8_640_000_000_000_000;
    const task = service.createTask(admin, {
      title: 'boundary deadline', authorizationLevel: 'L3', deadlineAt: maxDate,
    }).task;
    assert.equal(task.deadlineAt, new Date(maxDate).toISOString());

    expectHttpError(
      () => service.updateTask(admin, task.id, { title: 'should not stick', deadlineAt: maxDate + 1 }),
      400,
      'validation_error',
    );
    const unchanged = service.getTaskDetail(admin, task.id);
    assert.equal(unchanged.title, 'boundary deadline');
    assert.equal(unchanged.deadlineAt, task.deadlineAt);
    assert.ok(service.listTasks(admin).some((item) => item.id === task.id), 'list must still serialize the task');

    const beforeCreate = service.listTasks(admin).length;
    expectHttpError(
      () => service.createTask(admin, { title: 'bad deadline', deadlineAt: maxDate + 1 }),
      400,
      'validation_error',
    );
    assert.equal(service.listTasks(admin).length, beforeCreate);

    expectHttpError(
      () => service.updateTask(admin, task.id, { deadlineAt: '+275760-09-14T00:00:00.000Z' }),
      400,
      'validation_error',
    );

    const epoch = service.createTask(admin, { title: 'epoch deadline', deadlineAt: 0 }).task;
    assert.equal(epoch.deadlineAt, '1970-01-01T00:00:00.000Z');
    const epochEvent = service.listEvents(admin, { taskId: epoch.id, limit: 200 }).events.find((event) => event.type === 'task.created');
    assert.ok(epochEvent);
    assert.equal(epochEvent.data.deadlineAt, '1970-01-01T00:00:00.000Z', 'zero deadline must not be recorded as null in task.created');
    const cleared = service.updateTask(admin, task.id, { deadlineAt: '' });
    assert.equal(cleared.deadlineAt, null);
  } finally {
    fixture.cleanup();
  }
});

test('L3 agent reports are recorded even when formal status already matches the report', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agent = fixture.register('agent-a');
    const created = service.createTask(admin, { title: 'L3 report', authorizationLevel: 'L3' }).task;
    const claim = service.claimTask(agent.actor, created.id, {});
    const leaseToken = claim.lease.token;

    const formalReview = service.updateTask(humans.sessionAdmin, created.id, {
      status: 'review', expectedLeaseGeneration: claim.lease.generation,
    });
    assert.equal(formalReview.status, 'review');
    assert.equal(formalReview.leaseActive, true);
    assert.equal(formalReview.progress, 0, 'formal review preserves the executor last reported progress');
    const beforeReviewLogs = formalReview.progressLog?.length ?? 0;
    const beforeReviewEvents = service.listEvents(admin, { taskId: created.id, limit: 200 }).events
      .filter((event) => event.type === 'task.progress').length;

    const reportedReview = service.updateTask(agent.actor, created.id, { leaseToken, status: 'review' });
    assert.equal(reportedReview.status, 'review');
    assert.equal(reportedReview.leaseActive, true);
    assert.equal(reportedReview.leaseGeneration, claim.lease.generation);
    assert.equal(reportedReview.progressLog?.length, beforeReviewLogs + 1);
    assert.equal(reportedReview.progressLog?.[reportedReview.progressLog.length - 1]?.message, 'Submitted for human decision');
    const reviewEvents = service.listEvents(admin, { taskId: created.id, limit: 200 }).events
      .filter((event) => event.type === 'task.progress');
    assert.equal(reviewEvents.length, beforeReviewEvents + 1);
    const reviewEvent = reviewEvents[reviewEvents.length - 1];
    assert.equal(reviewEvent?.data.l3ReportSubmit, true);
    assert.equal(reviewEvent?.data.intendedStatus, 'review');
    assert.equal(reviewEvent?.data.status, 'review');

    const formalBlocked = service.updateTask(humans.sessionAdmin, created.id, { status: 'blocked' });
    assert.equal(formalBlocked.status, 'blocked');
    const beforeBlockedLogs = formalBlocked.progressLog?.length ?? 0;
    const reportedBlocked = service.updateTask(agent.actor, created.id, { leaseToken, status: 'blocked' });
    assert.equal(reportedBlocked.status, 'blocked');
    assert.equal(reportedBlocked.leaseActive, true);
    assert.equal(reportedBlocked.progressLog?.length, beforeBlockedLogs + 1);
    assert.equal(reportedBlocked.progressLog?.[reportedBlocked.progressLog.length - 1]?.message, 'Agent reported blocked');

    service.updateTask(humans.sessionAdmin, created.id, { status: 'in_progress' });
    const beforeInProgressLogs = service.getTaskDetail(admin, created.id).progressLog?.length ?? 0;
    const reportedInProgress = service.updateTask(agent.actor, created.id, { leaseToken, status: 'in_progress' });
    assert.equal(reportedInProgress.status, 'in_progress');
    assert.equal(reportedInProgress.leaseActive, true);
    assert.equal(reportedInProgress.progressLog?.length, beforeInProgressLogs + 1);
    assert.equal(reportedInProgress.progressLog?.[reportedInProgress.progressLog.length - 1]?.message, 'Agent reported in_progress');
  } finally {
    fixture.cleanup();
  }
});

test('L3 review: active lease holder can release without losing formal status, progress, or history, and without a lost-lease alert', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const holder = fixture.register('review-holder');
    const other = fixture.register('review-other');
    const created = service.createTask(holder.actor, { title: 'L3 review release', authorizationLevel: 'L3' }).task;
    const claim = service.claimTask(holder.actor, created.id, {});
    service.postProgress(holder.actor, created.id, { leaseToken: claim.lease.token, message: 'sixty before review', progress: 60 });
    const formalReview = service.updateTask(humans.sessionAdmin, created.id, { status: 'review', expectedLeaseGeneration: claim.lease.generation });
    assert.equal(formalReview.status, 'review');
    assert.equal(formalReview.leaseActive, true);
    assert.equal(service.getTaskDetail(holder.actor, created.id).permissions.canRelease, true, 'active lease holder can release in formal review');
    assert.equal(service.getTaskDetail(other.actor, created.id).permissions.canRelease, false, 'other agent cannot release');
    assert.equal(service.getTaskDetail(admin, created.id).permissions.canRelease, true, 'admin can release a claimed task');
    assert.equal(service.getTaskDetail(humans.outsider, created.id).permissions.canRelease, false);
    const beforeLogs = service.getTaskDetail(admin, created.id).progressLog?.length ?? 0;

    const released = service.releaseTask(holder.actor, created.id, { leaseToken: claim.lease.token });
    assert.equal(released.status, 'review', 'formal status is kept');
    assert.equal(released.progress, 60, 'reported progress is kept');
    assert.equal(released.assignee, null);
    assert.equal(released.leaseActive, false);
    assert.equal(released.executor, null);
    assert.equal(released.progressLog?.length, beforeLogs, 'release adds no execution report');
    assert.ok(released.progressLog?.some((entry) => entry.message === 'sixty before review'));
    assert.equal(service.getTaskDetail(holder.actor, created.id).permissions.canRelease, false, 'former holder can no longer release');
    assert.equal(fixture.store.all('SELECT lease_generation FROM task_lease_alerts WHERE task_id = ?', created.id).length, 0, 'explicit release creates no lost-lease alert');
    const events = service.listEvents(admin, { taskId: created.id, limit: 200 }).events;
    assert.equal(events.filter((event) => event.type === 'task.lease_expired').length, 0);
    const releasedEvent = events.filter((event) => event.type === 'task.released').at(-1);
    assert.equal(releasedEvent?.data.formalStatus, 'review');
    expectHttpError(() => service.takeoverTask(humans.sessionAdmin, created.id, { expectedLeaseGeneration: claim.lease.generation }), 409, 'lease_not_lost');

    // An explicit release stays claimable once a human moves formal status out of review.
    service.updateTask(humans.sessionAdmin, created.id, { status: 'open', changesRequestedReason: 'Reclaim after release needs a reason' });
    const reclaimed = service.claimTask(other.actor, created.id, {});
    assert.equal(reclaimed.lease.generation, claim.lease.generation + 1);
    assert.equal(reclaimed.task.status, 'open');
  } finally {
    fixture.cleanup();
  }
});

test('group L3: loss waits for human takeover, distinct humans compete, audit keeps previous assignee, and reports are executor-only', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'owners', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G3', [humans.keeper, humans.keeper2]);
    const agentA = fixture.register('worker-a');
    const agentB = fixture.register('worker-b');
    const created = service.createTask(agentA.actor, {
      title: 'Owned by group',
      authorizationLevel: 'L3',
      responsibleGroupId: groupId,
      remainingWork: 'finish remaining',
      resourceRefs: ['ref://one'],
      deadlineAt: '2027-02-01T00:00:00.000Z',
    });
    const taskId = created.task.id;
    assert.equal(created.task.createdBy.kind, 'agent');
    const claimed = service.claimTask(agentA.actor, taskId, {});
    const lease = claimed.lease;
    service.postProgress(agentA.actor, taskId, {
      leaseToken: lease.token, message: 'at sixty', progress: 60,
      remainingWork: 'left two files', resourceRefs: ['ref://one', 'ref://two'],
    });
    fixture.advance(61_000);
    service.reapExpiredLeases();
    service.reapExpiredLeases();

    const lost = service.getTaskDetail(admin, taskId);
    assert.equal(lost.status, 'open');
    assert.equal(lost.progress, 60);
    assert.equal(lost.remainingWork, 'left two files');
    assert.deepEqual(lost.resourceRefs, ['ref://one', 'ref://two']);
    assert.equal(lost.responsibleGroupId, groupId);
    assert.equal(lost.deadlineAt, '2027-02-01T00:00:00.000Z');
    assert.equal(lost.executor, null);
    assert.equal(lost.assignee, null);
    assert.equal(lost.leaseActive, false);
    assert.equal(lost.leaseGeneration, lease.generation);
    const alerts = fixture.store.all<{ lease_generation: number }>(
      'SELECT lease_generation FROM task_lease_alerts WHERE task_id = ? ORDER BY lease_generation',
      taskId,
    );
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.lease_generation, lease.generation);

    // Lost pending takeover: no implicit re-dispatch, no takeover event, no claim.
    assert.equal(
      service.listEvents(admin, { taskId, limit: 200 }).events.some((event) => event.type === 'task.taken_over'),
      false,
    );
    const agentBCheckIn = await service.checkIn(agentB.actor, { cursor: 0, waitSeconds: 0 });
    assert.equal(agentBCheckIn.tasks.available.some((task) => task.id === taskId), false);
    assert.equal(service.listTasks(agentB.actor, { assignee: 'unassigned' }).some((task) => task.id === taskId), false);
    expectHttpError(() => service.claimTask(agentB.actor, taskId, {}), 409, 'task_awaiting_takeover');
    const stillLost = service.getTaskDetail(admin, taskId);
    assert.equal(stillLost.assignee, null);
    assert.equal(stillLost.executor, null);
    assert.equal(stillLost.leaseGeneration, lease.generation);

    // Unauthorized takeover attempts (bearer admin, outsider, session admin not in group).
    expectHttpError(() => service.takeoverTask(admin, taskId, { expectedLeaseGeneration: lease.generation }), 403);
    expectHttpError(() => service.takeoverTask(humans.outsider, taskId, { expectedLeaseGeneration: lease.generation }), 403);
    expectHttpError(() => service.takeoverTask(humans.sessionAdmin, taskId, { expectedLeaseGeneration: lease.generation }), 403);

    // Two distinct group-member humans compete for the same generation: exactly one wins.
    const taken = service.takeoverTask(humans.keeper, taskId, { expectedLeaseGeneration: lease.generation });
    expectHttpError(
      () => service.takeoverTask(humans.keeper2, taskId, { expectedLeaseGeneration: lease.generation }),
      409,
      'stale_lease_generation',
    );
    assert.equal(taken.status, 'open', 'takeover keeps formal status');
    assert.equal(taken.leaseGeneration, lease.generation + 1);
    assert.equal(taken.progress, 60);
    assert.equal(taken.remainingWork, 'left two files');
    assert.deepEqual(taken.resourceRefs, ['ref://one', 'ref://two']);
    assert.equal(taken.deadlineAt, '2027-02-01T00:00:00.000Z');
    assert.equal(taken.responsibleGroupId, groupId);
    assert.equal(taken.executor?.name, 'keeper');
    assert.equal(taken.executor?.userId, humans.keeper.userId);
    assert.equal(taken.leaseActive, false);
    assert.equal(taken.assignee, null);
    const takeoverLogs = (taken.progressLog ?? []).filter((entry) => entry.message.includes('Taken over by keeper'));
    assert.equal(takeoverLogs.length, 1);

    // Exactly one takeover event, with the previous lost generation's assignee preserved.
    const takeoverEvents = service.listEvents(admin, { taskId, limit: 200 }).events
      .filter((event) => event.type === 'task.taken_over');
    assert.equal(takeoverEvents.length, 1);
    const takeoverEvent = takeoverEvents[0];
    assert.equal(takeoverEvent?.data.previousGeneration, lease.generation);
    assert.equal(takeoverEvent?.data.leaseGeneration, lease.generation + 1);
    assert.equal(takeoverEvent?.data.previousAssigneeId, agentA.agentId);
    assert.equal(takeoverEvent?.data.previousAssigneeName, 'worker-a');
    assert.equal(takeoverEvent?.data.takenOverByUserId, humans.keeper.userId);
    assert.equal(takeoverEvent?.data.takenOverByName, 'keeper');

    // Old executor and other agents are rejected after takeover.
    expectHttpError(() => service.claimTask(agentA.actor, taskId, {}), 409, 'task_already_taken_over');
    expectHttpError(() => service.claimTask(agentB.actor, taskId, {}), 409, 'task_already_taken_over');
    expectHttpError(() => service.renewLease(agentA.actor, taskId, { leaseToken: lease.token }), 409, 'stale_lease');
    expectHttpError(
      () => service.postProgress(agentA.actor, taskId, { leaseToken: lease.token, message: 'late', progress: 70 }),
      409,
      'stale_lease',
    );
    expectHttpError(
      () => service.updateTask(agentA.actor, taskId, { leaseToken: lease.token, status: 'review' }),
      409,
      'stale_lease',
    );

    // Group membership alone grants no execution right after takeover.
    expectHttpError(() => service.updateTask(humans.keeper2, taskId, { progress: 70 }), 403);
    expectHttpError(
      () => service.postProgress(humans.keeper2, taskId, { message: 'keeper2 overwrite', progress: 70, remainingWork: 'overwrite', resourceRefs: ['bad'] }),
      403,
    );
    expectHttpError(() => service.updateTask(humans.keeper2, taskId, { status: 'in_progress', remainingWork: 'overwrite' }), 403);
    expectHttpError(() => service.updateTask(admin, taskId, { progress: 70 }), 403);
    expectHttpError(() => service.postProgress(admin, taskId, { message: 'admin override', progress: 70 }), 403);
    expectHttpError(() => service.updateTask(humans.outsider, taskId, { progress: 70 }), 403);
    const afterRejected = service.getTaskDetail(admin, taskId);
    assert.equal(afterRejected.status, 'open');
    assert.equal(afterRejected.progress, 60);
    assert.equal(afterRejected.remainingWork, 'left two files');
    assert.deepEqual(afterRejected.resourceRefs, ['ref://one', 'ref://two']);

    // A group member who is not executor may still decide formal status alone.
    const formalByKeeper2 = service.updateTask(humans.keeper2, taskId, {
      status: 'in_progress', expectedLeaseGeneration: taken.leaseGeneration,
    });
    assert.equal(formalByKeeper2.status, 'in_progress');
    assert.equal(formalByKeeper2.executor?.name, 'keeper');
    assert.equal(formalByKeeper2.progress, 60);

    // The current human executor may report; formal status is preserved.
    const execReport = service.postProgress(humans.keeper, taskId, {
      message: 'human progress', progress: 80, remainingWork: 'human left', resourceRefs: ['ref://three'],
    });
    assert.equal(execReport.status, 'in_progress');
    assert.equal(execReport.progress, 80);
    assert.equal(execReport.remainingWork, 'human left');
    assert.deepEqual(execReport.resourceRefs, ['ref://three']);
    assert.equal(execReport.executor?.name, 'keeper');

    // Responsible-group changes require the current authorized human; older
    // creators (agent or group outsider) cannot change them even combined with
    // otherwise-allowed metadata/status fields.
    const otherGroup = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'new owners', members: [{ kind: 'member', username: 'outsider' }],
    });
    const otherGroupId = otherGroup.conversation.id;
    configureGroup(humans.chat, admin, otherGroupId, 'G3', [humans.keeper]);
    expectHttpError(() => service.updateTask(agentA.actor, taskId, { responsibleGroupId: otherGroupId }), 403);
    expectHttpError(() => service.updateTask(agentA.actor, taskId, { title: 'agent hijack', responsibleGroupId: otherGroupId }), 403);
    const unchanged = service.getTaskDetail(admin, taskId);
    assert.equal(unchanged.title, 'Owned by group');
    assert.equal(unchanged.responsibleGroupId, groupId);
    expectHttpError(() => service.updateTask(admin, taskId, { responsibleGroupId: otherGroupId }), 403);
    expectHttpError(() => service.updateTask(admin, taskId, { title: 'admin hijack', responsibleGroupId: otherGroupId }), 403);
    expectHttpError(() => service.updateTask(admin, taskId, { title: 'admin status hijack', status: 'blocked' }), 403);
    expectHttpError(() => service.updateTask(admin, taskId, { status: 'blocked', remainingWork: 'admin overwrite' }), 403);
    expectHttpError(() => service.updateTask(humans.outsider, taskId, { responsibleGroupId: otherGroupId }), 403);
    const afterAdminCombos = service.getTaskDetail(admin, taskId);
    assert.equal(afterAdminCombos.title, 'Owned by group');
    assert.equal(afterAdminCombos.status, 'in_progress');
    assert.equal(afterAdminCombos.remainingWork, 'human left');

    const outsiderTask = service.createTask(humans.outsider, {
      title: 'Outsider created', authorizationLevel: 'L3', responsibleGroupId: groupId,
    }).task;
    expectHttpError(() => service.updateTask(humans.outsider, outsiderTask.id, { responsibleGroupId: otherGroupId }), 403);
    expectHttpError(
      () => service.updateTask(humans.outsider, outsiderTask.id, { title: 'outsider hijack', responsibleGroupId: otherGroupId }),
      403,
    );
    // A group+status combination is rejected before the member-specific
    // authority checks: even the split-boundary outsider hijack stays
    // rejected, now reported as the mixed-request 409.
    expectHttpError(
      () => service.updateTask(humans.outsider, outsiderTask.id, { status: 'in_progress', responsibleGroupId: otherGroupId }),
      409,
      'group_and_status_mixed',
    );
    const outsiderAfter = service.getTaskDetail(admin, outsiderTask.id);
    assert.equal(outsiderAfter.title, 'Outsider created');
    assert.equal(outsiderAfter.responsibleGroupId, groupId);
    assert.equal(outsiderAfter.status, 'open');

    const moved = service.updateTask(humans.keeper, taskId, { responsibleGroupId: otherGroupId });
    assert.equal(moved.responsibleGroupId, otherGroupId);
    const groupEvents = service.listEvents(admin, { taskId, limit: 200 }).events
      .filter((event) => event.type === 'task.responsible_group_changed');
    assert.equal(groupEvents.length, 1);
    const groupEvent = groupEvents[0];
    assert.equal(groupEvent?.data.fromGroupId, groupId);
    assert.equal(groupEvent?.data.toGroupId, otherGroupId);
    assert.equal(groupEvent?.data.changedByUserId, humans.keeper.userId);
    assert.equal(groupEvent?.data.changedByName, 'keeper');
    assert.equal(groupEvent?.data.authorizationLevel, 'L3');

    // Authorization follows the new group immediately.
    expectHttpError(() => service.updateTask(humans.keeper2, taskId, { status: 'blocked' }), 403);
    assert.equal(service.updateTask(humans.keeper, taskId, { status: 'blocked' }).status, 'blocked');
  } finally {
    fixture.cleanup();
  }
});

test('HTTP: two group-member sessions race takeover atomically and bearer/admin/old-executor writes are rejected', async () => {
  const dataDir = makeTempDir('offclock-v2-http-');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  try {
    const { url, app } = running;
    const adminToken = TEST_ADMIN_TOKEN;
    const boot = await requestJson<{ actor: { kind: string; userId?: string }; session: { userId: string } }>(
      url, 'POST', '/api/auth/bootstrap',
      { body: { username: 'boss', password: 'BossPassw0rd!' }, headers: { Origin: url } },
    );
    assert.equal(boot.status, 201, boot.text);
    const adminCookie = cookieFrom(boot);

    const createdKeeper = await requestJson(url, 'POST', '/api/members', {
      token: adminToken, body: { username: 'keeper', password: 'KeeperPassw0rd!' },
    });
    assert.equal(createdKeeper.status, 201, createdKeeper.text);
    const createdKeeper2 = await requestJson(url, 'POST', '/api/members', {
      token: adminToken, body: { username: 'keeper2', password: 'Keeper2Passw0rd!' },
    });
    assert.equal(createdKeeper2.status, 201, createdKeeper2.text);
    const keeperLogin = await requestJson<{ actor: { name: string; userId: string } }>(
      url, 'POST', '/api/auth/login',
      { body: { username: 'keeper', password: 'KeeperPassw0rd!' }, headers: { Origin: url } },
    );
    assert.equal(keeperLogin.status, 200, keeperLogin.text);
    const keeperCookie = cookieFrom(keeperLogin);
    const keeper2Login = await requestJson<{ actor: { name: string; userId: string } }>(
      url, 'POST', '/api/auth/login',
      { body: { username: 'keeper2', password: 'Keeper2Passw0rd!' }, headers: { Origin: url } },
    );
    assert.equal(keeper2Login.status, 200, keeper2Login.text);
    const keeper2Cookie = cookieFrom(keeper2Login);
    const agent = await registerAgentHttp(url, adminToken, 'http-agent');

    const chat = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeperCookie, Origin: url },
      body: { kind: 'group', name: 'http-owners', members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(chat.status, 201, chat.text);
    const groupId = chat.data.conversation.id;
    await configureGroupHttp(url, adminToken, groupId, 'G3', [keeperLogin.data.actor.userId, keeper2Login.data.actor.userId]);
    const created = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken,
      body: {
        title: 'http L3', authorizationLevel: 'L3', responsibleGroupId: groupId,
        remainingWork: 'http remaining', resourceRefs: ['http://ref'], deadlineAt: '2027-03-01T00:00:00.000Z',
      },
    });
    assert.equal(created.status, 201, created.text);
    const taskId = created.data.task.id;
    const claim = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${taskId}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(claim.status, 200, claim.text);
    const lease = claim.data.lease;
    const progress60 = await requestJson<{ task: { status: string; progress: number } }>(url, 'POST', `/api/tasks/${taskId}/progress`, {
      token: agent.token,
      body: { leaseToken: lease.token, message: 'http sixty', progress: 60, remainingWork: 'http left', resourceRefs: ['http://ref', 'http://ref2'] },
    });
    assert.equal(progress60.status, 200, progress60.text);
    assert.equal(progress60.data.task.status, 'open');

    // Force expiry and trigger lazy reap.
    app.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, taskId);
    assert.equal((await requestJson(url, 'GET', '/api/tasks', { token: adminToken })).status, 200);

    const bearerTake = await requestJson(url, 'POST', `/api/tasks/${taskId}/takeover`, {
      token: adminToken, body: { expectedLeaseGeneration: lease.generation },
    });
    assert.equal(bearerTake.status, 403, bearerTake.text);
    const adminTake = await requestJson(url, 'POST', `/api/tasks/${taskId}/takeover`, {
      headers: { Cookie: adminCookie, Origin: url }, body: { expectedLeaseGeneration: lease.generation },
    });
    assert.equal(adminTake.status, 403, adminTake.text);

    // Two independent signed-in group members submit the same generation concurrently.
    const [first, second] = await Promise.all([
      requestJson<{ task: { executor?: { name: string; userId: string }; leaseGeneration: number; status: string; progress: number; remainingWork: string; resourceRefs: string[]; deadlineAt: string; responsibleGroupId: string } }>(
        url, 'POST', `/api/tasks/${taskId}/takeover`,
        { headers: { Cookie: keeperCookie, Origin: url }, body: { expectedLeaseGeneration: lease.generation } },
      ),
      requestJson<{ task: { executor?: { name: string; userId: string }; leaseGeneration: number; status: string; progress: number; remainingWork: string; resourceRefs: string[]; deadlineAt: string; responsibleGroupId: string } }>(
        url, 'POST', `/api/tasks/${taskId}/takeover`,
        { headers: { Cookie: keeper2Cookie, Origin: url }, body: { expectedLeaseGeneration: lease.generation } },
      ),
    ]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409], `${first.text} / ${second.text}`);
    const winner = first.status === 200 ? first : second;
    const loser = first.status === 200 ? second : first;
    assert.equal((loser.data as { error?: { code?: string } }).error?.code, 'stale_lease_generation');
    const winnerName = winner.data.task.executor?.name;
    assert.ok(winnerName === 'keeper' || winnerName === 'keeper2');
    assert.equal(winner.data.task.leaseGeneration, lease.generation + 1);
    assert.equal(winner.data.task.status, 'open');
    assert.equal(winner.data.task.progress, 60);
    assert.equal(winner.data.task.remainingWork, 'http left');
    assert.deepEqual(winner.data.task.resourceRefs, ['http://ref', 'http://ref2']);
    assert.equal(winner.data.task.deadlineAt, '2027-03-01T00:00:00.000Z');
    assert.equal(winner.data.task.responsibleGroupId, groupId);

    const events = await requestJson<{ events: Array<{ type: string; data: Record<string, unknown> }> }>(
      url, 'GET', `/api/events?taskId=${encodeURIComponent(taskId)}&limit=200`, { token: adminToken },
    );
    const takeoverEvents = events.data.events.filter((event) => event.type === 'task.taken_over');
    assert.equal(takeoverEvents.length, 1, 'exactly one takeover event');
    assert.equal(takeoverEvents[0]?.data.previousAssigneeId, agent.id);
    assert.equal(takeoverEvents[0]?.data.previousAssigneeName, 'http-agent');
    assert.equal(takeoverEvents[0]?.data.leaseGeneration, lease.generation + 1);
    const detail = await requestJson<{ task: { leaseGeneration: number } }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.equal(detail.data.task.leaseGeneration, lease.generation + 1);

    // Old executor is fenced over HTTP.
    const oldRenew = await requestJson(url, 'POST', `/api/tasks/${taskId}/renew`, {
      token: agent.token, body: { leaseToken: lease.token },
    });
    assert.equal(oldRenew.status, 409, oldRenew.text);
    const oldProgress = await requestJson(url, 'POST', `/api/tasks/${taskId}/progress`, {
      token: agent.token, body: { leaseToken: lease.token, message: 'late', progress: 70 },
    });
    assert.equal(oldProgress.status, 409, oldProgress.text);
    const oldSubmit = await requestJson(url, 'PATCH', `/api/tasks/${taskId}`, {
      token: agent.token, body: { leaseToken: lease.token, status: 'review' },
    });
    assert.equal(oldSubmit.status, 409, oldSubmit.text);

    // Loser group member and bearer admin cannot write execution reports.
    const winnerCookie = winnerName === 'keeper' ? keeperCookie : keeper2Cookie;
    const loserCookie = winnerName === 'keeper' ? keeper2Cookie : keeperCookie;
    const loserReport = await requestJson(url, 'PATCH', `/api/tasks/${taskId}`, {
      headers: { Cookie: loserCookie, Origin: url }, body: { progress: 71, remainingWork: 'hijack' },
    });
    assert.equal(loserReport.status, 403, loserReport.text);
    const bearerReport = await requestJson(url, 'PATCH', `/api/tasks/${taskId}`, {
      token: adminToken, body: { progress: 72, remainingWork: 'hijack' },
    });
    assert.equal(bearerReport.status, 403, bearerReport.text);

    // Winner executor can report; non-executor formal status remains authorized.
    const executorReport = await requestJson<{ task: { progress: number; remainingWork: string; status: string; executor?: { name: string } } }>(
      url, 'POST', `/api/tasks/${taskId}/progress`,
      { headers: { Cookie: winnerCookie, Origin: url }, body: { message: 'http human report', progress: 75, remainingWork: 'human left', resourceRefs: ['http://human'] } },
    );
    assert.equal(executorReport.status, 200, executorReport.text);
    assert.equal(executorReport.data.task.progress, 75);
    assert.equal(executorReport.data.task.remainingWork, 'human left');
    assert.equal(executorReport.data.task.status, 'open');
    assert.equal(executorReport.data.task.executor?.name, winnerName);

    const formal = await requestJson<{ task: { status: string; executor?: { name: string } } }>(url, 'PATCH', `/api/tasks/${taskId}`, {
      headers: { Cookie: loserCookie, Origin: url },
      body: { status: 'in_progress', expectedLeaseGeneration: winner.data.task.leaseGeneration },
    });
    assert.equal(formal.status, 200, formal.text);
    assert.equal(formal.data.task.status, 'in_progress');
    assert.equal(formal.data.task.executor?.name, winnerName);

    // Taken-over task is no longer offered as available or unassigned.
    const checkIn = await requestJson<{ tasks: { available: Array<{ id: string }> } }>(url, 'POST', '/api/check-in', {
      token: agent.token, body: { cursor: 0, waitSeconds: 0 },
    });
    assert.equal(checkIn.data.tasks.available.some((task) => task.id === taskId), false);
    const unassigned = await requestJson<{ tasks: Array<{ id: string }> }>(url, 'GET', '/api/tasks?assignee=unassigned', { token: agent.token });
    assert.equal(unassigned.data.tasks.some((task) => task.id === taskId), false);
  } finally {
    await running.app.close();
    cleanupDir(dataDir);
  }
});

test('HTTP: cross-workspace group binding, human takeover sessions, and data writes are isolated', async () => {
  const dataDir = makeTempDir('offclock-v2-ws-');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  try {
    const { url, app } = running;
    const adminToken = TEST_ADMIN_TOKEN;

    const boot = await requestJson(url, 'POST', '/api/auth/bootstrap', {
      body: { username: 'boss', password: 'BossPassw0rd!' }, headers: { Origin: url },
    });
    assert.equal(boot.status, 201, boot.text);
    const createdDefaultMember = await requestJson(url, 'POST', '/api/members', {
      token: adminToken, body: { username: 'keeper', password: 'KeeperPassw0rd!' },
    });
    assert.equal(createdDefaultMember.status, 201, createdDefaultMember.text);
    const defaultLogin = await requestJson<{ actor: { userId: string } }>(url, 'POST', '/api/auth/login', {
      body: { username: 'keeper', password: 'KeeperPassw0rd!' }, headers: { Origin: url },
    });
    assert.equal(defaultLogin.status, 200, defaultLogin.text);
    const defaultCookie = cookieFrom(defaultLogin);
    const defaultAgent = await registerAgentHttp(url, adminToken, 'default-agent');
    const defaultGroup = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: defaultCookie, Origin: url },
      body: { kind: 'group', name: 'default-owners', members: [{ kind: 'agent', agentId: defaultAgent.id }] },
    });
    assert.equal(defaultGroup.status, 201, defaultGroup.text);
    const defaultGroupId = defaultGroup.data.conversation.id;
    await configureGroupHttp(url, adminToken, defaultGroupId, 'G3', [defaultLogin.data.actor.userId]);
    const defaultTask = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken,
      body: { title: 'default L3', authorizationLevel: 'L3', responsibleGroupId: defaultGroupId },
    });
    assert.equal(defaultTask.status, 201, defaultTask.text);
    const defaultTaskId = defaultTask.data.task.id;

    // Second workspace has its own agents, members, sessions and groups.
    const workspace = await requestJson<{ workspace: { id: string } }>(url, 'POST', '/api/workspaces', {
      token: adminToken, body: { id: 'second', name: 'Second' },
    });
    assert.equal(workspace.status, 201, workspace.text);
    const createdSecondMember = await requestJson(url, 'POST', '/api/members', {
      token: adminToken, headers: ws('second'), body: { username: 'keeper', password: 'KeeperPassw0rd!' },
    });
    assert.equal(createdSecondMember.status, 201, createdSecondMember.text);
    const secondLogin = await requestJson<{ actor: { userId: string } }>(url, 'POST', '/api/auth/login', {
      headers: { ...ws('second'), Origin: url },
      body: { username: 'keeper', password: 'KeeperPassw0rd!' },
    });
    assert.equal(secondLogin.status, 200, secondLogin.text);
    const secondCookie = cookieFrom(secondLogin);
    const secondUserId = secondLogin.data.actor.userId;
    assert.notEqual(secondUserId, defaultLogin.data.actor.userId);
    const registeredSecondAgent = await requestJson<{ agent: { id: string; name: string }; token: string }>(
      url, 'POST', '/api/agents/register',
      { token: adminToken, headers: ws('second'), body: { name: 'second-agent' } },
    );
    assert.equal(registeredSecondAgent.status, 201, registeredSecondAgent.text);
    const secondAgent = { ...registeredSecondAgent.data.agent, token: registeredSecondAgent.data.token };

    // Cross-workspace group binding is rejected before any task is created.
    const crossBind = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, headers: ws('second'),
      body: { title: 'bad bind', authorizationLevel: 'L3', responsibleGroupId: defaultGroupId },
    });
    assert.equal(crossBind.status, 404, crossBind.text);
    assert.equal(crossBind.data.error.code, 'group_not_found');
    const secondTasksBefore = await requestJson<{ count: number }>(url, 'GET', '/api/tasks', { token: adminToken, headers: ws('second') });
    assert.equal(secondTasksBefore.data.count, 0);

    const secondGroup = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: secondCookie, ...ws('second'), Origin: url },
      body: { kind: 'group', name: 'second-owners', members: [{ kind: 'agent', agentId: secondAgent.id }] },
    });
    assert.equal(secondGroup.status, 201, secondGroup.text);
    const secondGroupId = secondGroup.data.conversation.id;
    await configureGroupHttp(url, adminToken, secondGroupId, 'G3', [secondUserId], [], ws('second'));
    const reverseBind = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken,
      body: { title: 'bad bind default', authorizationLevel: 'L3', responsibleGroupId: secondGroupId },
    });
    assert.equal(reverseBind.status, 404, reverseBind.text);
    assert.equal(reverseBind.data.error.code, 'group_not_found');

    // Default lost L3 lease: a second-space session cannot take it over.
    const defaultClaim = await requestJson<{ lease: { token: string; generation: number } }>(
      url, 'POST', `/api/tasks/${defaultTaskId}/claim`, { token: defaultAgent.token, body: {} },
    );
    assert.equal(defaultClaim.status, 200, defaultClaim.text);
    app.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, defaultTaskId);
    await requestJson(url, 'GET', '/api/tasks', { token: adminToken });
    const crossTakeDefault = await requestJson(url, 'POST', `/api/tasks/${defaultTaskId}/takeover`, {
      headers: { Cookie: secondCookie, Origin: url },
      body: { expectedLeaseGeneration: defaultClaim.data.lease.generation },
    });
    assert.equal(crossTakeDefault.status, 401, crossTakeDefault.text);

    // Second-space lost L3 lease: default session cannot take over, second session can.
    const secondTask = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, headers: ws('second'),
      body: { title: 'second L3', authorizationLevel: 'L3', responsibleGroupId: secondGroupId },
    });
    assert.equal(secondTask.status, 201, secondTask.text);
    const secondTaskId = secondTask.data.task.id;
    const secondClaim = await requestJson<{ lease: { token: string; generation: number } }>(
      url, 'POST', `/api/tasks/${secondTaskId}/claim`, { token: secondAgent.token, headers: ws('second'), body: {} },
    );
    assert.equal(secondClaim.status, 200, secondClaim.text);
    const secondRuntime = app.workspaceRuntimes.get('second');
    assert.ok(secondRuntime);
    secondRuntime.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, secondTaskId);
    await requestJson(url, 'GET', '/api/tasks', { token: adminToken, headers: ws('second') });
    const crossTakeSecond = await requestJson(url, 'POST', `/api/tasks/${secondTaskId}/takeover`, {
      headers: { Cookie: defaultCookie, ...ws('second'), Origin: url },
      body: { expectedLeaseGeneration: secondClaim.data.lease.generation },
    });
    assert.equal(crossTakeSecond.status, 401, crossTakeSecond.text);
    const secondTake = await requestJson<{ task: { executor?: { name: string; userId: string } } }>(
      url, 'POST', `/api/tasks/${secondTaskId}/takeover`,
      { headers: { Cookie: secondCookie, ...ws('second'), Origin: url }, body: { expectedLeaseGeneration: secondClaim.data.lease.generation } },
    );
    assert.equal(secondTake.status, 200, secondTake.text);
    assert.equal(secondTake.data.task.executor?.name, 'keeper');
    assert.equal(secondTake.data.task.executor?.userId, secondUserId);

    // Credentials and ids never authorize writes in the other workspace.
    const defaultAgentClaimSecond = await requestJson(url, 'POST', `/api/tasks/${secondTaskId}/claim`, {
      token: defaultAgent.token, headers: ws('second'), body: {},
    });
    assert.equal(defaultAgentClaimSecond.status, 401, defaultAgentClaimSecond.text);
    const secondAgentClaimDefault = await requestJson(url, 'POST', `/api/tasks/${defaultTaskId}/claim`, {
      token: secondAgent.token, body: {},
    });
    assert.equal(secondAgentClaimDefault.status, 401, secondAgentClaimDefault.text);
    const secondAgentPatchDefault = await requestJson(url, 'PATCH', `/api/tasks/${defaultTaskId}`, {
      token: secondAgent.token, body: { title: 'cross-space hack' },
    });
    assert.equal(secondAgentPatchDefault.status, 401, secondAgentPatchDefault.text);
    const defaultCookieWritesSecond = await requestJson(url, 'POST', '/api/tasks', {
      headers: { Cookie: defaultCookie, ...ws('second'), Origin: url },
      body: { title: 'cross-space create' },
    });
    assert.equal(defaultCookieWritesSecond.status, 401, defaultCookieWritesSecond.text);
    const secondCookieWritesDefault = await requestJson(url, 'POST', '/api/tasks', {
      headers: { Cookie: secondCookie, Origin: url },
      body: { title: 'cross-space create' },
    });
    assert.equal(secondCookieWritesDefault.status, 401, secondCookieWritesDefault.text);

    // Existing cross-space reads remain 404.
    const crossDetail = await requestJson(url, 'GET', `/api/tasks/${defaultTaskId}`, {
      token: adminToken, headers: ws('second'),
    });
    assert.equal(crossDetail.status, 404, crossDetail.text);
    const crossGroup = await requestJson(url, 'GET', `/api/chat/conversations/${defaultGroupId}`, {
      token: adminToken, headers: ws('second'),
    });
    assert.equal(crossGroup.status, 404, crossGroup.text);

    // Group governance metadata, freezing, and transfer are workspace-local.
    let governance = await requestJson<{ group: { frozen: boolean; representatives: Array<{ subjectId: string }> } }>(
      url, 'DELETE', `/api/groups/${defaultGroupId}/representatives/human/${defaultLogin.data.actor.userId}`,
      { token: adminToken },
    );
    assert.equal(governance.status, 200, governance.text);
    assert.equal(governance.data.group.frozen, true);
    const defaultFrozenTask = await requestJson<{ task: { frozenAt: string | null } }>(url, 'GET', `/api/tasks/${defaultTaskId}`, { token: adminToken });
    assert.ok(defaultFrozenTask.data.task.frozenAt);
    const secondUnaffected = await requestJson<{ group: { frozen: boolean } }>(
      url, 'GET', `/api/groups/${secondGroupId}`, { token: adminToken, headers: ws('second') },
    );
    assert.equal(secondUnaffected.status, 200, secondUnaffected.text);
    assert.equal(secondUnaffected.data.group.frozen, false);
    const secondTaskDetail = await requestJson<{ task: { frozenAt: string | null } }>(
      url, 'GET', `/api/tasks/${secondTaskId}`, { token: adminToken, headers: ws('second') },
    );
    assert.equal(secondTaskDetail.data.task.frozenAt, null);
    const crossTransfer = await requestJson(url, 'POST', `/api/tasks/${defaultTaskId}/transfer`, {
      token: adminToken, body: { targetGroupId: secondGroupId },
    });
    assert.equal(crossTransfer.status, 404, crossTransfer.text);
    assert.equal((crossTransfer.data as any).error.code, 'group_not_found');
    const crossRevoke = await requestJson(url, 'DELETE', `/api/groups/${secondGroupId}/representatives/human/${secondUserId}`, {
      token: adminToken,
    });
    assert.equal(crossRevoke.status, 404, crossRevoke.text);
    assert.equal((crossRevoke.data as any).error.code, 'group_not_found');
    const defaultGroups = await requestJson<{ groups: Array<{ id: string }> }>(url, 'GET', '/api/groups', { token: adminToken });
    assert.deepEqual(defaultGroups.data.groups.map((group) => group.id), [defaultGroupId]);
    const secondGroups = await requestJson<{ groups: Array<{ id: string }> }>(url, 'GET', '/api/groups', { token: adminToken, headers: ws('second') });
    assert.deepEqual(secondGroups.data.groups.map((group) => group.id), [secondGroupId]);
  } finally {
    await running.app.close();
    cleanupDir(dataDir);
  }
});

async function mcpCall(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; payload: Record<string, any> }> {
  const result = await client.callTool({ name, arguments: args }) as {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
  const text = result.content?.find((item) => item.type === 'text')?.text ?? '{}';
  return { isError: Boolean(result.isError), payload: JSON.parse(text) as Record<string, any> };
}

test('MCP shares L3 report fields with a real agent identity and exposes no takeover tool', async () => {
  const dataDir = makeTempDir('offclock-v2-mcp-');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  const agent = await registerAgentHttp(running.url, TEST_ADMIN_TOKEN, 'mcp-worker');
  const chat = await requestJson<{ conversation: { id: string } }>(running.url, 'POST', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'group', name: 'mcp-group', members: [{ kind: 'agent', agentId: agent.id }] },
  });
  assert.equal(chat.status, 201, chat.text);
  const groupId = chat.data.conversation.id;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'src', 'mcp-server.ts')],
    env: { ...process.env, OFFCLOCK_BOARD_URL: running.url, OFFCLOCK_AGENT_TOKEN: agent.token, OFFCLOCK_WORKSPACE: 'default' } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'v2-test', version: '0.1.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    assert.ok(names.includes('post_progress'));
    assert.ok(!names.includes('takeover_task'));
    assert.ok(!names.some((name) => name.includes('takeover')));
    const postSchema = JSON.stringify(tools.tools.find((tool) => tool.name === 'post_progress')?.inputSchema ?? {});
    assert.ok(postSchema.includes('remainingWork'));
    assert.ok(postSchema.includes('resourceRefs'));
    const postTool = tools.tools.find((tool) => tool.name === 'post_progress');
    assert.ok(postTool?.description);
    assert.doesNotMatch(postTool.description, /human review/, 'post_progress must not imply a human-only review decision');
    assert.match(postTool.description, /explicitly authorized group representative, human or agent, for grouped L1/);
    assert.match(postTool.description, /effective authorized human group representative for grouped L2\/L3/);

    // Real agent token: create L3, claim, report 60%, report 100%, submit.
    const created = await mcpCall(client, 'create_task', {
      title: 'mcp L3', authorizationLevel: 'L3', remainingWork: 'demo', resourceRefs: ['mcp://ref'], deadlineAt: '2027-01-01T00:00:00.000Z',
    });
    assert.equal(created.isError, false, JSON.stringify(created.payload));
    assert.equal(created.payload.task.authorizationLevel, 'L3');
    assert.equal(created.payload.task.remainingWork, 'demo');
    assert.deepEqual(created.payload.task.resourceRefs, ['mcp://ref']);
    const taskId = created.payload.task.id as string;

    const claim = await mcpCall(client, 'claim_task', { taskId, leaseSeconds: 120 });
    assert.equal(claim.isError, false, JSON.stringify(claim.payload));
    assert.equal(claim.payload.task.status, 'open', 'L3 claim leaves formal status unchanged');
    assert.equal(claim.payload.task.leaseActive, true);
    const leaseToken = claim.payload.lease.token as string;

    const at60 = await mcpCall(client, 'post_progress', {
      taskId, leaseToken, message: 'mcp sixty', progress: 60,
      remainingWork: 'left mcp', resourceRefs: ['mcp://ref2'],
    });
    assert.equal(at60.isError, false, JSON.stringify(at60.payload));
    assert.equal(at60.payload.task.status, 'open');
    assert.equal(at60.payload.task.progress, 60);
    assert.equal(at60.payload.task.remainingWork, 'left mcp');
    assert.deepEqual(at60.payload.task.resourceRefs, ['mcp://ref2']);
    assert.equal(at60.payload.task.leaseActive, true);

    const at100 = await mcpCall(client, 'post_progress', {
      taskId, leaseToken, message: 'mcp hundred', progress: 100,
    });
    assert.equal(at100.isError, false, JSON.stringify(at100.payload));
    assert.equal(at100.payload.task.status, 'open');
    assert.equal(at100.payload.task.progress, 100);
    assert.equal(at100.payload.task.leaseActive, true);

    const submit = await mcpCall(client, 'update_task_status', {
      taskId, leaseToken, status: 'review',
    });
    assert.equal(submit.isError, false, JSON.stringify(submit.payload));
    assert.equal(submit.payload.task.status, 'open', 'L3 submit report leaves formal status unchanged');
    assert.equal(submit.payload.task.progress, 100);
    assert.equal(submit.payload.task.leaseActive, true, 'L3 submit report keeps the lease');

    // Real agent identity cannot change L3 responsible group (human-only boundary).
    const forbiddenGroup = await mcpCall(client, 'update_task', { taskId, responsibleGroupId: groupId });
    assert.equal(forbiddenGroup.isError, true);
    assert.equal(forbiddenGroup.payload.error?.code, 'forbidden');

    // L1 update_task still allows setting responsibleGroupId on an ungrouped
    // task; clearing an already-grouped L1 requires the current group's
    // explicit representative (here the agent, once authorized).
    const l1 = await mcpCall(client, 'create_task', { title: 'mcp L1 metadata' });
    assert.equal(l1.isError, false, JSON.stringify(l1.payload));
    assert.equal(l1.payload.task.authorizationLevel, 'L1');
    const setGroup = await mcpCall(client, 'update_task', { taskId: l1.payload.task.id, responsibleGroupId: groupId });
    assert.equal(setGroup.isError, false, JSON.stringify(setGroup.payload));
    assert.equal(setGroup.payload.task.responsibleGroupId, groupId);
    const clearWithoutRep = await mcpCall(client, 'update_task', { taskId: l1.payload.task.id, responsibleGroupId: '' });
    assert.equal(clearWithoutRep.isError, true);
    assert.equal(clearWithoutRep.payload.error?.code, 'forbidden');
    const authorizeRep = await requestJson(running.url, 'PUT', `/api/groups/${groupId}/representatives/agent/${agent.id}`, {
      token: TEST_ADMIN_TOKEN, body: {},
    });
    assert.equal(authorizeRep.status, 200, authorizeRep.text);
    const clearGroup = await mcpCall(client, 'update_task', { taskId: l1.payload.task.id, responsibleGroupId: '' });
    assert.equal(clearGroup.isError, false, JSON.stringify(clearGroup.payload));
    assert.equal(clearGroup.payload.task.responsibleGroupId, null);

    // Numeric deadlines over MCP: epoch zero, a normal epoch, and an
    // out-of-range value rejected by the shared server validation.
    const epoch = await mcpCall(client, 'create_task', { title: 'mcp epoch deadline', deadlineAt: 0 });
    assert.equal(epoch.isError, false, JSON.stringify(epoch.payload));
    assert.equal(epoch.payload.task.deadlineAt, '1970-01-01T00:00:00.000Z');
    const numeric = await mcpCall(client, 'create_task', { title: 'mcp numeric deadline', deadlineAt: 1_800_000_000_000 });
    assert.equal(numeric.isError, false, JSON.stringify(numeric.payload));
    assert.equal(numeric.payload.task.deadlineAt, new Date(1_800_000_000_000).toISOString());
    const tooLarge = await mcpCall(client, 'create_task', { title: 'mcp bad deadline', deadlineAt: 8_640_000_000_000_001 });
    assert.equal(tooLarge.isError, true, JSON.stringify(tooLarge.payload));
    assert.equal(tooLarge.payload.error?.code, 'validation_error');
    const numericUpdate = await mcpCall(client, 'update_task', { taskId: numeric.payload.task.id, deadlineAt: 0 });
    assert.equal(numericUpdate.isError, false, JSON.stringify(numericUpdate.payload));
    assert.equal(numericUpdate.payload.task.deadlineAt, '1970-01-01T00:00:00.000Z');
  } finally {
    await client.close().catch(() => undefined);
    await running.app.close();
    cleanupDir(dataDir);
  }
});

test('L3 formal switches preserve executor progress/history and done requires review', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'preserve-owners', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G3', [humans.keeper, humans.keeper2]);
    const agent = fixture.register('worker-a');
    const created = service.createTask(admin, {
      title: 'Preserve progress', authorizationLevel: 'L3', responsibleGroupId: groupId,
    }).task;
    const claim = service.claimTask(agent.actor, created.id, {});
    service.postProgress(agent.actor, created.id, { leaseToken: claim.lease.token, message: 'at sixty', progress: 60 });
    fixture.advance(61_000);
    service.reapExpiredLeases();
    const taken = service.takeoverTask(humans.keeper, created.id, { expectedLeaseGeneration: claim.lease.generation });
    assert.equal(taken.progress, 60);

    const logsBefore = service.getTaskDetail(admin, created.id).progressLog?.length ?? 0;
    const progressEventsBefore = service.listEvents(admin, { taskId: created.id, limit: 200 }).events
      .filter((event) => event.type === 'task.progress').length;

    // Non-executor formal review must not rewrite progress or emit a progress event.
    const formalReview = service.updateTask(humans.keeper2, created.id, { status: 'review' });
    assert.equal(formalReview.status, 'review');
    assert.equal(formalReview.progress, 60);
    assert.equal(formalReview.progressLog?.length, logsBefore);
    assert.equal(
      service.listEvents(admin, { taskId: created.id, limit: 200 }).events.filter((event) => event.type === 'task.progress').length,
      progressEventsBefore,
    );

    // Returning from review keeps the same reported progress and history;
    // the only new log row is the return reason itself.
    const reopened = service.updateTask(humans.keeper2, created.id, { status: 'open', changesRequestedReason: 'Reported progress does not match the review claim' });
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.progress, 60);
    assert.equal(reopened.progressLog?.length, logsBefore + 1);
    assert.equal(reopened.progressLog?.at(-1)?.kind, 'return');
    assert.equal(reopened.progressLog?.at(-1)?.message, 'Reported progress does not match the review claim');

    // Formal done is only allowed from review.
    const invalidDone = expectHttpError(() => service.updateTask(humans.keeper2, created.id, { status: 'done' }), 409, 'invalid_transition');
    assert.equal((invalidDone.details as { from?: string } | undefined)?.from, 'open');
    assert.equal(service.getTaskDetail(admin, created.id).status, 'open');
    service.updateTask(humans.keeper2, created.id, { status: 'in_progress' });
    expectHttpError(() => service.updateTask(humans.keeper2, created.id, { status: 'done' }), 409, 'invalid_transition');
    assert.equal(service.getTaskDetail(admin, created.id).status, 'in_progress');

    // Mixed formal+report: non-executor cannot smuggle a report; executor can
    // combine both authorities and the explicit report wins.
    expectHttpError(() => service.updateTask(humans.keeper2, created.id, { status: 'blocked', progress: 99 }), 403);
    assert.equal(service.getTaskDetail(admin, created.id).progress, 60);
    assert.equal(service.getTaskDetail(admin, created.id).status, 'in_progress');
    const combined = service.updateTask(humans.keeper, created.id, { status: 'blocked', progress: 75 });
    assert.equal(combined.status, 'blocked');
    assert.equal(combined.progress, 75);

    service.updateTask(humans.keeper2, created.id, { status: 'review' });
    const done = service.updateTask(humans.keeper2, created.id, { status: 'done' });
    assert.equal(done.status, 'done');
    assert.equal(done.progress, 75, 'done preserves executor reported progress instead of forcing 100');
    assert.equal(done.completedByName, 'keeper2');

    // Completion gates still apply to formal review/done.
    const blocker = service.createTask(admin, { title: 'unfinished blocker' }).task;
    const gated = service.createTask(admin, {
      title: 'gated L3', authorizationLevel: 'L3', responsibleGroupId: groupId, dependsOn: [blocker.id],
    }).task;
    expectHttpError(() => service.updateTask(humans.keeper, gated.id, { status: 'review' }), 409, 'completion_blocked');
    expectHttpError(() => service.updateTask(humans.keeper, gated.id, { status: 'done' }), 409, 'invalid_transition');
    assert.equal(service.getTaskDetail(admin, gated.id).status, 'open');
  } finally {
    fixture.cleanup();
  }
});

test('replaced legacy admin fallback: pure-agent groups stay G1 with explicit representatives and no admin override', async () => {
  // Rationale for replacing the old fallback assertions: the confirmed design
  // removes admin auto-decisions/takeover for group tasks. Pure-agent groups
  // are capped at G1, may explicitly authorize an agent representative for L1
  // decisions, and admins (bearer or session) no longer substitute for an
  // authorized representative.
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agentA = fixture.register('pure-a');
    const agentB = fixture.register('pure-b');
    const pureGroup = humans.chat.createConversation(agentA.actor, {
      kind: 'group', name: 'pure-agents', members: [{ kind: 'agent', agentId: agentB.agentId }],
    });
    const pureGroupId = pureGroup.conversation.id;
    assert.equal(pureGroup.conversation.groupLevel, 'G1');
    assert.equal(pureGroup.conversation.frozen, false);

    // Pure-agent G1 groups cannot hold L2/L3 tasks or upgrade without a human.
    expectHttpError(
      () => service.createTask(admin, { title: 'pure L2', authorizationLevel: 'L2', responsibleGroupId: pureGroupId }),
      409,
      'group_level_insufficient',
    );
    expectHttpError(
      () => service.createTask(admin, { title: 'pure L3', authorizationLevel: 'L3', responsibleGroupId: pureGroupId }),
      409,
      'group_level_insufficient',
    );
    expectHttpError(
      () => humans.chat.setGroupLevel(admin, pureGroupId, { groupLevel: 'G2' }),
      409,
      'group_requires_human_representative',
    );
    expectHttpError(
      () => humans.chat.setGroupLevel(admin, pureGroupId, { groupLevel: 'G3' }),
      409,
      'group_requires_human_representative',
    );

    // Adding a human member does not automatically promote the group.
    const addedHuman = humans.chat.addGroupMembers(admin, pureGroupId, {
      members: [{ kind: 'member', username: 'keeper' }],
    });
    assert.equal(addedHuman.groupLevel, 'G1');
    assert.equal(addedHuman.effectiveHumanRepresentativeCount, 0);
    assert.equal(addedHuman.frozen, false);

    // Explicitly authorize an agent representative for G1 decisions.
    const authorized = humans.chat.authorizeRepresentative(admin, pureGroupId, 'agent', agentA.agentId);
    assert.ok(authorized.representatives.some((rep) => rep.kind === 'agent' && rep.subjectId === agentA.agentId && rep.effective));

    const l1 = service.createTask(admin, {
      title: 'pure L1', authorizationLevel: 'L1', responsibleGroupId: pureGroupId,
    }).task;
    const claim = service.claimTask(agentB.actor, l1.id, {});
    const review = service.updateTask(agentB.actor, l1.id, { leaseToken: claim.lease.token, status: 'review' });
    assert.equal(review.status, 'review');

    // Unauthorized member, admin bearer, session admin, and outsider cannot decide.
    expectHttpError(() => service.decideTask(agentB.actor, l1.id, { status: 'done' }), 403);
    expectHttpError(() => service.updateTask(admin, l1.id, { status: 'cancelled' }), 403);
    expectHttpError(() => service.updateTask(humans.sessionAdmin, l1.id, { status: 'done' }), 403);
    expectHttpError(() => service.updateTask(humans.outsider, l1.id, { status: 'done' }), 403);
    assert.equal(service.getTaskDetail(admin, l1.id).status, 'review');

    // The explicitly authorized agent representative decides without a lease.
    const done = service.decideTask(agentA.actor, l1.id, { status: 'done' });
    assert.equal(done.status, 'done');
    assert.equal(done.completedByName, 'pure-a');
    const event = service.listEvents(admin, { taskId: l1.id, limit: 200 }).events
      .filter((item) => item.type === 'task.status_changed').at(-1);
    assert.ok(event);
    assert.equal(event.data.decision, true);
    assert.equal(event.data.authorizedRepresentative, true);
    assert.equal(event.data.changedByAgentId, agentA.agentId);
    assert.equal(event.data.changedByName, 'pure-a');
    assert.equal(event.data.adminFallback, undefined, 'removed admin fallback is never audited as an implicit authority');
  } finally {
    fixture.cleanup();
  }
});

test('L2 return-for-modification (review to open) requires an authorized signed-in human', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'return-owners', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G2', [humans.keeper, humans.keeper2]);
    const agent = fixture.register('agent-a');
    const task = service.createTask(admin, {
      title: 'L2 return', authorizationLevel: 'L2', responsibleGroupId: groupId,
    }).task;
    const claim = service.claimTask(agent.actor, task.id, {});
    service.updateTask(agent.actor, task.id, { leaseToken: claim.lease.token, status: 'review' });
    assert.equal(service.getTaskDetail(admin, task.id).status, 'review');

    expectHttpError(() => service.updateTask(admin, task.id, { status: 'open' }), 403);
    expectHttpError(() => service.updateTask(humans.outsider, task.id, { status: 'open' }), 403);
    expectHttpError(() => service.updateTask(humans.sessionAdmin, task.id, { status: 'open' }), 403);
    expectHttpError(() => service.updateTask(humans.keeper, task.id, { status: 'open', progress: 10 }), 403);
    assert.equal(service.getTaskDetail(admin, task.id).status, 'review');

    const returned = service.updateTask(humans.keeper, task.id, { status: 'open', changesRequestedReason: 'L2 wording is still ambiguous' });
    assert.equal(returned.status, 'open');
    assert.equal(returned.assignee, null);
    assert.equal(returned.leaseActive, false);
    assert.equal(returned.submittedAt, null);

    // Grouped L2 in-flight moves no longer fall back to admins: the
    // authorized representative owns them, while ungrouped L2 keeps legacy
    // admin in-flight compatibility.
    const inFlight = service.createTask(admin, {
      title: 'L2 in-flight return', authorizationLevel: 'L2', responsibleGroupId: groupId,
    }).task;
    service.claimTask(agent.actor, inFlight.id, {});
    expectHttpError(() => service.updateTask(admin, inFlight.id, { status: 'blocked' }), 403);
    expectHttpError(() => service.updateTask(humans.sessionAdmin, inFlight.id, { status: 'blocked' }), 403);
    assert.equal(service.updateTask(humans.keeper, inFlight.id, { status: 'blocked' }).status, 'blocked');
    assert.equal(service.updateTask(humans.keeper, inFlight.id, { status: 'open' }).status, 'open');

    const ungroupedInFlight = service.createTask(admin, {
      title: 'L2 ungrouped in-flight', authorizationLevel: 'L2',
    }).task;
    service.claimTask(agent.actor, ungroupedInFlight.id, {});
    assert.equal(service.updateTask(admin, ungroupedInFlight.id, { status: 'blocked' }).status, 'blocked');
    assert.equal(service.updateTask(admin, ungroupedInFlight.id, { status: 'open' }).status, 'open');
  } finally {
    fixture.cleanup();
  }
});

test('task detail exposes server-computed permissions for each request identity', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agent = fixture.register('perm-worker');
    const secondAgent = fixture.register('perm-worker-2');
    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'permission-owners', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G3', [humans.keeper, humans.keeper2]);

    // Explicitly authorized group representatives may cancel L2 tasks from
    // every nonterminal status.
    for (const status of ['open', 'in_progress', 'blocked', 'review'] as const) {
      const task = service.createTask(admin, {
        title: `L2 cancel ${status}`, authorizationLevel: 'L2', responsibleGroupId: groupId,
      }).task;
      if (status !== 'open') {
        const claim = service.claimTask(agent.actor, task.id, {});
        if (status === 'review') service.updateTask(agent.actor, task.id, { leaseToken: claim.lease.token, status: 'review' });
        else if (status === 'blocked') service.updateTask(agent.actor, task.id, { leaseToken: claim.lease.token, status: 'blocked' });
      }
      const keeperDetail = service.getTaskDetail(humans.keeper, task.id);
      assert.equal(keeperDetail.permissions.canDecide, true, `${status}: keeper can decide`);
      assert.equal(keeperDetail.permissions.canCancel, true, `${status}: keeper can cancel`);
      assert.equal(keeperDetail.permissions.canApprove, status === 'review');
      assert.equal(keeperDetail.permissions.canRequestChanges, status === 'review');
      assert.deepEqual(keeperDetail.permissions.allowedFormalStatuses, []);
      for (const denied of [humans.outsider, humans.sessionAdmin, admin]) {
        const deniedDetail = service.getTaskDetail(denied, task.id);
        assert.equal(deniedDetail.permissions.canDecide, false, `${status}: unauthorized cannot decide`);
        assert.equal(deniedDetail.permissions.canCancel, false, `${status}: unauthorized cannot cancel`);
      }
      const cancelled = service.updateTask(humans.keeper, task.id, { status: 'cancelled' });
      assert.equal(cancelled.status, 'cancelled');
      const event = service.listEvents(admin, { taskId: task.id, limit: 200 }).events
        .filter((item) => item.type === 'task.status_changed' && item.data.to === 'cancelled')
        .at(-1);
      assert.equal(event?.data.changedByUserId, humans.keeper.userId);
      assert.equal(event?.data.changedByName, 'keeper');
    }

    // L3: permissions track lease/takeover/formal status state.
    const l3 = service.createTask(admin, {
      title: 'L3 permissions', authorizationLevel: 'L3', responsibleGroupId: groupId,
    }).task;
    const initial = service.getTaskDetail(humans.keeper, l3.id);
    assert.equal(initial.permissions.canDecide, true);
    assert.equal(initial.permissions.canChangeFormalStatus, true);
    assert.deepEqual(initial.permissions.allowedFormalStatuses, ['in_progress', 'blocked', 'review', 'cancelled']);
    assert.equal(initial.permissions.canTakeOver, false, 'never-leased L3 offers no takeover');
    assert.equal(initial.permissions.canReportProgress, false);

    const claim = service.claimTask(agent.actor, l3.id, {});
    const active = service.getTaskDetail(humans.keeper, l3.id);
    assert.equal(active.permissions.canTakeOver, false, 'active lease blocks takeover');
    assert.equal(active.permissions.canReportProgress, false);
    const agentView = service.getTaskDetail(agent.actor, l3.id);
    assert.equal(agentView.permissions.canReportProgress, true);
    assert.equal(agentView.permissions.canDecide, false);

    fixture.advance(61_000);
    service.reapExpiredLeases();
    const lost = service.getTaskDetail(humans.keeper, l3.id);
    assert.equal(lost.permissions.canTakeOver, true);
    for (const denied of [humans.outsider, humans.sessionAdmin, admin]) {
      const deniedDetail = service.getTaskDetail(denied, l3.id);
      assert.equal(deniedDetail.permissions.canDecide, false);
      assert.equal(deniedDetail.permissions.canChangeFormalStatus, false);
      assert.equal(deniedDetail.permissions.canTakeOver, false);
      assert.deepEqual(deniedDetail.permissions.allowedFormalStatuses, []);
    }

    const taken = service.takeoverTask(humans.keeper, l3.id, { expectedLeaseGeneration: claim.lease.generation });
    assert.equal(taken.permissions.canTakeOver, false, 'already taken over offers no repeat takeover');
    assert.equal(taken.permissions.canReportProgress, true);
    const keeper2View = service.getTaskDetail(humans.keeper2, l3.id);
    assert.equal(keeper2View.permissions.canDecide, true);
    assert.equal(keeper2View.permissions.canRequestChanges, false);
    assert.equal(keeper2View.permissions.canTakeOver, false);
    assert.equal(keeper2View.permissions.canReportProgress, false);
    assert.ok(!keeper2View.permissions.allowedFormalStatuses.includes('done'), 'done is not offered outside review');

    service.updateTask(humans.keeper2, l3.id, { status: 'review' });
    const review = service.getTaskDetail(humans.keeper2, l3.id);
    assert.equal(review.permissions.canApprove, true);
    assert.equal(review.permissions.canRequestChanges, true);
    assert.ok(review.permissions.allowedFormalStatuses.includes('done'));
    const reviewEvent = service.listEvents(admin, { taskId: l3.id, limit: 200 }).events
      .filter((item) => item.type === 'task.status_changed').at(-1);
    assert.equal(reviewEvent?.data.changedByUserId, humans.keeper2.userId);
    assert.equal(reviewEvent?.data.changedByName, 'keeper2');

    // Completion gates remove review/done from allowed formal statuses.
    const blocker = service.createTask(admin, { title: 'permission blocker' }).task;
    const gated = service.createTask(admin, {
      title: 'Gated L3 permissions', authorizationLevel: 'L3', responsibleGroupId: groupId, dependsOn: [blocker.id],
    }).task;
    const gatedView = service.getTaskDetail(humans.keeper, gated.id);
    assert.ok(!gatedView.permissions.allowedFormalStatuses.includes('review'));
    assert.ok(!gatedView.permissions.allowedFormalStatuses.includes('done'));

    service.updateTask(humans.keeper2, l3.id, { status: 'done' });
    const terminal = service.getTaskDetail(humans.keeper2, l3.id);
    assert.equal(terminal.permissions.canDecide, false);
    assert.equal(terminal.permissions.canChangeFormalStatus, false);
    assert.equal(terminal.permissions.canTakeOver, false);
    assert.equal(terminal.permissions.canReportProgress, false);
    assert.deepEqual(terminal.permissions.allowedFormalStatuses, []);

    // Pure-agent groups stay G1 and expose no admin/session fallback; an
    // explicitly authorized agent representative sees L1 decision permissions.
    const pureGroup = humans.chat.createConversation(agent.actor, {
      kind: 'group', name: 'pure-permission-agents', members: [{ kind: 'agent', agentId: secondAgent.agentId }],
    });
    const pureGroupId = pureGroup.conversation.id;
    expectHttpError(
      () => service.createTask(admin, { title: 'Pure L2 permissions', authorizationLevel: 'L2', responsibleGroupId: pureGroupId }),
      409,
      'group_level_insufficient',
    );
    const pureL1 = service.createTask(admin, {
      title: 'Pure L1 permissions', authorizationLevel: 'L1', responsibleGroupId: pureGroupId,
    }).task;
    for (const denied of [humans.sessionAdmin, humans.keeper, admin, secondAgent.actor]) {
      const detail = service.getTaskDetail(denied, pureL1.id);
      assert.equal(detail.permissions.canDecide, false);
      assert.equal(detail.permissions.canCancel, false);
    }
    humans.chat.authorizeRepresentative(admin, pureGroupId, 'agent', agent.agentId);
    assert.equal(service.getTaskDetail(agent.actor, pureL1.id).permissions.canDecide, true);
    assert.equal(service.getTaskDetail(agent.actor, pureL1.id).permissions.canCancel, true);
  } finally {
    fixture.cleanup();
  }
});

interface HttpHumanFixture {
  running: Awaited<ReturnType<typeof startTestApp>>;
  url: string;
  dataDir: string;
  adminToken: string;
  adminCookie: string;
  adminSession: { id: string; userId: string; username: string; role: string };
  adminSessionId: string;
  adminActor: BrowserActor;
  keeper: { actor: BrowserActor; sessionId: string; cookie: string };
  keeper2: { actor: BrowserActor; sessionId: string; cookie: string };
  outsider: { actor: BrowserActor; sessionId: string; cookie: string };
  agent: { id: string; name: string; token: string };
  createTask(body: Record<string, unknown>): Promise<string>;
  claimAgent(taskId: string, token: string): Promise<{ token: string; generation: number }>;
  agentPatch(taskId: string, token: string, leaseToken: string, body: Record<string, unknown>): Promise<void>;
  getTask(taskId: string): Promise<{
    status: string;
    progress: number;
    completedByName: string | null;
    progressLog: Array<{ message: string; progress: number; actor: { name: string } }>;
    permissions: Record<string, unknown>;
  }>;
}

async function startHttpHumanFixture(): Promise<HttpHumanFixture> {
  const dataDir = makeTempDir('offclock-v2-browser-');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  const url = running.url;
  const adminToken = TEST_ADMIN_TOKEN;
  const boot = await requestJson<{
    actor: BrowserActor;
    session: { id: string; userId: string; username: string; role: string };
  }>(url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'boss', password: 'BossPassw0rd!' }, headers: { Origin: url },
  });
  assert.equal(boot.status, 201, boot.text);
  const adminCookie = cookieFrom(boot);
  const adminSession = boot.data.session;
  const createAndLogin = async (username: string, password: string) => {
    const created = await requestJson(url, 'POST', '/api/members', {
      token: adminToken, body: { username, password },
    });
    assert.equal(created.status, 201, created.text);
    const login = await requestJson<{ actor: BrowserActor; session: { id: string } }>(url, 'POST', '/api/auth/login', {
      body: { username, password }, headers: { Origin: url },
    });
    assert.equal(login.status, 200, login.text);
    return { actor: login.data.actor, sessionId: login.data.session.id, cookie: cookieFrom(login) };
  };
  const keeper = await createAndLogin('keeper', 'KeeperPassw0rd!');
  const keeper2 = await createAndLogin('keeper2', 'Keeper2Passw0rd!');
  const outsider = await createAndLogin('outsider', 'OutsiderPassw0rd!');
  const agent = await registerAgentHttp(url, adminToken, 'browser-agent');
  return {
    running,
    url,
    dataDir,
    adminToken,
    adminCookie,
    adminSession,
    adminSessionId: boot.data.session.id,
    adminActor: boot.data.actor,
    keeper,
    keeper2,
    outsider,
    agent,
    async createTask(body) {
      const response = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', { token: adminToken, body });
      assert.equal(response.status, 201, response.text);
      return response.data.task.id;
    },
    async claimAgent(taskId, token) {
      const response = await requestJson<{ lease: { token: string; generation: number } }>(
        url, 'POST', `/api/tasks/${taskId}/claim`, { token, body: {} },
      );
      assert.equal(response.status, 200, response.text);
      return response.data.lease;
    },
    async agentPatch(taskId, token, leaseToken, body) {
      const response = await requestJson(url, 'PATCH', `/api/tasks/${taskId}`, {
        token, body: { leaseToken, ...body },
      });
      assert.equal(response.status, 200, response.text);
    },
    async getTask(taskId) {
      const response = await requestJson<{
        task: {
          status: string;
          progress: number;
          completedByName: string | null;
          progressLog: Array<{ message: string; progress: number; actor: { name: string } }>;
          permissions: Record<string, unknown>;
        };
      }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
      assert.equal(response.status, 200, response.text);
      return response.data.task;
    },
  };
}

async function createGroupAs(fixture: HttpHumanFixture, creatorCookie: string): Promise<string> {
  const response = await requestJson<{ conversation: { id: string } }>(fixture.url, 'POST', '/api/chat/conversations', {
    headers: { Cookie: creatorCookie, Origin: fixture.url },
    body: { kind: 'group', name: 'browser-owners', members: [{ kind: 'member', username: 'keeper2' }] },
  });
  assert.equal(response.status, 201, response.text);
  const groupId = response.data.conversation.id;
  await configureGroupHttp(
    fixture.url,
    fixture.adminToken,
    groupId,
    'G3',
    [fixture.keeper.actor.userId as string, fixture.keeper2.actor.userId as string],
  );
  return groupId;
}

test('browser behavior: L2 group members cancel every nonterminal status; unauthorized humans see no decision actions', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const groupId = await createGroupAs(fixture, fixture.keeper.cookie);
    const tasks: Record<string, string> = {};
    tasks.open = await fixture.createTask({ title: 'L2 open', authorizationLevel: 'L2', responsibleGroupId: groupId });
    tasks.in_progress = await fixture.createTask({ title: 'L2 in progress', authorizationLevel: 'L2', responsibleGroupId: groupId });
    await fixture.claimAgent(tasks.in_progress, fixture.agent.token);
    tasks.blocked = await fixture.createTask({ title: 'L2 blocked', authorizationLevel: 'L2', responsibleGroupId: groupId });
    const blockedLease = await fixture.claimAgent(tasks.blocked, fixture.agent.token);
    await fixture.agentPatch(tasks.blocked, fixture.agent.token, blockedLease.token, { status: 'blocked' });
    tasks.review = await fixture.createTask({ title: 'L2 review', authorizationLevel: 'L2', responsibleGroupId: groupId });
    const reviewLease = await fixture.claimAgent(tasks.review, fixture.agent.token);
    await fixture.agentPatch(tasks.review, fixture.agent.token, reviewLease.token, { status: 'review' });
    // Outsider group member and group-outsider admin get no L2 decision buttons on the review page itself.
    const outsiderBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.outsider.cookie, actor: fixture.outsider.actor, sessionId: fixture.outsider.sessionId,
    });
    await outsiderBrowser.openTaskDetail(tasks.review as string);
    assert.equal(outsiderBrowser.findButton('Cancel task'), undefined);
    assert.equal(outsiderBrowser.findButton('Approve & mark done'), undefined);
    assert.equal(outsiderBrowser.findButton('Request changes (reopen)'), undefined);

    const adminBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.adminCookie, actor: fixture.adminActor, sessionId: fixture.adminSessionId,
    });
    await adminBrowser.openTaskDetail(tasks.review as string);
    assert.equal(adminBrowser.findButton('Cancel task'), undefined);
    assert.equal(adminBrowser.findButton('Approve & mark done'), undefined);
    assert.equal(adminBrowser.findButton('Request changes (reopen)'), undefined);
    assert.match(adminBrowser.bodyText(), /No actions are available for your account on this task/);

    const keeperBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.keeper.cookie, actor: fixture.keeper.actor, sessionId: fixture.keeper.sessionId,
    });
    for (const status of ['open', 'in_progress', 'blocked', 'review']) {
      const taskId = tasks[status] as string;
      await keeperBrowser.openTaskDetail(taskId);
      assert.ok(keeperBrowser.findButton('Cancel task'), `${status}: cancel button is rendered`);
      if (status === 'review') {
        assert.ok(keeperBrowser.findButton('Approve & mark done'));
        assert.ok(keeperBrowser.findButton('Request changes (reopen)'));
      } else {
        assert.equal(keeperBrowser.findButton('Approve & mark done'), undefined);
        assert.equal(keeperBrowser.findButton('Request changes (reopen)'), undefined);
      }
      await keeperBrowser.clickButton('Cancel task');
      assert.equal(keeperBrowser.findButton('Cancel task'), undefined, `${status}: refreshed terminal view hides actions`);
      const persisted = await fixture.getTask(taskId);
      assert.equal(persisted.status, 'cancelled', `${status}: browser cancel persisted`);
    }

    // Authorized member actually approves one review task and returns another.
    const approveId = await fixture.createTask({ title: 'L2 approve', authorizationLevel: 'L2', responsibleGroupId: groupId });
    const approveLease = await fixture.claimAgent(approveId, fixture.agent.token);
    await fixture.agentPatch(approveId, fixture.agent.token, approveLease.token, { status: 'review' });
    await keeperBrowser.openTaskDetail(approveId);
    await keeperBrowser.clickButton('Approve & mark done');
    assert.equal((await fixture.getTask(approveId)).status, 'done');

    const returnId = await fixture.createTask({ title: 'L2 return', authorizationLevel: 'L2', responsibleGroupId: groupId });
    const returnLease = await fixture.claimAgent(returnId, fixture.agent.token);
    await fixture.agentPatch(returnId, fixture.agent.token, returnLease.token, { status: 'review' });
    await keeperBrowser.openTaskDetail(returnId);
    await keeperBrowser.clickButton('Request changes (reopen)');
    const reasonArea = keeperBrowser.findById('detail-changes-reason-input');
    assert.ok(reasonArea, 'return opens the reason form instead of returning directly');
    assert.equal((await fixture.getTask(returnId)).status, 'review', 'opening the form alone does not change status');
    reasonArea.value = 'Browser return reason';
    await keeperBrowser.clickButton('Confirm return');
    const returnedTask = await fixture.getTask(returnId);
    assert.equal(returnedTask.status, 'open');
    assert.equal((returnedTask as unknown as { changesRequestedReason?: string }).changesRequestedReason, 'Browser return reason');
    assert.match(keeperBrowser.bodyText(), /Browser return reason/, 'refreshed detail shows the reason');
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser behavior: blank or cancelled return reasons never change status and failures keep the input', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const taskId = await fixture.createTask({ title: 'Reason guard return', authorizationLevel: 'L2' });
    const lease = await fixture.claimAgent(taskId, fixture.agent.token);
    await fixture.agentPatch(taskId, fixture.agent.token, lease.token, { status: 'review' });
    let failNextReturn = false;
    const adminBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url,
      cookie: fixture.adminCookie,
      actor: fixture.adminActor,
      sessionId: fixture.adminSessionId,
      interceptFetch: (url, init) => {
        if (failNextReturn && init.method === 'PATCH' && url.includes(`/api/tasks/${taskId}`)) {
          failNextReturn = false;
          return new Response(
            JSON.stringify({ error: { code: 'stale_lease_generation', message: 'Task lease generation has changed; refresh the task before updating it' } }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return null;
      },
    });
    await adminBrowser.openTaskDetail(taskId);
    await adminBrowser.clickButton('Request changes (reopen)');
    const reasonArea = adminBrowser.findById('detail-changes-reason-input');
    assert.ok(reasonArea, 'return opens the reason form');

    await adminBrowser.clickButton('Confirm return');
    assert.equal((await fixture.getTask(taskId)).status, 'review', 'blank reason must not return the task');
    assert.match(adminBrowser.bodyText(), /Enter a specific change reason/, 'blank reason is explained inline');
    reasonArea.value = '   ';
    await adminBrowser.clickButton('Confirm return');
    assert.equal((await fixture.getTask(taskId)).status, 'review', 'whitespace-only reason must not return the task');

    reasonArea.value = 'Typed but cancelled';
    await adminBrowser.clickButton('Cancel');
    assert.equal((await fixture.getTask(taskId)).status, 'review', 'cancelling must not return the task');
    const changesForm = adminBrowser.document.getElementById('modal-body')?.querySelector('.changes-form');
    assert.equal(changesForm?.hidden, true, 'cancel hides the form');

    await adminBrowser.clickButton('Request changes (reopen)');
    assert.equal(reasonArea.value, 'Typed but cancelled', 'cancel keeps the typed reason for a later retry');
    assert.equal(changesForm?.hidden, false, 'form reopens visible');
    reasonArea.value = 'Retry me after failure';
    failNextReturn = true;
    await adminBrowser.clickButton('Confirm return');
    assert.equal((await fixture.getTask(taskId)).status, 'review', 'failed return must not change status');
    assert.equal(reasonArea.value, 'Retry me after failure', 'failed return keeps the typed input');
    assert.equal(changesForm?.hidden, false, 'failed return keeps the form open');

    await adminBrowser.clickButton('Confirm return');
    assert.equal((await fixture.getTask(taskId)).status, 'open', 'retry after failure returns the task');
    assert.match(adminBrowser.bodyText(), /Retry me after failure/, 'refreshed detail shows the saved reason');
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser behavior: L3 takeover, refresh, progress persistence and formal status transitions use server permissions', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const groupId = await createGroupAs(fixture, fixture.keeper.cookie);
    const taskId = await fixture.createTask({
      title: 'L3 browser flow', authorizationLevel: 'L3', responsibleGroupId: groupId,
      remainingWork: 'initial left', resourceRefs: ['ref://a'],
    });
    const lease = await fixture.claimAgent(taskId, fixture.agent.token);
    const progressResponse = await requestJson(fixture.url, 'POST', `/api/tasks/${taskId}/progress`, {
      token: fixture.agent.token,
      body: { leaseToken: lease.token, message: 'agent sixty', progress: 60 },
    });
    assert.equal(progressResponse.status, 200, progressResponse.text);

    const keeperBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.keeper.cookie, actor: fixture.keeper.actor, sessionId: fixture.keeper.sessionId,
    });
    await keeperBrowser.openTaskDetail(taskId);
    assert.equal(keeperBrowser.findButton('Take over'), undefined, 'active lease offers no takeover');
    const activeSelect = keeperBrowser.findSelect('Formal status');
    assert.ok(activeSelect);
    const activeOptions = elementOptionValues(activeSelect);
    assert.ok(!activeOptions.includes('done'), 'done is not selectable before review');
    assert.ok(activeOptions.includes('review'));

    // Expire the lease; the next detail read reaps it and exposes takeover to author actors only.
    fixture.running.app.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, taskId);
    const outsiderBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.outsider.cookie, actor: fixture.outsider.actor, sessionId: fixture.outsider.sessionId,
    });
    await outsiderBrowser.openTaskDetail(taskId);
    assert.equal(outsiderBrowser.findButton('Take over'), undefined);
    assert.equal(outsiderBrowser.findSelect('Formal status'), undefined);
    const adminBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.adminCookie, actor: fixture.adminActor, sessionId: fixture.adminSessionId,
    });
    await adminBrowser.openTaskDetail(taskId);
    assert.equal(adminBrowser.findButton('Take over'), undefined);
    assert.equal(adminBrowser.findButton('Apply formal status'), undefined);
    assert.equal(adminBrowser.findSelect('Formal status'), undefined);
    assert.match(adminBrowser.bodyText(), /No actions are available for your account on this task/);

    await keeperBrowser.openTaskDetail(taskId);
    assert.ok(keeperBrowser.findButton('Take over'), 'lost generation offers takeover to an authorized human');
    await keeperBrowser.clickButton('Take over');
    assert.equal(keeperBrowser.findButton('Take over'), undefined, 'takeover entry disappears after success');
    assert.ok(keeperBrowser.progressForm(), 'human executor sees the progress form');

    // Simulate a page refresh with a fresh browser context: takeover stays gone and progress continues.
    const refreshedKeeper = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.keeper.cookie, actor: fixture.keeper.actor, sessionId: fixture.keeper.sessionId,
    });
    await refreshedKeeper.openTaskDetail(taskId);
    assert.equal(refreshedKeeper.findButton('Take over'), undefined);
    const progressForm = refreshedKeeper.progressForm();
    assert.ok(progressForm);
    const noteArea = progressForm.querySelector('textarea');
    const percentInput = progressForm.querySelector('input[type="number"]');
    assert.ok(noteArea && percentInput);
    noteArea.value = 'human progress after refresh';
    percentInput.value = '75';
    await refreshedKeeper.clickButton('Add update');
    const afterReport = await fixture.getTask(taskId);
    assert.equal(afterReport.status, 'open');
    assert.equal(afterReport.progress, 75);
    assert.ok(afterReport.progressLog.some((entry) => entry.message === 'human progress after refresh' && entry.progress === 75));
    assert.ok(afterReport.progressLog.some((entry) => entry.message === 'agent sixty'), 'earlier execution report is preserved');

    await refreshedKeeper.openTaskDetail(taskId);
    assert.ok(refreshedKeeper.progressForm(), 'progress form remains available after another refresh');
    assert.match(refreshedKeeper.bodyText(), /75%/);

    // Another authorized human edits formal status only: review -> open -> review -> done.
    const keeper2Browser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.keeper2.cookie, actor: fixture.keeper2.actor, sessionId: fixture.keeper2.sessionId,
    });
    await keeper2Browser.openTaskDetail(taskId);
    let formalSelect = keeper2Browser.findSelect('Formal status');
    assert.ok(formalSelect);
    assert.ok(!elementOptionValues(formalSelect).includes('done'), 'done is absent while task is not in review');
    setSelectValue(formalSelect, 'review');
    await keeper2Browser.clickButton('Apply formal status');
    let persisted = await fixture.getTask(taskId);
    assert.equal(persisted.status, 'review');
    assert.equal(persisted.progress, 75, 'formal review preserves reported progress');
    assert.equal(persisted.progressLog.length, afterReport.progressLog.length, 'formal switch adds no execution report');

    // The human executor can still report progress while formal status is review.
    await refreshedKeeper.openTaskDetail(taskId);
    const reviewProgressForm = refreshedKeeper.progressForm();
    assert.ok(reviewProgressForm, 'human executor sees the progress form in formal review');
    const reviewNoteArea = reviewProgressForm.querySelector('textarea');
    const reviewPercentInput = reviewProgressForm.querySelector('input[type="number"]');
    assert.ok(reviewNoteArea && reviewPercentInput);
    reviewNoteArea.value = 'human progress in review';
    reviewPercentInput.value = '80';
    await refreshedKeeper.clickButton('Add update');
    const inReviewReport = await fixture.getTask(taskId);
    assert.equal(inReviewReport.status, 'review', 'executor report does not change formal status');
    assert.equal(inReviewReport.progress, 80);
    assert.ok(inReviewReport.progressLog.some((entry) => entry.message === 'human progress in review' && entry.progress === 80));

    await keeper2Browser.openTaskDetail(taskId);
    formalSelect = keeper2Browser.findSelect('Formal status');
    assert.ok(formalSelect);
    assert.ok(elementOptionValues(formalSelect).includes('done'), 'done becomes available from review');
    setSelectValue(formalSelect, 'open');
    await keeper2Browser.clickButton('Apply formal status');
    const formalReasonArea = keeper2Browser.findById('detail-changes-reason-input');
    assert.ok(formalReasonArea, 'formal return also asks for a reason');
    assert.equal((await fixture.getTask(taskId)).status, 'review', 'opening the form alone does not change status');
    formalReasonArea.value = 'Formal return reason';
    await keeper2Browser.clickButton('Confirm return');
    assert.equal((await fixture.getTask(taskId)).status, 'open');

    await keeper2Browser.openTaskDetail(taskId);
    formalSelect = keeper2Browser.findSelect('Formal status');
    assert.ok(formalSelect);
    setSelectValue(formalSelect, 'review');
    await keeper2Browser.clickButton('Apply formal status');
    assert.equal((await fixture.getTask(taskId)).status, 'review');

    await keeper2Browser.openTaskDetail(taskId);
    formalSelect = keeper2Browser.findSelect('Formal status');
    assert.ok(formalSelect);
    setSelectValue(formalSelect, 'done');
    await keeper2Browser.clickButton('Apply formal status');
    persisted = await fixture.getTask(taskId);
    assert.equal(persisted.status, 'done');
    assert.equal(persisted.progress, 80);
    assert.equal(persisted.completedByName, 'keeper2');
    assert.ok(persisted.progressLog.some((entry) => entry.message === 'human progress in review' && entry.progress === 80));
    assert.ok(persisted.progressLog.some((entry) => entry.message === 'human progress after refresh' && entry.progress === 75));
    assert.ok(persisted.progressLog.some((entry) => entry.message === 'agent sixty'));

    await keeper2Browser.openTaskDetail(taskId);
    assert.equal(keeper2Browser.findSelect('Formal status'), undefined);
    assert.equal(keeper2Browser.findButton('Take over'), undefined);
    assert.equal(keeper2Browser.progressForm(), undefined);
    assert.match(keeper2Browser.bodyText(), /This task is closed and immutable/);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser behavior: board card, detail assignee, and search show the human executor after takeover', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const groupId = await createGroupAs(fixture, fixture.keeper.cookie);
    const taskId = await fixture.createTask({
      title: 'L3 board executor', authorizationLevel: 'L3', responsibleGroupId: groupId,
    });
    const lease = await fixture.claimAgent(taskId, fixture.agent.token);
    const progressResponse = await requestJson(fixture.url, 'POST', `/api/tasks/${taskId}/progress`, {
      token: fixture.agent.token,
      body: { leaseToken: lease.token, message: 'agent sixty', progress: 60 },
    });
    assert.equal(progressResponse.status, 200, progressResponse.text);
    fixture.running.app.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, taskId);

    const keeperBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.keeper.cookie, actor: fixture.keeper.actor, sessionId: fixture.keeper.sessionId,
    });
    await keeperBrowser.openTaskDetail(taskId);
    await keeperBrowser.clickButton('Take over');
    const form = keeperBrowser.progressForm();
    assert.ok(form);
    const noteArea = form.querySelector('textarea');
    const percentInput = form.querySelector('input[type="number"]');
    assert.ok(noteArea && percentInput);
    noteArea.value = 'human seventy five';
    percentInput.value = '75';
    await keeperBrowser.clickButton('Add update');

    const listResponse = await requestJson<{ tasks: Record<string, any>[] }>(fixture.url, 'GET', '/api/tasks', {
      headers: { Cookie: fixture.keeper.cookie, Origin: fixture.url },
    });
    assert.equal(listResponse.status, 200, listResponse.text);
    const tasks = listResponse.data.tasks;
    assert.equal(tasks.length, 1);

    keeperBrowser.renderBoard(tasks);
    const cardText = keeperBrowser.boardText();
    assert.match(cardText, /L3 board executor/);
    assert.match(cardText, /keeper/, 'board card shows the human executor, not Unassigned');
    assert.doesNotMatch(cardText, /Unassigned/);
    assert.match(cardText, /75%/);

    keeperBrowser.renderBoard(tasks, 'keeper');
    assert.match(keeperBrowser.boardText(), /L3 board executor/, 'search by executor name finds the task');
    keeperBrowser.renderBoard(tasks, 'no-such-person');
    assert.match(keeperBrowser.document.getElementById('board-result-count')?.textContent ?? '', /0 of 1/, 'unrelated search matches no tasks');
    assert.equal(keeperBrowser.document.getElementById('board-no-results')?.hidden, false);

    await keeperBrowser.openTaskDetail(taskId);
    assert.match(keeperBrowser.bodyText(), /Assigneekeeper/, 'detail assignee shows the human executor');
    assert.doesNotMatch(keeperBrowser.bodyText(), /AssigneeUnassigned/);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser behavior: board shows the human executor after L3 takeover in blocked and review', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const groupId = await createGroupAs(fixture, fixture.keeper.cookie);
    const taskId = await fixture.createTask({
      title: 'L3 board executor after takeover', authorizationLevel: 'L3', responsibleGroupId: groupId,
    });
    await fixture.claimAgent(taskId, fixture.agent.token);
    fixture.running.app.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, taskId);

    const keeperBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.keeper.cookie, actor: fixture.keeper.actor, sessionId: fixture.keeper.sessionId,
    });
    await keeperBrowser.openTaskDetail(taskId);
    await keeperBrowser.clickButton('Take over');
    assert.equal(keeperBrowser.findButton('Take over'), undefined, 'takeover succeeded');

    const adminBrowser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.adminCookie, actor: fixture.adminActor, sessionId: fixture.adminSessionId,
    });
    const keeper2Browser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.keeper2.cookie, actor: fixture.keeper2.actor, sessionId: fixture.keeper2.sessionId,
    });
    const setFormalStatus = async (status: string): Promise<void> => {
      await keeper2Browser.openTaskDetail(taskId);
      const select = keeper2Browser.findSelect('Formal status');
      assert.ok(select, `formal status select is available for ${status}`);
      assert.ok(elementOptionValues(select).includes(status), `${status} is an allowed formal status`);
      setSelectValue(select, status);
      await keeper2Browser.clickButton('Apply formal status');
      assert.equal((await fixture.getTask(taskId)).status, status);
    };
    const listTasks = async (): Promise<Record<string, any>[]> => {
      const response = await requestJson<{ tasks: Record<string, any>[] }>(fixture.url, 'GET', '/api/tasks', {
        headers: { Cookie: fixture.adminCookie, Origin: fixture.url },
      });
      assert.equal(response.status, 200, response.text);
      return response.data.tasks;
    };

    // The taken-over task has no lease; the board formal note still describes formal status separately from lease activity.
    await setFormalStatus('in_progress');
    adminBrowser.renderBoard(await listTasks());
    assert.match(adminBrowser.boardText(), /L3 board executor after takeover/);
    assert.match(adminBrowser.boardText(), /keeper/);
    assert.doesNotMatch(adminBrowser.boardText(), /Unassigned/);
    assert.match(adminBrowser.boardFormalNoteText(), /Formal status is separate from lease activity/);
    assert.doesNotMatch(adminBrowser.boardFormalNoteText(), /approved by admin/i);
    assert.equal(adminBrowser.boardActionText(), '', 'no actionable hint for a plain in-progress task');

    await setFormalStatus('blocked');
    adminBrowser.renderBoard(await listTasks());
    assert.match(adminBrowser.boardText(), /keeper/);
    assert.doesNotMatch(adminBrowser.boardText(), /Unassigned/);
    assert.match(adminBrowser.boardActionText(), /1 blocked/);

    await setFormalStatus('review');
    adminBrowser.renderBoard(await listTasks());
    assert.match(adminBrowser.boardText(), /keeper/);
    assert.doesNotMatch(adminBrowser.boardText(), /Unassigned/);
    assert.match(adminBrowser.boardActionText(), /1 need review/);

    // A responsible-group member (not the admin) approves done; the formal note stays neutral.
    await setFormalStatus('done');
    adminBrowser.renderBoard(await listTasks());
    assert.match(adminBrowser.boardText(), /keeper/);
    assert.match(adminBrowser.boardFormalNoteText(), /authorized approver/);
    assert.doesNotMatch(adminBrowser.boardFormalNoteText(), /approved by admin/i);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser MVP reduction: nav menu focus, WeChat collapse/connected, create kind sync, trusted actor name, and empty-board single entry', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const browser = createTaskDetailBrowser({
      baseUrl: fixture.url, cookie: fixture.adminCookie, actor: fixture.adminActor, sessionId: fixture.adminSessionId, session: fixture.adminSession,
    });
    // Trusted session username (boss) wins over the generic admin actor name.
    browser.renderActorChip();
    const chip = browser.document.getElementById('actor-chip');
    assert.ok(chip && chip.textContent.includes('boss'), `actor chip shows trusted name, got: ${chip?.textContent}`);
    // Nav menus: open, re-trigger closes, Esc-style close returns focus to the open menu only.
    const morePanel = browser.document.getElementById('nav-more-panel')!;
    const actionsPanel = browser.document.getElementById('nav-actions-panel')!;
    const moreBtn = browser.document.getElementById('nav-more-btn')!;
    const actionsBtn = browser.document.getElementById('nav-actions-btn')!;
    assert.equal(morePanel.hidden, true);
    browser.toggleNavMenu('nav-more-btn', 'nav-more-panel');
    assert.equal(morePanel.hidden, false);
    browser.toggleNavMenu('nav-more-btn', 'nav-more-panel');
    assert.equal(morePanel.hidden, true, 're-trigger closes More');
    browser.toggleNavMenu('nav-more-btn', 'nav-more-panel');
    browser.toggleNavMenu('nav-actions-btn', 'nav-actions-panel');
    assert.equal(morePanel.hidden, true, 'opening Actions closes More');
    assert.equal(actionsPanel.hidden, false);
    browser.closeNavMenus({ returnFocus: true });
    assert.equal(actionsPanel.hidden, true);
    assert.equal(browser.document.activeElement, actionsBtn, 'Esc close returns focus to Actions, not More');
    browser.toggleNavMenu('nav-more-btn', 'nav-more-panel');
    browser.closeNavMenus({ returnFocus: true });
    assert.equal(browser.document.activeElement, moreBtn, 'Esc close returns focus to More when only More was open');
    // WeChat: disconnected collapsed, expanded can collapse again, connected shows warning/status.
    browser.state.chat.conversations = [];
    browser.state.weixin = { data: { connected: false, state: 'disconnected', conversationId: null, conversationTitle: null, qrImage: null, needsVerifyCode: false, error: null }, selectedConversationId: '', loading: false, polling: false, actionPending: false, pinDraft: '', configOpen: false };
    browser.renderWeixinPanel({ force: true });
    assert.match(browser.weixinPanelText(), /WeChat setup/);
    assert.doesNotMatch(browser.weixinPanelText(), /Connect WeChat/, 'disconnected setup is collapsed by default');
    assert.match(browser.weixinPanelText(), /Disconnected/);
    const weixinPanel = browser.document.getElementById('weixin-panel')!;
    const toggle = weixinPanel.querySelector('#weixin-config-toggle')!;
    assert.ok(toggle, 'collapsed toggle exists');
    await toggle.click();
    assert.match(browser.weixinPanelText(), /Connect WeChat/, 'toggle expands full setup');
    assert.ok(weixinPanel.querySelector('#weixin-config-toggle'), 'expanded setup still offers a collapse toggle');
    await weixinPanel.querySelector('#weixin-config-toggle')!.click();
    assert.doesNotMatch(browser.weixinPanelText(), /Connect WeChat/, 'toggle collapses setup again');
    browser.state.weixin.data = { connected: true, state: 'connected', conversationId: 'c1', conversationTitle: 'Ops room', qrImage: null, needsVerifyCode: false, error: null };
    browser.state.weixin.configOpen = true;
    browser.renderWeixinPanel({ force: true });
    assert.match(browser.weixinPanelText(), /shared/i);
    assert.match(browser.weixinPanelText(), /Connected/);
    assert.match(browser.weixinPanelText(), /Ops room/);
    assert.match(browser.weixinPanelText(), /Disconnect/);
    // WeChat error state follows configOpen: toggle actually collapses/expands (not a dead control).
    browser.state.weixin.data = { connected: false, state: 'error', conversationId: null, conversationTitle: null, qrImage: null, needsVerifyCode: false, error: 'resume_failed' };
    browser.state.weixin.configOpen = false;
    browser.renderWeixinPanel({ force: true });
    assert.match(browser.weixinPanelText(), /Setup failed/);
    assert.doesNotMatch(browser.weixinPanelText(), /Connect WeChat/, 'error with config closed stays collapsed but shows the error');
    const errorToggle = weixinPanel.querySelector('#weixin-config-toggle')!;
    assert.ok(errorToggle, 'error collapsed toggle exists');
    await errorToggle.click();
    assert.match(browser.weixinPanelText(), /Connect WeChat/, 'error toggle expands setup for retry/disconnect');
    await weixinPanel.querySelector('#weixin-config-toggle')!.click();
    assert.doesNotMatch(browser.weixinPanelText(), /Connect WeChat/, 'error toggle collapses setup again');
    assert.equal(browser.state.weixin.configOpen, false);
    // Empty board: header create entry hidden, empty panel is the single entry.
    browser.renderBoard([]);
    assert.equal(browser.document.getElementById('publish-goal-btn')?.hidden, true);
    assert.match(browser.document.getElementById('board-empty')?.textContent ?? '', /\+ New/);
    // Create: defaults and kind-switch syncs modal title + submit text.
    await browser.openCreateTaskModal({ kind: 'goal' });
    assert.equal(browser.document.getElementById('modal-title')?.textContent, 'Publish a goal');
    assert.equal(browser.findById('create-priority')?.value, 'normal');
    assert.equal(browser.findById('create-auth')?.value, 'L1');
    assert.equal(browser.findById('create-group')?.value, '');
    const kindSelect = browser.findById('create-kind')!;
    assert.ok(kindSelect, 'kind select exists in More options');
    setSelectValue(kindSelect, 'task');
    await kindSelect.dispatch('change');
    assert.equal(browser.document.getElementById('modal-title')?.textContent, 'New task');
    assert.equal(browser.findById('create-task-submit')?.textContent, 'Create task');
    setSelectValue(kindSelect, 'goal');
    await kindSelect.dispatch('change');
    assert.equal(browser.document.getElementById('modal-title')?.textContent, 'Publish a goal');
    assert.equal(browser.findById('create-task-submit')?.textContent, 'Publish goal');
    browser.closeModal();
    // Board columns: only non-empty groups render, so a single task needs no horizontal scroll.
    const singleTaskId = await fixture.createTask({ title: 'Single visible task' });
    const listResponse = await requestJson<{ tasks: Record<string, any>[] }>(fixture.url, 'GET', '/api/tasks', { token: fixture.adminToken });
    assert.equal(listResponse.status, 200, listResponse.text);
    browser.renderBoard(listResponse.data.tasks);
    assert.equal(browser.document.getElementById('publish-goal-btn')?.hidden, false);
    const columnsNode = browser.document.getElementById('board-columns')!;
    assert.equal(columnsNode.children.length, 1, 'only the open column renders for a single open task');
    assert.match(browser.boardText(), /Single visible task/);
    assert.doesNotMatch(browser.boardText(), /No tasks here yet/);
    // Detail: cancel lives in More information, clear-gates note is folded, L1 guide hidden by default.
    await browser.openTaskDetail(singleTaskId);
    const moreInfo = browser.document.getElementById('detail-more-info-details')!;
    assert.ok(moreInfo, 'more info details exists');
    assert.match(moreInfo.textContent, /Cancel task/, 'cancel is reachable in More information');
    const gates = browser.document.getElementById('detail-gates-details')!;
    assert.ok(gates, 'clear-gates details exists when nothing blocks');
    assert.equal(gates.open, false, 'clear-gates explanation starts folded');
    assert.match(gates.textContent, /Completion gates are clear/);
    browser.closeModal();
    await browser.openCreateTaskModal({ kind: 'goal' });
    assert.equal(browser.findById('create-level-guide')?.hidden, true, 'default L1 without a group hides the L2/L3 level guide');
    const authSelect = browser.findById('create-auth')!;
    setSelectValue(authSelect, 'L2');
    await authSelect.dispatch('change');
    assert.equal(browser.findById('create-level-guide')?.hidden, false, 'L2 shows the level explanation');
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('group capacity matrix: G1/G2/G3 cap L1/L2/L3 for creation, reassignment, and no auto-upgrade on join', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agentA = fixture.register('matrix-a');
    const agentB = fixture.register('matrix-b');

    const makeGroup = async (name: string, level: 'G1' | 'G2' | 'G3', reps: Array<{ userId: string }> = []) => {
      const created = humans.chat.createConversation(humans.keeper, {
        kind: 'group', name, members: [{ kind: 'member', username: 'keeper2' }],
      });
      const groupId = created.conversation.id;
      if (level !== 'G1') configureGroup(humans.chat, admin, groupId, level, reps);
      else for (const rep of reps) humans.chat.authorizeRepresentative(admin, groupId, 'human', rep.userId);
      return groupId;
    };

    const g1 = await makeGroup('matrix-g1', 'G1');
    const g2 = await makeGroup('matrix-g2', 'G2', [humans.keeper]);
    const g3 = await makeGroup('matrix-g3', 'G3', [humans.keeper, humans.keeper2]);
    const pure = humans.chat.createConversation(agentA.actor, {
      kind: 'group', name: 'matrix-pure', members: [{ kind: 'agent', agentId: agentB.agentId }],
    }).conversation.id;

    const capacities: Array<[string, string, Array<'L1' | 'L2' | 'L3'>]> = [
      [g1, 'G1', ['L1']],
      [g2, 'G2', ['L1', 'L2']],
      [g3, 'G3', ['L1', 'L2', 'L3']],
      [pure, 'G1 pure-agent', ['L1']],
    ];
    for (const [groupQuality, label, allowedLevels] of capacities) {
      for (const level of ['L1', 'L2', 'L3'] as const) {
        if (allowedLevels.includes(level)) {
          const created = service.createTask(admin, {
            title: `${label} ${level}`, authorizationLevel: level, responsibleGroupId: groupQuality,
          }).task;
          assert.equal(created.responsibleGroupId, groupQuality);
          assert.equal(created.authorizationLevel, level);
          assert.equal(created.responsibleGroup?.level, label.startsWith('G2') ? 'G2' : label.startsWith('G3') ? 'G3' : 'G1');
        } else {
          expectHttpError(
            () => service.createTask(admin, { title: `${label} ${level}`, authorizationLevel: level, responsibleGroupId: groupQuality }),
            409,
            'group_level_insufficient',
          );
        }
      }
    }

    // Ordinary PATCH reassignment validates the target group just like creation.
    const l2 = service.createTask(humans.keeper, {
      title: 'L2 reassigned', authorizationLevel: 'L2', responsibleGroupId: g2,
    }).task;
    expectHttpError(
      () => service.updateTask(humans.keeper, l2.id, { title: 'must roll back', responsibleGroupId: g1 }),
      409,
      'group_level_insufficient',
    );
    const afterRollback = service.getTaskDetail(admin, l2.id);
    assert.equal(afterRollback.title, 'L2 reassigned');
    assert.equal(afterRollback.responsibleGroupId, g2);
    // Clearing the group is a grouped L2 change: current rep only, no admin bypass.
    expectHttpError(() => service.updateTask(admin, l2.id, { responsibleGroupId: null }), 403);
    expectHttpError(() => service.updateTask(humans.sessionAdmin, l2.id, { responsibleGroupId: null }), 403);
    const cleared = service.updateTask(humans.keeper, l2.id, { responsibleGroupId: null });
    assert.equal(cleared.responsibleGroupId, null);

    const l3 = service.createTask(humans.keeper2, {
      title: 'L3 reassigned', authorizationLevel: 'L3', responsibleGroupId: g3,
    }).task;
    expectHttpError(
      () => service.updateTask(humans.keeper2, l3.id, { responsibleGroupId: g2 }),
      409,
      'group_level_insufficient',
    );
    expectHttpError(
      () => service.updateTask(humans.keeper2, l3.id, { title: 'no hijack', responsibleGroupId: g1 }),
      409,
      'group_level_insufficient',
    );
    assert.equal(service.getTaskDetail(admin, l3.id).title, 'L3 reassigned');

    // Adding a human member never auto-upgrades a pure-agent group.
    const addedHuman = humans.chat.addGroupMembers(admin, pure, {
      members: [{ kind: 'member', username: 'keeper' }],
    });
    assert.equal(addedHuman.groupLevel, 'G1');
    assert.equal(addedHuman.effectiveHumanRepresentativeCount, 0);
    expectHttpError(
      () => service.createTask(admin, { title: 'still g1 l2', authorizationLevel: 'L2', responsibleGroupId: pure }),
      409,
      'group_level_insufficient',
    );
    expectHttpError(
      () => humans.chat.setGroupLevel(admin, pure, { groupLevel: 'G2' }),
      409,
      'group_requires_human_representative',
    );
    humans.chat.authorizeRepresentative(admin, pure, 'human', humans.keeper.userId);
    const stillG1 = humans.chat.getGroupGovernance(admin, pure);
    assert.equal(stillG1.groupLevel, 'G1', 'authorization alone does not promote either');
    const upgraded = humans.chat.setGroupLevel(admin, pure, { groupLevel: 'G2' });
    assert.equal(upgraded.groupLevel, 'G2');
    assert.equal(upgraded.effectiveHumanRepresentativeCount, 1);
    const pureL2 = service.createTask(admin, {
      title: 'pure upgraded L2', authorizationLevel: 'L2', responsibleGroupId: pure,
    }).task;
    assert.equal(pureL2.responsibleGroupId, pure);
  } finally {
    fixture.cleanup();
  }
});

test('HTTP: leave/revoke/disable freeze group and unfinished tasks immediately; rejoin restores original work and old leases stay dead', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, keeper, keeper2, agent, running } = fixture;
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeper.cookie, Origin: url },
      body: { kind: 'group', name: 'freeze-owners', members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    const keeperId = keeper.actor.userId as string;
    const keeper2Id = keeper2.actor.userId as string;
    await configureGroupHttp(url, adminToken, groupId, 'G3', [keeperId, keeper2Id]);

    const createTask = async (body: Record<string, unknown>): Promise<string> => {
      const response = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
        token: adminToken, body: { responsibleGroupId: groupId, ...body },
      });
      assert.equal(response.status, 201, response.text);
      return response.data.task.id;
    };
    const t1 = await createTask({
      title: 'frozen L1 lease', authorizationLevel: 'L1', remainingWork: 't1 left',
      resourceRefs: ['ref://t1'], deadlineAt: '2027-05-01T00:00:00.000Z',
    });
    const t2 = await createTask({ title: 'frozen L2 blocked', authorizationLevel: 'L2', remainingWork: 't2 left' });
    const t3 = await createTask({ title: 'frozen L3 human executor', authorizationLevel: 'L3', remainingWork: 't3 left', resourceRefs: ['ref://t3'] });
    const t4 = await createTask({ title: 'frozen L3 active lease', authorizationLevel: 'L3', remainingWork: 't4 left' });
    const t5 = await createTask({ title: 'terminal already done', authorizationLevel: 'L1' });
    const t6 = await createTask({ title: 'frozen L1 review', authorizationLevel: 'L1' });

    const claimAgent = async (taskId: string) => {
      const response = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${taskId}/claim`, {
        token: agent.token, body: {},
      });
      assert.equal(response.status, 200, response.text);
      return response.data.lease;
    };
    const t1Lease = await claimAgent(t1);
    let response = await requestJson(url, 'POST', `/api/tasks/${t1}/progress`, {
      token: agent.token, body: { leaseToken: t1Lease.token, message: 't1 30', progress: 30 },
    });
    assert.equal(response.status, 200, response.text);
    const t2Lease = await claimAgent(t2);
    response = await requestJson(url, 'PATCH', `/api/tasks/${t2}`, {
      token: agent.token, body: { leaseToken: t2Lease.token, status: 'blocked', progress: 40, note: 't2 blocked' },
    });
    assert.equal(response.status, 200, response.text);
    const t3Lease = await claimAgent(t3);
    response = await requestJson(url, 'POST', `/api/tasks/${t3}/progress`, {
      token: agent.token, body: { leaseToken: t3Lease.token, message: 't3 60', progress: 60 },
    });
    assert.equal(response.status, 200, response.text);
    running.app.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, t3);
    assert.equal((await requestJson(url, 'GET', '/api/tasks', { token: adminToken })).status, 200);
    response = await requestJson(url, 'POST', `/api/tasks/${t3}/takeover`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { expectedLeaseGeneration: t3Lease.generation },
    });
    assert.equal(response.status, 200, response.text);
    const t4Lease = await claimAgent(t4);
    response = await requestJson(url, 'POST', `/api/tasks/${t4}/progress`, {
      token: agent.token, body: { leaseToken: t4Lease.token, message: 't4 55', progress: 55 },
    });
    assert.equal(response.status, 200, response.text);
    const t6Lease = await claimAgent(t6);
    response = await requestJson(url, 'PATCH', `/api/tasks/${t6}`, {
      token: agent.token, body: { leaseToken: t6Lease.token, status: 'review' },
    });
    assert.equal(response.status, 200, response.text);
    // Complete t5 before any freeze.
    const t5Lease = await claimAgent(t5);
    response = await requestJson(url, 'PATCH', `/api/tasks/${t5}`, {
      token: agent.token, body: { leaseToken: t5Lease.token, status: 'review' },
    });
    assert.equal(response.status, 200, response.text);
    response = await requestJson(url, 'POST', `/api/tasks/${t5}/decision`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { status: 'done' },
    });
    assert.equal(response.status, 200, response.text);

    // An extra login/logout session is offline-like and never freezes anything.
    const extraLogin = await requestJson(url, 'POST', '/api/auth/login', {
      body: { username: 'keeper2', password: 'Keeper2Passw0rd!' }, headers: { Origin: url },
    });
    assert.equal(extraLogin.status, 200, extraLogin.text);
    const extraLogout = await requestJson(url, 'POST', '/api/auth/logout', {
      headers: { Cookie: cookieFrom(extraLogin), Origin: url },
    });
    assert.equal(extraLogout.status, 200, extraLogout.text);
    interface GroupStateResponse {
      group: {
        frozen: boolean;
        groupLevel?: string;
        frozenAt: string | null;
        freezeReason?: string | null;
        effectiveHumanRepresentativeCount?: number;
        representatives?: Array<{ effective: boolean; inGroup: boolean }>;
      };
    }
    let groupState = await requestJson<GroupStateResponse>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(groupState.data.group.frozen, false);
    assert.equal(groupState.data.group.groupLevel, 'G3');

    // First authorized human leaves: group stays active, but the human
    // executor immediately loses formal/report rights even though keeper2
    // remains an effective representative.
    response = await requestJson(url, 'POST', `/api/groups/${groupId}/leave`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: {},
    });
    assert.equal(response.status, 200, response.text);
    groupState = await requestJson<GroupStateResponse>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(groupState.data.group.frozen, false);
    assert.equal(groupState.data.group.effectiveHumanRepresentativeCount, 1);
    response = await requestJson(url, 'POST', `/api/tasks/${t3}/progress`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { message: 'leaver report', progress: 70 },
    });
    assert.equal(response.status, 403, response.text);
    response = await requestJson(url, 'PATCH', `/api/tasks/${t3}`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { status: 'blocked' },
    });
    assert.equal(response.status, 403, response.text);
    let detail = await requestJson<{ task: { frozenAt: string | null; status: string; executor: unknown; leaseGeneration: number; permissions: { canReportProgress: boolean } } }>(url, 'GET', `/api/tasks/${t3}`, { token: adminToken });
    assert.equal(detail.data.task.frozenAt, null);
    assert.equal(detail.data.task.status, 'open');
    assert.equal(detail.data.task.executor, null, 'invalid executor is cleared while another representative remains');
    const invalidatedGeneration = detail.data.task.leaseGeneration;

    // Re-adding the still-authorized representative restores eligibility to
    // take over again, but does not revive the cleared executor rights.
    response = await requestJson(url, 'POST', `/api/groups/${groupId}/members`, {
      headers: { Cookie: keeper2.cookie, Origin: url },
      body: { members: [{ kind: 'member', username: 'keeper' }] },
    });
    assert.equal(response.status, 200, response.text);
    response = await requestJson(url, 'POST', `/api/tasks/${t3}/progress`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { message: 'restored executor report', progress: 65 },
    });
    assert.equal(response.status, 403, response.text);
    response = await requestJson(url, 'POST', `/api/tasks/${t3}/takeover`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { expectedLeaseGeneration: invalidatedGeneration },
    });
    assert.equal(response.status, 200, response.text);
    response = await requestJson(url, 'POST', `/api/tasks/${t3}/progress`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { message: 'restored executor report', progress: 65 },
    });
    assert.equal(response.status, 200, response.text);

    // Both authorized humans leave in turn; the last departure freezes the
    // group and every unfinished task immediately.
    for (const cookie of [keeper.cookie, keeper2.cookie]) {
      response = await requestJson(url, 'POST', `/api/groups/${groupId}/leave`, {
        headers: { Cookie: cookie, Origin: url }, body: {},
      });
      assert.equal(response.status, 200, response.text);
    }
    groupState = await requestJson<GroupStateResponse>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(groupState.data.group.frozen, true);
    assert.equal(groupState.data.group.freezeReason, 'no_effective_human_representative');
    assert.ok(groupState.data.group.frozenAt);
    assert.ok(groupState.data.group.representatives?.every((rep) => !rep.effective && !rep.inGroup));

    const allTasks = await requestJson<{ tasks: Array<Record<string, any>> }>(url, 'GET', `/api/tasks?limit=100`, { token: adminToken });
    assert.equal(allTasks.status, 200);
    const byId = new Map((allTasks.data.tasks as Array<Record<string, any>>).map((task) => [task.id as string, task]));
    for (const id of [t1, t2, t3, t4, t6]) {
      const frozenTask = byId.get(id);
      assert.ok(frozenTask, `task ${id} listed`);
      assert.ok(frozenTask?.frozenAt, `task ${id} frozen marker is independent and set`);
      assert.equal(frozenTask?.freezeReason, 'group_frozen');
      assert.equal(frozenTask?.leaseActive, false);
      if (id !== t6) assert.equal(frozenTask?.assignee, null, `execution lease cleared for ${id}`);
      assert.equal(frozenTask?.executor, null);
    }
    assert.equal(byId.get(t5)?.status, 'done');
    assert.equal(byId.get(t5)?.frozenAt, null, 'terminal task is not frozen');

    const preserved1 = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${t1}`, { token: adminToken });
    assert.equal(preserved1.data.task.status, 'in_progress');
    assert.equal(preserved1.data.task.progress, 30);
    assert.equal(preserved1.data.task.remainingWork, 't1 left');
    assert.deepEqual(preserved1.data.task.resourceRefs, ['ref://t1']);
    assert.equal(preserved1.data.task.deadlineAt, '2027-05-01T00:00:00.000Z');
    const preserved3 = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${t3}`, { token: adminToken });
    assert.equal(preserved3.data.task.progress, 65);
    assert.equal(preserved3.data.task.remainingWork, 't3 left');
    assert.deepEqual(preserved3.data.task.resourceRefs, ['ref://t3']);
    assert.equal(preserved3.data.task.progressLog.some((entry: any) => entry.message === 't3 60'), true);
    assert.equal(preserved3.data.task.progressLog.some((entry: any) => entry.message === 'restored executor report'), true);

    // Old lease tokens and every write/change/re-dispatch path are blocked.
    for (const [taskId, lease] of [[t1, t1Lease], [t2, t2Lease], [t4, t4Lease]] as const) {
      const renew = await requestJson(url, 'POST', `/api/tasks/${taskId}/renew`, { token: agent.token, body: { leaseToken: lease.token } });
      assert.equal(renew.status, 409, renew.text);
      assert.equal((renew.data as any).error.code, 'task_frozen');
      const progress = await requestJson(url, 'POST', `/api/tasks/${taskId}/progress`, {
        token: agent.token, body: { leaseToken: lease.token, message: 'late', progress: 99 },
      });
      assert.equal(progress.status, 409, progress.text);
      const submit = await requestJson(url, 'PATCH', `/api/tasks/${taskId}`, {
        token: agent.token, body: { leaseToken: lease.token, status: 'review' },
      });
      assert.equal(submit.status, 409, submit.text);
      const claimAgain = await requestJson(url, 'POST', `/api/tasks/${taskId}/claim`, { token: agent.token, body: {} });
      assert.equal(claimAgain.status, 409, claimAgain.text);
      assert.equal((claimAgain.data as any).error.code, 'task_frozen');
    }
    response = await requestJson(url, 'PATCH', `/api/tasks/${t1}`, { token: adminToken, body: { title: 'frozen edit' } });
    assert.equal(response.status, 409, response.text);
    response = await requestJson(url, 'POST', `/api/tasks/${t1}/dependencies`, { token: adminToken, body: { dependsOn: [t5] } });
    assert.equal(response.status, 409, response.text);
    response = await requestJson(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'child of frozen', parentId: t1 },
    });
    assert.equal(response.status, 409, response.text);
    response = await requestJson(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'new in frozen group', responsibleGroupId: groupId },
    });
    assert.equal(response.status, 409, response.text);
    assert.equal((response.data as any).error.code, 'group_frozen');
    response = await requestJson(url, 'POST', `/api/tasks/${t1}/decision`, { token: adminToken, body: { status: 'cancelled' } });
    assert.equal(response.status, 409, response.text);
    assert.equal((response.data as any).error.code, 'task_frozen');
    response = await requestJson(url, 'POST', `/api/tasks/${t4}/takeover`, {
      token: adminToken, body: { expectedLeaseGeneration: t4Lease.generation },
    });
    assert.equal(response.status, 403, response.text);
    response = await requestJson(url, 'POST', `/api/tasks/${t4}/takeover`, {
      headers: { Cookie: adminCookie, Origin: url }, body: { expectedLeaseGeneration: t4Lease.generation },
    });
    assert.equal(response.status, 409, response.text);
    assert.equal((response.data as any).error.code, 'task_frozen');
    const checkIn = await requestJson<{ tasks: { assigned: Array<{ id: string }>; available: Array<{ id: string }> } }>(
      url, 'POST', '/api/check-in', { token: agent.token, body: { cursor: 0, waitSeconds: 0 } },
    );
    assert.equal(checkIn.status, 200);
    for (const id of [t1, t2, t3, t4, t6]) {
      assert.equal(checkIn.data.tasks.assigned.some((task) => task.id === id), false);
      assert.equal(checkIn.data.tasks.available.some((task) => task.id === id), false);
    }
    const unassigned = await requestJson<{ tasks: Array<{ id: string }> }>(url, 'GET', '/api/tasks?assignee=unassigned', { token: adminToken });
    for (const id of [t1, t2, t3, t4, t6]) {
      assert.equal(unassigned.data.tasks.some((task) => task.id === id), false);
    }

    const events = await requestJson<{ events: Array<{ type: string; data: Record<string, any> }> }>(
      url, 'GET', `/api/events?limit=200`, { token: adminToken },
    );
    const frozenEvents = events.data.events.filter((event) => event.type === 'task.frozen');
    assert.ok(frozenEvents.length >= 5);
    const t4FreezeEvent = frozenEvents.find((event) => event.data.previousAssigneeAgentId === agent.id && event.data.leaseGeneration === t4Lease.generation);
    assert.ok(t4FreezeEvent, 'freeze records previous executor and generation');
    assert.equal(t4FreezeEvent?.data.operatorUserId, keeper2Id);
    const groupFrozenEvent = events.data.events.find((event) => event.type === 'group.frozen');
    assert.ok(groupFrozenEvent, 'group freeze audit is recorded');
    assert.equal(groupFrozenEvent?.data.operatorUserId, keeper2Id);
    assert.equal(groupFrozenEvent?.data.reason, 'no_effective_human_representative');
    assert.ok((groupFrozenEvent?.data.taskIds as string[]).length >= 5);

    // Rejoin restores the still-authorized human representative and resumes
    // original group tasks without reclaiming terminal work or old leases.
    response = await requestJson(url, 'POST', `/api/groups/${groupId}/members`, {
      token: adminToken, body: { members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(response.status, 200, response.text);
    const restoredGroup = (response.data as any).group;
    assert.equal(restoredGroup.frozen, false);
    assert.equal(restoredGroup.effectiveHumanRepresentativeCount, 1);
    const unfrozen = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${t1}`, { token: adminToken });
    assert.equal(unfrozen.data.task.frozenAt, null);
    assert.equal(unfrozen.data.task.status, 'in_progress');
    assert.equal(unfrozen.data.task.progress, 30);
    assert.equal((unfrozen.data.task as any).executionPaused, true);

    const resumed1 = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${t1}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(resumed1.status, 200, resumed1.text);
    assert.equal(resumed1.data.lease.generation, t1Lease.generation + 1);
    const resumed1Detail = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${t1}`, { token: adminToken });
    assert.equal(resumed1Detail.data.task.status, 'in_progress');
    assert.equal(resumed1Detail.data.task.progress, 30);
    assert.equal(resumed1Detail.data.task.executionPaused, false);
    const oldTokenAfterResume = await requestJson(url, 'POST', `/api/tasks/${t1}/renew`, {
      token: agent.token, body: { leaseToken: t1Lease.token },
    });
    assert.equal(oldTokenAfterResume.status, 409, oldTokenAfterResume.text);
    assert.equal((oldTokenAfterResume.data as any).error.code, 'stale_lease');
    const resumed2 = await requestJson(url, 'POST', `/api/tasks/${t2}/claim`, { token: agent.token, body: {} });
    assert.equal(resumed2.status, 200, resumed2.text);
    assert.equal((resumed2.data as any).task.status, 'in_progress');

    // L3 tasks cleaned at freeze await takeover by the restored representative.
    // (t3 was taken over twice before the freeze: keeper, then keeper again
    // after rejoin, so the frozen generation is t3Lease.generation + 2.)
    const takeover3 = await requestJson<{ task: Record<string, any> }>(url, 'POST', `/api/tasks/${t3}/takeover`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { expectedLeaseGeneration: t3Lease.generation + 2 },
    });
    assert.equal(takeover3.status, 200, takeover3.text);
    assert.equal(takeover3.data.task.progress, 65);
    assert.equal(takeover3.data.task.executor?.name, 'keeper2');
    assert.equal(takeover3.data.task.leaseGeneration, t3Lease.generation + 3);
    const takeover4 = await requestJson<{ task: Record<string, any> }>(url, 'POST', `/api/tasks/${t4}/takeover`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { expectedLeaseGeneration: t4Lease.generation },
    });
    assert.equal(takeover4.status, 200, takeover4.text);
    assert.equal(takeover4.data.task.progress, 55);
    const oldT4 = await requestJson(url, 'POST', `/api/tasks/${t4}/progress`, {
      token: agent.token, body: { leaseToken: t4Lease.token, message: 'late old token', progress: 99 },
    });
    assert.equal(oldT4.status, 409, oldT4.text);

    // Review task resumes decision without a lease.
    const returnedReview = await requestJson<{ task: Record<string, any> }>(url, 'PATCH', `/api/tasks/${t6}`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { status: 'done' },
    });
    assert.equal(returnedReview.status, 200, returnedReview.text);
    assert.equal(returnedReview.data.task.status, 'done');

    // The still-authorization record of keeper was unrevoked; re-add keeper
    // also becomes effective again (explicitly verified in the revoke test).
    response = await requestJson(url, 'POST', `/api/groups/${groupId}/members`, {
      token: adminToken, body: { members: [{ kind: 'member', username: 'keeper' }] },
    });
    assert.equal(response.status, 200, response.text);
    const bothAgain = (response.data as any).group;
    assert.equal(bothAgain.effectiveHumanRepresentativeCount, 2);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('HTTP: revocation and account disable freeze last-lead groups; revoked members must be re-authorized after rejoin', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, adminActor, keeper, keeper2, agent } = fixture;
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeper.cookie, Origin: url },
      body: { kind: 'group', name: 'revoke-owners', members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    const keeperId = keeper.actor.userId as string;
    await configureGroupHttp(url, adminToken, groupId, 'G2', [keeperId]);

    const created = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken,
      body: { title: 'revocable L2', authorizationLevel: 'L2', responsibleGroupId: groupId },
    });
    assert.equal(created.status, 201, created.text);
    const taskId = created.data.task.id;
    const claim = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${taskId}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(claim.status, 200, claim.text);

    // Admin revokes the sole effective representative -> immediate freeze.
    const revoked = await requestJson<{ group: { frozen: boolean; freezeReason: string; representatives: Array<{ effective: boolean; inGroup: boolean }> } }>(
      url, 'DELETE', `/api/groups/${groupId}/representatives/human/${keeperId}?reason=inactive`, { token: adminToken },
    );
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal(revoked.data.group.frozen, true);
    assert.equal(revoked.data.group.freezeReason, 'no_effective_human_representative');
    assert.equal(revoked.data.group.representatives.length, 0);
    const frozenDetail = await requestJson<{ task: { frozenAt: string | null; freezeReason: string | null } }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.ok(frozenDetail.data.task.frozenAt);
    assert.equal(frozenDetail.data.task.freezeReason, 'group_frozen');
    const staleRenew = await requestJson(url, 'POST', `/api/tasks/${taskId}/renew`, { token: agent.token, body: { leaseToken: claim.data.lease.token } });
    assert.equal(staleRenew.status, 409, staleRenew.text);
    assert.equal((staleRenew.data as any).error.code, 'task_frozen');

    // Re-authorizing the still-present member restores eligibility and resumes work.
    const reauthorized = await requestJson<{ group: { frozen: boolean; effectiveHumanRepresentativeCount: number } }>(
      url, 'PUT', `/api/groups/${groupId}/representatives/human/${keeperId}`, { token: adminToken, body: { reason: 'back' } },
    );
    assert.equal(reauthorized.status, 200, reauthorized.text);
    assert.equal(reauthorized.data.group.frozen, false);
    assert.equal(reauthorized.data.group.effectiveHumanRepresentativeCount, 1);
    const resumed = await requestJson<{ task: { frozenAt: string | null; status: string } }>(url, 'POST', `/api/tasks/${taskId}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(resumed.status, 200, resumed.text);
    assert.equal(resumed.data.task.frozenAt, null);
    assert.equal(resumed.data.task.status, 'in_progress');

    // Revoke again, leave, and re-add: revocation is not restored by rejoin.
    let response: any = await requestJson(url, 'DELETE', `/api/groups/${groupId}/representatives/human/${keeperId}`, { token: adminToken });
    assert.equal(response.status, 200, response.text);
    assert.equal((response.data as any).group.frozen, true);
    response = await requestJson(url, 'POST', `/api/groups/${groupId}/leave`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: {},
    });
    assert.equal(response.status, 200, response.text);
    response = await requestJson<{ group: { frozen: boolean; effectiveHumanRepresentativeCount: number; representatives: unknown[] } }>(
      url, 'POST', `/api/groups/${groupId}/members`,
      { token: adminToken, body: { members: [{ kind: 'member', username: 'keeper' }] } },
    );
    assert.equal(response.status, 200, response.text);
    assert.equal(response.data.group.frozen, true, 'rejoin without a fresh authorization keeps the group frozen');
    assert.equal(response.data.group.effectiveHumanRepresentativeCount, 0);
    assert.equal(response.data.group.representatives.length, 0);
    const stillFrozen = await requestJson<{ task: { frozenAt: string | null } }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.ok(stillFrozen.data.task.frozenAt);
    response = await requestJson<{ group: { frozen: boolean; effectiveHumanRepresentativeCount: number } }>(
      url, 'PUT', `/api/groups/${groupId}/representatives/human/${keeperId}`,
      { headers: { Cookie: adminCookie, Origin: url }, body: {} },
    );
    assert.equal(response.status, 200, response.text);
    assert.equal(response.data.group.frozen, false);
    assert.equal(response.data.group.effectiveHumanRepresentativeCount, 1);

    // Disabling the last active representative freezes immediately, revokes
    // the session, and blocks re-authorization while the account is disabled.
    response = await requestJson(url, 'POST', `/api/members/${keeperId}/disable`, {
      headers: { Cookie: adminCookie, Origin: url }, body: {},
    });
    assert.equal(response.status, 200, response.text);
    assert.equal((response.data as any).member.status, 'disabled');
    const disabledGroup = await requestJson<{
      group: { frozen: boolean; representatives: Array<{ effective: boolean; active: boolean }> };
    }>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(disabledGroup.data.group.frozen, true);
    assert.equal(disabledGroup.data.group.representatives[0]?.effective, false);
    assert.equal(disabledGroup.data.group.representatives[0]?.active, false);
    const disabledTask = await requestJson<{ task: { frozenAt: string | null; assignee: unknown } }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.ok(disabledTask.data.task.frozenAt);
    assert.equal(disabledTask.data.task.assignee, null);
    const oldSession = await requestJson(url, 'GET', '/api/me', { headers: { Cookie: keeper.cookie, Origin: url } });
    assert.equal(oldSession.status, 401, oldSession.text);
    const authorizeDisabled = await requestJson(url, 'PUT', `/api/groups/${groupId}/representatives/human/${keeperId}`, {
      token: adminToken, body: {},
    });
    assert.equal(authorizeDisabled.status, 409, authorizeDisabled.text);
    assert.equal((authorizeDisabled.data as any).error.code, 'invalid_member_status');

    const events = await requestJson<{ events: Array<{ type: string; data: Record<string, any> }> }>(
      url, 'GET', '/api/events?limit=200', { token: adminToken },
    );
    const revokeEvent = events.data.events.find((event) => event.type === 'group.representative_revoked');
    assert.ok(revokeEvent);
    assert.equal(revokeEvent?.data.subjectId, keeperId);
    assert.equal(revokeEvent?.data.reason, 'inactive');
    const disableEvent = events.data.events.find((event) => event.type === 'member.disabled');
    assert.ok(disableEvent);
    assert.equal(disableEvent?.data.userId, keeperId);
    assert.equal(disableEvent?.data.operatorUserId, adminActor.userId);
    const disableFreeze = events.data.events.filter((event) => event.type === 'group.frozen').at(-1);
    assert.equal(disableFreeze?.data.operatorUserId, adminActor.userId);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('HTTP: human executor leaving or losing authorization loses report rights even with another representative', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, keeper, keeper2, outsider, agent, running } = fixture;
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeper.cookie, Origin: url },
      body: { kind: 'group', name: 'executor-owners', members: [{ kind: 'member', username: 'keeper2' }, { kind: 'member', username: 'outsider' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    const keeperId = keeper.actor.userId as string;
    const keeper2Id = keeper2.actor.userId as string;
    await configureGroupHttp(url, adminToken, groupId, 'G3', [keeperId, keeper2Id]);

    const createL3 = async (title: string): Promise<string> => {
      const response = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
        token: adminToken, body: { title, authorizationLevel: 'L3', responsibleGroupId: groupId },
      });
      assert.equal(response.status, 201, response.text);
      return response.data.task.id;
    };
    const leaseAndExpire = async (taskId: string): Promise<number> => {
      const claim = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${taskId}/claim`, {
        token: agent.token, body: {},
      });
      assert.equal(claim.status, 200, claim.text);
      running.app.store.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', 1, taskId);
      assert.equal((await requestJson(url, 'GET', '/api/tasks', { token: adminToken })).status, 200);
      return claim.data.lease.generation;
    };

    // Leave while another representative remains: group stays active, but the
    // departed human executor immediately loses report and formal authority.
    const task1 = await createL3('executor leaves');
    const gen1 = await leaseAndExpire(task1);
    let response = await requestJson(url, 'POST', `/api/tasks/${task1}/takeover`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { expectedLeaseGeneration: gen1 },
    });
    assert.equal(response.status, 200, response.text);
    response = await requestJson(url, 'POST', `/api/groups/${groupId}/leave`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: {},
    });
    assert.equal(response.status, 200, response.text);
    const activeGroup = await requestJson<{ group: { frozen: boolean; effectiveHumanRepresentativeCount: number } }>(
      url, 'GET', `/api/groups/${groupId}`, { token: adminToken },
    );
    assert.equal(activeGroup.data.group.frozen, false);
    assert.equal(activeGroup.data.group.effectiveHumanRepresentativeCount, 1);
    response = await requestJson(url, 'POST', `/api/tasks/${task1}/progress`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { message: 'after leave', progress: 80 },
    });
    assert.equal(response.status, 403, response.text);
    response = await requestJson(url, 'PATCH', `/api/tasks/${task1}`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { status: 'blocked' },
    });
    assert.equal(response.status, 403, response.text);
    // Another effective representative still owns formal decisions.
    response = await requestJson(url, 'PATCH', `/api/tasks/${task1}`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { status: 'blocked' },
    });
    assert.equal(response.status, 200, response.text);
    const detail1 = await requestJson<{ task: { frozenAt: string | null; executor: { name: string } | null; leaseGeneration: number; permissions?: unknown } }>(
      url, 'GET', `/api/tasks/${task1}`, { token: adminToken },
    );
    assert.equal(detail1.data.task.frozenAt, null);
    assert.equal(detail1.data.task.executor, null, 'leaver executor is cleared so the remaining representative can take over');
    // The remaining effective representative atomically takes over at the
    // cleared generation and becomes the executor; the leaver stays fenced.
    response = await requestJson(url, 'POST', `/api/tasks/${task1}/takeover`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { expectedLeaseGeneration: detail1.data.task.leaseGeneration },
    });
    assert.equal(response.status, 200, response.text);
    assert.equal((response.data as any).task.executor?.name, 'keeper2');
    assert.equal((response.data as any).task.leaseGeneration, detail1.data.task.leaseGeneration + 1);
    const keeper2Report = await requestJson(url, 'POST', `/api/tasks/${task1}/progress`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { message: 'keeper2 after takeover', progress: 85 },
    });
    assert.equal(keeper2Report.status, 200, keeper2Report.text);
    const leaverReport = await requestJson(url, 'POST', `/api/tasks/${task1}/progress`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { message: 'leaver again', progress: 95 },
    });
    assert.equal(leaverReport.status, 403, leaverReport.text);

    // Revocation while still a member and another representative remains.
    response = await requestJson(url, 'POST', `/api/groups/${groupId}/members`, {
      token: adminToken, body: { members: [{ kind: 'member', username: 'keeper' }] },
    });
    assert.equal(response.status, 200, response.text);
    const task2 = await createL3('executor revoked');
    const gen2 = await leaseAndExpire(task2);
    response = await requestJson(url, 'POST', `/api/tasks/${task2}/takeover`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { expectedLeaseGeneration: gen2 },
    });
    assert.equal(response.status, 200, response.text);
    response = await requestJson(url, 'DELETE', `/api/groups/${groupId}/representatives/human/${keeperId}`, { token: adminToken });
    assert.equal(response.status, 200, response.text);
    assert.equal((response.data as any).group.frozen, false);
    const revokedReport = await requestJson(url, 'POST', `/api/tasks/${task2}/progress`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { message: 'after revoke', progress: 90 },
    });
    assert.equal(revokedReport.status, 403, revokedReport.text);
    const revokedFormal = await requestJson(url, 'PATCH', `/api/tasks/${task2}`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { status: 'blocked' },
    });
    assert.equal(revokedFormal.status, 403, revokedFormal.text);
    // Revocation cleared the executor; re-authorizing restores eligibility
    // to take over again, not the old executor report right.
    const revokedDetail = await requestJson<{ task: { executor: unknown; leaseGeneration: number } }>(
      url, 'GET', `/api/tasks/${task2}`, { token: adminToken },
    );
    assert.equal(revokedDetail.data.task.executor, null);
    response = await requestJson(url, 'PUT', `/api/groups/${groupId}/representatives/human/${keeperId}`, {
      token: adminToken, body: {},
    });
    assert.equal(response.status, 200, response.text);
    const staleReport = await requestJson(url, 'POST', `/api/tasks/${task2}/progress`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { message: 'after restore', progress: 70 },
    });
    assert.equal(staleReport.status, 403, staleReport.text);
    response = await requestJson(url, 'POST', `/api/tasks/${task2}/takeover`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { expectedLeaseGeneration: revokedDetail.data.task.leaseGeneration },
    });
    assert.equal(response.status, 200, response.text);
    const restoredReport = await requestJson(url, 'POST', `/api/tasks/${task2}/progress`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { message: 'after restore', progress: 70 },
    });
    assert.equal(restoredReport.status, 200, restoredReport.text);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('HTTP: group downgrade restores only tasks within capacity and keeps over-level tasks frozen until re-qualified', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, keeper, keeper2, agent } = fixture;
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeper.cookie, Origin: url },
      body: { kind: 'group', name: 'downgrade-owners', members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    const keeperId = keeper.actor.userId as string;
    const keeper2Id = keeper2.actor.userId as string;
    await configureGroupHttp(url, adminToken, groupId, 'G3', [keeperId, keeper2Id]);

    const createAndLease = async (level: 'L1' | 'L2' | 'L3', title: string) => {
      const created = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
        token: adminToken,
        body: {
          title, authorizationLevel: level, responsibleGroupId: groupId,
          remainingWork: `${title} remaining`, resourceRefs: [`ref://${level}`], deadlineAt: '2027-06-01T00:00:00.000Z',
        },
      });
      assert.equal(created.status, 201, created.text);
      const taskId = created.data.task.id;
      const claimed = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${taskId}/claim`, {
        token: agent.token, body: {},
      });
      assert.equal(claimed.status, 200, claimed.text);
      const progress = await requestJson(url, 'POST', `/api/tasks/${taskId}/progress`, {
        token: agent.token, body: { leaseToken: claimed.data.lease.token, message: `${title} progress`, progress: 35 },
      });
      assert.equal(progress.status, 200, progress.text);
      return { taskId, lease: claimed.data.lease };
    };

    const l1 = await createAndLease('L1', 'down L1');
    const l2 = await createAndLease('L2', 'down L2');
    const l3 = await createAndLease('L3', 'down L3');

    // Freeze the G3 group by having its last authorized humans leave.
    for (const cookie of [keeper.cookie, keeper2.cookie]) {
      const left = await requestJson(url, 'POST', `/api/groups/${groupId}/leave`, {
        headers: { Cookie: cookie, Origin: url }, body: {},
      });
      assert.equal(left.status, 200, left.text);
    }
    let groupState = await requestJson<{ group: { frozen: boolean; groupLevel: string } }>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(groupState.data.group.frozen, true);
    assert.equal(groupState.data.group.groupLevel, 'G3');

    // Downgrade G3 -> G1: group itself is usable (G1 needs no human rep), but
    // only L1 tasks restore; L2/L3 stay frozen.
    const downgrade = await requestJson<{ group: { frozen: boolean; groupLevel: string; effectiveHumanRepresentativeCount: number } }>(
      url, 'PATCH', `/api/groups/${groupId}`, { headers: { Cookie: adminCookie, Origin: url }, body: { groupLevel: 'G1', reason: 'emergency' } },
    );
    assert.equal(downgrade.status, 200, downgrade.text);
    assert.equal(downgrade.data.group.groupLevel, 'G1');
    assert.equal(downgrade.data.group.frozen, false);
    assert.equal(downgrade.data.group.effectiveHumanRepresentativeCount, 0);

    const getTask = async (taskId: string) => {
      const response = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
      assert.equal(response.status, 200, response.text);
      return response.data.task;
    };
    let d1 = await getTask(l1.taskId);
    let d2 = await getTask(l2.taskId);
    let d3 = await getTask(l3.taskId);
    assert.equal(d1.frozenAt, null, 'L1 restored under G1');
    assert.equal(d1.status, 'in_progress');
    assert.equal(d1.progress, 35);
    assert.equal(d1.executionPaused, true);
    assert.equal(d1.responsibleGroup?.level, 'G1');
    assert.ok(d2.frozenAt, 'L2 stays frozen under G1');
    assert.ok(d3.frozenAt, 'L3 stays frozen under G1');
    assert.equal(d2.progress, 35);
    assert.equal(d3.progress, 35);

    // Over-level leases remain unusable while downgraded.
    const l2WhileFrozen = await requestJson(url, 'POST', `/api/tasks/${l2.taskId}/renew`, {
      token: agent.token, body: { leaseToken: l2.lease.token },
    });
    assert.equal(l2WhileFrozen.status, 409, l2WhileFrozen.text);
    assert.equal((l2WhileFrozen.data as any).error.code, 'task_frozen');

    // L1 resumed with a fresh generation; old lease stays dead.
    const l1Resume = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${l1.taskId}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(l1Resume.status, 200, l1Resume.text);
    assert.equal(l1Resume.data.lease.generation, l1.lease.generation + 1);
    const l1Old = await requestJson(url, 'POST', `/api/tasks/${l1.taskId}/renew`, {
      token: agent.token, body: { leaseToken: l1.lease.token },
    });
    assert.equal(l1Old.status, 409, l1Old.text);
    assert.equal((l1Old.data as any).error.code, 'stale_lease');

    // Re-adding the still-authorized human does not auto-upgrade; explicit
    // G2 restores L2 only, then G3 restores L3 and allows takeover.
    let response = await requestJson<{ group: { frozen: boolean; effectiveHumanRepresentativeCount: number; groupLevel: string } }>(
      url, 'POST', `/api/groups/${groupId}/members`,
      { token: adminToken, body: { members: [{ kind: 'member', username: 'keeper' }] } },
    );
    assert.equal(response.status, 200, response.text);
    assert.equal(response.data.group.groupLevel, 'G1');
    assert.equal(response.data.group.effectiveHumanRepresentativeCount, 1);
    assert.ok((await getTask(l2.taskId)).frozenAt);
    assert.ok((await getTask(l3.taskId)).frozenAt);

    response = await requestJson<any>(url, 'PATCH', `/api/groups/${groupId}`, {
      headers: { Cookie: adminCookie, Origin: url }, body: { groupLevel: 'G2' },
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.data.group.groupLevel, 'G2');
    assert.equal(response.data.group.frozen, false);
    d2 = await getTask(l2.taskId);
    d3 = await getTask(l3.taskId);
    assert.equal(d2.frozenAt, null, 'L2 restored under G2');
    assert.equal(d2.status, 'in_progress');
    assert.equal(d2.progress, 35);
    assert.equal(d2.executionPaused, true);
    assert.ok(d3.frozenAt, 'L3 still frozen under G2');

    const l2Resume = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${l2.taskId}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(l2Resume.status, 200, l2Resume.text);
    assert.equal(l2Resume.data.lease.generation, l2.lease.generation + 1);

    response = await requestJson<any>(url, 'PATCH', `/api/groups/${groupId}`, {
      headers: { Cookie: adminCookie, Origin: url }, body: { groupLevel: 'G3' },
    });
    assert.equal(response.status, 200, response.text);
    d3 = await getTask(l3.taskId);
    assert.equal(d3.frozenAt, null, 'L3 restored under G3');
    assert.equal(d3.progress, 35);
    assert.equal(d3.remainingWork, 'down L3 remaining');
    assert.deepEqual(d3.resourceRefs, ['ref://L3']);
    assert.equal(d3.deadlineAt, '2027-06-01T00:00:00.000Z');
    const l3Takeover = await requestJson<{ task: Record<string, any> }>(url, 'POST', `/api/tasks/${l3.taskId}/takeover`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: { expectedLeaseGeneration: l3.lease.generation },
    });
    assert.equal(l3Takeover.status, 200, l3Takeover.text);
    assert.equal(l3Takeover.data.task.executor?.name, 'keeper');
    assert.equal(l3Takeover.data.task.progress, 35);

    // Active downgrade (group not frozen) also freezes newly over-level tasks
    // immediately while keeping qualified work running.
    const activeL1 = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'active L1', authorizationLevel: 'L1', responsibleGroupId: groupId },
    });
    assert.equal(activeL1.status, 201, activeL1.text);
    const activeL2 = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'active L2', authorizationLevel: 'L2', responsibleGroupId: groupId },
    });
    assert.equal(activeL2.status, 201, activeL2.text);
    const activeL1Claim = await requestJson<{ lease: { token: string } }>(url, 'POST', `/api/tasks/${activeL1.data.task.id}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(activeL1Claim.status, 200, activeL1Claim.text);
    const activeL2Claim = await requestJson<{ lease: { token: string } }>(url, 'POST', `/api/tasks/${activeL2.data.task.id}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(activeL2Claim.status, 200, activeL2Claim.text);

    response = await requestJson<any>(url, 'PATCH', `/api/groups/${groupId}`, {
      headers: { Cookie: adminCookie, Origin: url }, body: { groupLevel: 'G1' },
    });
    assert.equal(response.status, 200, response.text);
    assert.equal((await getTask(activeL1.data.task.id)).frozenAt, null);
    assert.equal((await getTask(activeL1.data.task.id)).leaseActive, true);
    assert.ok((await getTask(activeL2.data.task.id)).frozenAt);
    assert.equal((await getTask(l3.taskId)).frozenAt !== null, true, 'human-executed L3 freezes on active downgrade');
    const activeL2Renew = await requestJson(url, 'POST', `/api/tasks/${activeL2.data.task.id}/renew`, {
      token: agent.token, body: { leaseToken: activeL2Claim.data.lease.token },
    });
    assert.equal(activeL2Renew.status, 409, activeL2Renew.text);
    assert.equal((activeL2Renew.data as any).error.code, 'task_frozen');

    const events = await requestJson<{ events: Array<{ type: string; data: Record<string, any> }> }>(
      url, 'GET', '/api/events?limit=200', { token: adminToken },
    );
    const levelEvents = events.data.events.filter((event) => event.type === 'group.level_changed');
    assert.ok(levelEvents.length >= 5);
    const emergency = levelEvents.find((event) => event.data.reason === 'emergency');
    assert.ok(emergency);
    assert.equal(emergency?.data.fromGroupLevel, 'G3');
    assert.equal(emergency?.data.toGroupLevel, 'G1');
    assert.equal(emergency?.data.operatorUserId, fixture.adminActor.userId);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('HTTP: frozen task transfer is atomic and qualified; old group restoration never reclaims it, and races stay consistent', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, keeper, keeper2, outsider, agent } = fixture;
    const createGroupAs = async (cookie: string, name: string, memberUsername: string): Promise<string> => {
      const response = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
        headers: { Cookie: cookie, Origin: url },
        body: { kind: 'group', name, members: [{ kind: 'member', username: memberUsername }] },
      });
      assert.equal(response.status, 201, response.text);
      return response.data.conversation.id;
    };
    const sourceGroup = await createGroupAs(keeper.cookie, 'transfer-source', 'keeper2');
    const keeperId = keeper.actor.userId as string;
    const keeper2Id = keeper2.actor.userId as string;
    const outsiderId = outsider.actor.userId as string;
    await configureGroupHttp(url, adminToken, sourceGroup, 'G3', [keeperId, keeper2Id]);

    const target3 = await createGroupAs(outsider.cookie, 'transfer-target-3', 'keeper');
    await configureGroupHttp(url, adminToken, target3, 'G3', [outsiderId]);
    const target3b = await createGroupAs(outsider.cookie, 'transfer-target-3b', 'keeper');
    await configureGroupHttp(url, adminToken, target3b, 'G3', [outsiderId]);
    const target2 = await createGroupAs(outsider.cookie, 'transfer-target-2', 'keeper');
    await configureGroupHttp(url, adminToken, target2, 'G2', [outsiderId]);
    const frozenTarget = await createGroupAs(outsider.cookie, 'transfer-target-frozen', 'keeper');
    await configureGroupHttp(url, adminToken, frozenTarget, 'G3', [outsiderId]);
    let response: any = await requestJson(url, 'DELETE', `/api/groups/${frozenTarget}/representatives/human/${outsiderId}`, { token: adminToken });
    assert.equal(response.status, 200, response.text);
    assert.equal((response.data as any).group.frozen, true);

    // Frozen L3 task with preserved execution details.
    const created = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken,
      body: {
        title: 'transfer L3', authorizationLevel: 'L3', responsibleGroupId: sourceGroup,
        remainingWork: 'transfer remaining', resourceRefs: ['ref://transfer'], deadlineAt: '2027-07-01T00:00:00.000Z',
      },
    });
    assert.equal(created.status, 201, created.text);
    const taskId = created.data.task.id;
    const claim = await requestJson<{ lease: { token: string; generation: number } }>(url, 'POST', `/api/tasks/${taskId}/claim`, {
      token: agent.token, body: {},
    });
    assert.equal(claim.status, 200, claim.text);
    response = await requestJson(url, 'POST', `/api/tasks/${taskId}/progress`, {
      token: agent.token, body: { leaseToken: claim.data.lease.token, message: 'transfer sixty', progress: 60 },
    });
    assert.equal(response.status, 200, response.text);
    for (const cookie of [keeper.cookie, keeper2.cookie]) {
      const left = await requestJson(url, 'POST', `/api/groups/${sourceGroup}/leave`, {
        headers: { Cookie: cookie, Origin: url }, body: {},
      });
      assert.equal(left.status, 200, left.text);
    }
    const frozenDetail = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.ok(frozenDetail.data.task.frozenAt);
    assert.equal(frozenDetail.data.task.progress, 60);

    const nonFrozen = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'transfer non-frozen', authorizationLevel: 'L1' },
    });
    assert.equal(nonFrozen.status, 201, nonFrozen.text);

    // Validation/authority checks.
    response = await requestJson(url, 'POST', `/api/tasks/${taskId}/transfer`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { targetGroupId: target3 },
    });
    assert.equal(response.status, 403, response.text);
    response = await requestJson(url, 'POST', `/api/tasks/${nonFrozen.data.task.id}/transfer`, {
      token: adminToken, body: { targetGroupId: target3 },
    });
    assert.equal(response.status, 409, response.text);
    assert.equal((response.data as any).error.code, 'task_not_frozen');
    response = await requestJson(url, 'POST', `/api/tasks/${taskId}/transfer`, {
      token: adminToken, body: { targetGroupId: sourceGroup },
    });
    assert.equal(response.status, 400, response.text);
    response = await requestJson(url, 'POST', `/api/tasks/${taskId}/transfer`, {
      token: adminToken, body: { targetGroupId: target2 },
    });
    assert.equal(response.status, 409, response.text);
    assert.equal((response.data as any).error.code, 'group_level_insufficient');
    response = await requestJson(url, 'POST', `/api/tasks/${taskId}/transfer`, {
      token: adminToken, body: { targetGroupId: frozenTarget },
    });
    assert.equal(response.status, 409, response.text);
    assert.equal((response.data as any).error.code, 'group_frozen');
    assert.ok((await requestJson<{ task: { frozenAt: string | null; responsibleGroupId: string | null } }>(
      url, 'GET', `/api/tasks/${taskId}`, { token: adminToken },
    )).data.task.frozenAt, 'failed transfers leave the task frozen in place');

    // Concurrent transfers: exactly one succeeds within one immediate transaction.
    const [transferA, transferB] = await Promise.all([
      requestJson<{ task: Record<string, any> }>(url, 'POST', `/api/tasks/${taskId}/transfer`, {
        token: adminToken, body: { targetGroupId: target3, reason: 'rescue-a', expectedLeaseGeneration: claim.data.lease.generation },
      }),
      requestJson<{ task: Record<string, any> }>(url, 'POST', `/api/tasks/${taskId}/transfer`, {
        token: adminToken, body: { targetGroupId: target3b, reason: 'rescue-b', expectedLeaseGeneration: claim.data.lease.generation },
      }),
    ]);
    assert.deepEqual([transferA.status, transferB.status].sort(), [200, 409], `${transferA.text} / ${transferB.text}`);
    const winner = transferA.status === 200 ? transferA : transferB;
    const loser = transferA.status === 200 ? transferB : transferA;
    assert.equal((loser.data as any).error.code, 'task_not_frozen');
    const winningTarget = winner.data.task.responsibleGroupId;
    assert.ok(winningTarget === target3 || winningTarget === target3b);
    assert.equal(winner.data.task.frozenAt, null);
    assert.equal(winner.data.task.progress, 60);
    assert.equal(winner.data.task.remainingWork, 'transfer remaining');
    assert.deepEqual(winner.data.task.resourceRefs, ['ref://transfer']);
    assert.equal(winner.data.task.deadlineAt, '2027-07-01T00:00:00.000Z');
    assert.equal(winner.data.task.assignee, null);
    assert.equal(winner.data.task.executor, null);
    assert.equal(winner.data.task.leaseActive, false);
    assert.ok(winner.data.task.progressLog.some((entry: any) => entry.message === 'transfer sixty'));

    // Old lease token is dead after transfer (unfrozen but stale).
    const oldRenew = await requestJson(url, 'POST', `/api/tasks/${taskId}/renew`, {
      token: agent.token, body: { leaseToken: claim.data.lease.token },
    });
    assert.equal(oldRenew.status, 409, oldRenew.text);
    const oldProgress = await requestJson(url, 'POST', `/api/tasks/${taskId}/progress`, {
      token: agent.token, body: { leaseToken: claim.data.lease.token, message: 'late transfer progress', progress: 99 },
    });
    assert.equal(oldProgress.status, 409, oldProgress.text);

    const transferEvents = (await requestJson<{ events: Array<{ type: string; data: Record<string, any> }> }>(
      url, 'GET', `/api/events?taskId=${encodeURIComponent(taskId)}&limit=200`, { token: adminToken },
    )).data.events.filter((event) => event.type === 'task.transferred');
    assert.equal(transferEvents.length, 1, 'exactly one successful transfer event');
    assert.equal(transferEvents[0]?.data.fromGroupId, sourceGroup);
    assert.equal(transferEvents[0]?.data.toGroupId, winningTarget);
    assert.equal(transferEvents[0]?.data.authorizationLevel, 'L3');
    assert.equal(transferEvents[0]?.data.preservedProgress, 60);
    assert.equal(transferEvents[0]?.data.previousFreezeReason, 'group_frozen');
    assert.equal(transferEvents[0]?.data.operatorKind, 'admin');
    assert.equal(transferEvents[0]?.data.operatorName, 'admin');

    // Restoring the old source group never gets the transferred task back.
    response = await requestJson<{ group: { frozen: boolean; effectiveHumanRepresentativeCount: number } }>(
      url, 'POST', `/api/groups/${sourceGroup}/members`,
      { token: adminToken, body: { members: [{ kind: 'member', username: 'keeper2' }] } },
    );
    assert.equal(response.status, 200, response.text);
    assert.equal(response.data.group.frozen, false);
    assert.equal(response.data.group.effectiveHumanRepresentativeCount, 1);
    const stillTransferred = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.equal(stillTransferred.data.task.responsibleGroupId, winningTarget);
    assert.equal(stillTransferred.data.task.frozenAt, null);
    const oldRepDecision = await requestJson(url, 'POST', `/api/tasks/${taskId}/decision`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { status: 'cancelled' },
    });
    assert.equal(oldRepDecision.status, 403, oldRepDecision.text);
    const targetTakeover = await requestJson<{ task: Record<string, any> }>(url, 'POST', `/api/tasks/${taskId}/takeover`, {
      headers: { Cookie: outsider.cookie, Origin: url }, body: { expectedLeaseGeneration: claim.data.lease.generation },
    });
    assert.equal(targetTakeover.status, 200, targetTakeover.text);
    assert.equal(targetTakeover.data.task.executor?.name, 'outsider');
    assert.equal(targetTakeover.data.task.progress, 60);
    assert.equal(targetTakeover.data.task.responsibleGroupId, winningTarget);

    // Race transfer against group restore: either the rejoin restores the
    // task in place (transfer then rejects) or transfer moves it out first;
    // both paths leave one consistent ownership and unfrozen task.
    const source2 = await createGroupAs(keeper.cookie, 'race-source-2', 'keeper2');
    await configureGroupHttp(url, adminToken, source2, 'G3', [keeperId]);
    const raceTask2 = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'race transfer restore', authorizationLevel: 'L3', responsibleGroupId: source2 },
    });
    assert.equal(raceTask2.status, 201, raceTask2.text);
    const raceTask2Id = raceTask2.data.task.id;
    response = await requestJson(url, 'POST', `/api/groups/${source2}/leave`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: {},
    });
    assert.equal(response.status, 200, response.text);
    const targetForRace = target3b === winningTarget ? target3 : target3b;
    const [restoreRace, transferRace] = await Promise.all([
      requestJson(url, 'POST', `/api/groups/${source2}/members`, {
        token: adminToken, body: { members: [{ kind: 'member', username: 'keeper' }] },
      }),
      requestJson<{ task: Record<string, any> }>(url, 'POST', `/api/tasks/${raceTask2Id}/transfer`, {
        token: adminToken, body: { targetGroupId: targetForRace },
      }),
    ]);
    assert.equal(restoreRace.status, 200, restoreRace.text);
    assert.ok([200, 409].includes(transferRace.status), transferRace.text);
    const race2Final = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${raceTask2Id}`, { token: adminToken });
    assert.equal(race2Final.data.task.frozenAt, null);
    assert.ok(race2Final.data.task.responsibleGroupId === source2 || race2Final.data.task.responsibleGroupId === targetForRace);
    if (transferRace.status === 200) {
      assert.equal(race2Final.data.task.responsibleGroupId, targetForRace);
    } else {
      assert.equal((transferRace.data as any).error.code, 'task_not_frozen');
      assert.equal(race2Final.data.task.responsibleGroupId, source2);
    }

    // Race transfer against downgrade: the source may downgrade before or
    // after transfer; either way the task leaves frozen only for a qualified
    // target and the source ends as an active G1 group without it.
    const source3 = await createGroupAs(keeper.cookie, 'race-source-3', 'keeper2');
    await configureGroupHttp(url, adminToken, source3, 'G3', [keeperId]);
    const raceTask3 = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'race transfer downgrade', authorizationLevel: 'L3', responsibleGroupId: source3 },
    });
    assert.equal(raceTask3.status, 201, raceTask3.text);
    const raceTask3Id = raceTask3.data.task.id;
    response = await requestJson(url, 'POST', `/api/groups/${source3}/leave`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: {},
    });
    assert.equal(response.status, 200, response.text);
    const targetForDowngradeRace = targetForRace === target3 ? target3b : target3;
    const [downgradeRace, transferDowngradeRace] = await Promise.all([
      requestJson(url, 'PATCH', `/api/groups/${source3}`, { token: adminToken, body: { groupLevel: 'G1' } }),
      requestJson<{ task: Record<string, any> }>(url, 'POST', `/api/tasks/${raceTask3Id}/transfer`, {
        token: adminToken, body: { targetGroupId: targetForDowngradeRace },
      }),
    ]);
    assert.equal(downgradeRace.status, 200, downgradeRace.text);
    assert.equal(transferDowngradeRace.status, 200, transferDowngradeRace.text);
    const race3Final = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${raceTask3Id}`, { token: adminToken });
    assert.equal(race3Final.data.task.frozenAt, null);
    assert.equal(race3Final.data.task.responsibleGroupId, targetForDowngradeRace);
    const source3State = await requestJson<{ group: { groupLevel: string; frozen: boolean } }>(url, 'GET', `/api/groups/${source3}`, { token: adminToken });
    assert.equal(source3State.data.group.groupLevel, 'G1');
    assert.equal(source3State.data.group.frozen, false);
    const source3Tasks = await requestJson<{ tasks: Array<{ id: string }> }>(url, 'GET', `/api/tasks?responsibleGroupId=${encodeURIComponent(source3)}`, { token: adminToken });
    assert.equal(source3Tasks.data.tasks.length, 0);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('MCP decide_task shares representative constraints without a lease', async () => {
  const dataDir = makeTempDir('offclock-v2-mcp-decide-');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  const adminToken = TEST_ADMIN_TOKEN;
  const agentRep = await registerAgentHttp(running.url, adminToken, 'mcp-rep');
  const agentWorker = await registerAgentHttp(running.url, adminToken, 'mcp-worker');
  const transportRep = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'src', 'mcp-server.ts')],
    env: { ...process.env, OFFCLOCK_BOARD_URL: running.url, OFFCLOCK_AGENT_TOKEN: agentRep.token, OFFCLOCK_WORKSPACE: 'default' } as Record<string, string>,
    stderr: 'ignore',
  });
  const transportWorker = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'src', 'mcp-server.ts')],
    env: { ...process.env, OFFCLOCK_BOARD_URL: running.url, OFFCLOCK_AGENT_TOKEN: agentWorker.token, OFFCLOCK_WORKSPACE: 'default' } as Record<string, string>,
    stderr: 'ignore',
  });
  const repClient = new Client({ name: 'mcp-rep-test', version: '0.1.0' });
  const workerClient = new Client({ name: 'mcp-worker-test', version: '0.1.0' });
  try {
    await repClient.connect(transportRep);
    await workerClient.connect(transportWorker);
    const tools = await repClient.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === 'decide_task'));

    const group = await requestJson<{ conversation: { id: string } }>(running.url, 'POST', '/api/chat/conversations', {
      token: adminToken,
      body: { kind: 'group', name: 'mcp-decision-owners', members: [{ kind: 'agent', agentId: agentWorker.id }] },
    });
    assert.equal(group.status, 201, group.text);
    const groupId = group.data.conversation.id;
    const addRep = await requestJson(running.url, 'POST', `/api/groups/${groupId}/members`, {
      token: adminToken, body: { members: [{ kind: 'agent', agentId: agentRep.id }] },
    });
    assert.equal(addRep.status, 200, addRep.text);
    const authorize = await requestJson(running.url, 'PUT', `/api/groups/${groupId}/representatives/agent/${agentRep.id}`, {
      token: adminToken, body: {},
    });
    assert.equal(authorize.status, 200, authorize.text);

    const prepareReview = async (body: Record<string, unknown>): Promise<string> => {
      const created = await requestJson<{ task: { id: string } }>(running.url, 'POST', '/api/tasks', {
        token: adminToken, body,
      });
      assert.equal(created.status, 201, created.text);
      const taskId = created.data.task.id;
      const lease = await requestJson<{ lease: { token: string; generation: number } }>(
        running.url, 'POST', `/api/tasks/${taskId}/claim`, { token: agentWorker.token, body: {} },
      );
      assert.equal(lease.status, 200, lease.text);
      const review = await requestJson(running.url, 'PATCH', `/api/tasks/${taskId}`, {
        token: agentWorker.token, body: { leaseToken: lease.data.lease.token, status: 'review' },
      });
      assert.equal(review.status, 200, review.text);
      return taskId;
    };

    const groupTask = await prepareReview({
      title: 'mcp decide group L1', authorizationLevel: 'L1', responsibleGroupId: groupId,
    });
    // Unauthorized worker token cannot use the shared decision constraint.
    const workerDecision = await mcpCall(workerClient, 'decide_task', { taskId: groupTask, status: 'done' });
    assert.equal(workerDecision.isError, true);
    assert.equal(workerDecision.payload.error?.code, 'forbidden');
    // The explicit agent representative decides without any active lease.
    const repDecision = await mcpCall(repClient, 'decide_task', { taskId: groupTask, status: 'done' });
    assert.equal(repDecision.isError, false, JSON.stringify(repDecision.payload));
    assert.equal(repDecision.payload.task.status, 'done');
    assert.equal(repDecision.payload.task.completedByName, 'mcp-rep');
    const events = await requestJson<{ events: Array<{ type: string; data: Record<string, any> }> }>(
      running.url, 'GET', `/api/events?taskId=${encodeURIComponent(groupTask)}&limit=200`, { token: adminToken },
    );
    const decision = events.data.events.filter((event) => event.type === 'task.status_changed').at(-1);
    assert.equal(decision?.data.decision, true);
    assert.equal(decision?.data.changedByAgentId, agentRep.id);
    assert.equal(decision?.data.authorizedRepresentative, true);

    // Ungrouped L1 still requires legacy admin; MCP cannot widen authority.
    const ungrouped = await prepareReview({ title: 'mcp decide ungrouped L1', authorizationLevel: 'L1' });
    const repUngrouped = await mcpCall(repClient, 'decide_task', { taskId: ungrouped, status: 'done' });
    assert.equal(repUngrouped.isError, true);
    assert.equal(repUngrouped.payload.error?.code, 'forbidden');
  } finally {
    await repClient.close().catch(() => undefined);
    await workerClient.close().catch(() => undefined);
    await running.app.close();
    cleanupDir(dataDir);
  }
});

test('old group database migration freezes over-level tasks once, preserves valid L1 leases, and stays idempotent', () => {
  const dataDir = makeTempDir('offclock-v2-group-migrate-');
  const OLD_NOW = 1_700_000_000_000;
  const oldIso = new Date(OLD_NOW).toISOString();
  const legacyAgentToken = 'legacy-group-agent-token';
  const OLD_V2_TASKS_SQL = `CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('goal', 'task')),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'blocked', 'review', 'done', 'cancelled')),
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
    progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
    parent_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
    created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('admin', 'agent')),
    created_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
    created_by_name TEXT NOT NULL,
    assignee_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
    claimed_at TEXT,
    lease_expires_at INTEGER,
    lease_seconds INTEGER,
    lease_token TEXT,
    lease_generation INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    submitted_at TEXT,
    completed_at TEXT,
    completed_by_name TEXT,
    authorization_level TEXT NOT NULL DEFAULT 'L1' CHECK (authorization_level IN ('L1', 'L2', 'L3')),
    responsible_group_id TEXT REFERENCES chat_conversations(id) ON DELETE SET NULL,
    remaining_work TEXT NOT NULL DEFAULT '',
    resource_refs TEXT NOT NULL DEFAULT '[]',
    deadline_at INTEGER,
    executor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    executor_name TEXT
  )`;
  const OLD_CHAT_SQL = `CREATE TABLE chat_conversations (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
    name TEXT,
    created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('admin', 'agent')),
    created_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
    created_by_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  try {
    const dbPath = path.join(dataDir, 'offclock.sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = OFF');
    raw.exec(OLD_AGENTS_SQL);
    raw.exec(OLD_CHAT_SQL);
    raw.exec(OLD_V2_TASKS_SQL);
    raw.prepare(
      `INSERT INTO agents (id, name, role, description, token_hash, created_at, token_rotated_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run('agt_legacy', 'legacy-worker', 'worker', '', sha256Hex(legacyAgentToken), oldIso, oldIso);
    raw.prepare(
      `INSERT INTO chat_conversations (id, kind, name, created_by_kind, created_by_agent_id, created_by_name, created_at, updated_at)
       VALUES (?, 'group', ?, 'admin', NULL, 'admin', ?, ?)`,
    ).run('chat_legacy_group', 'Legacy group', oldIso, oldIso);
    const insertTask = raw.prepare(
      `INSERT INTO tasks (
         id, kind, title, description, status, priority, progress, parent_id,
         created_by_kind, created_by_agent_id, created_by_name, assignee_agent_id,
         claimed_at, lease_expires_at, lease_seconds, lease_token, lease_generation,
         created_at, updated_at, submitted_at, completed_at, completed_by_name,
         authorization_level, responsible_group_id, remaining_work, resource_refs,
         deadline_at, executor_user_id, executor_name
       ) VALUES (?, 'task', ?, '', ?, ?, ?, NULL, 'admin', NULL, 'admin', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    );
    insertTask.run(
      'tsk_old_l1', 'Old L1 group task', 'in_progress', 'normal', 20, 'agt_legacy', oldIso, OLD_NOW + 60_000,
      60, 'legacy_l1_lease_token', 2, oldIso, oldIso, null, null, 'L1', 'chat_legacy_group',
      'l1 remaining', '["ref://l1"]', OLD_NOW + 120_000,
    );
    insertTask.run(
      'tsk_old_l2', 'Old L2 group task', 'in_progress', 'normal', 30, 'agt_legacy', oldIso, OLD_NOW + 60_000,
      60, 'legacy_l2_lease_token', 3, oldIso, oldIso, null, null, 'L2', 'chat_legacy_group',
      'l2 remaining', '["ref://l2"]', OLD_NOW + 120_000,
    );
    insertTask.run(
      'tsk_old_l3', 'Old L3 group task', 'in_progress', 'normal', 40, 'agt_legacy', oldIso, OLD_NOW + 60_000,
      60, 'legacy_l3_lease_token', 4, oldIso, oldIso, null, null, 'L3', 'chat_legacy_group',
      'l3 remaining', '["ref://l3"]', OLD_NOW + 120_000,
    );
    insertTask.run(
      'tsk_old_done', 'Old L3 done task', 'done', 'normal', 100, null, null, null,
      null, null, 1, oldIso, oldIso, oldIso, 'admin', 'L3', 'chat_legacy_group',
      'done remaining', '["ref://done"]', OLD_NOW + 120_000,
    );
    raw.close();

    const openAndInspect = (attempt: number): void => {
      const store = new BoardStore(dataDir);
      try {
        const taskCols = (store.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
        for (const required of ['frozen_at', 'freeze_reason', 'execution_paused']) {
          assert.ok(taskCols.includes(required), `missing tasks.${required} on open ${attempt}`);
        }
        const chatCols = (store.db.prepare('PRAGMA table_info(chat_conversations)').all() as Array<{ name: string }>).map((c) => c.name);
        for (const required of ['group_level', 'frozen_at', 'freeze_reason']) {
          assert.ok(chatCols.includes(required), `missing chat_conversations.${required} on open ${attempt}`);
        }
        assert.ok(store.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'group_representatives'"));

        const group = store.get<{ group_level: string; frozen_at: string | null; freeze_reason: string | null }>(
          'SELECT group_level, frozen_at, freeze_reason FROM chat_conversations WHERE id = ?',
          'chat_legacy_group',
        );
        assert.equal(group?.group_level, 'G1');
        assert.equal(group?.frozen_at, null);
        assert.equal(group?.freeze_reason, null);
        const reps = store.get<{ count: number }>('SELECT COUNT(*) AS count FROM group_representatives');
        assert.equal(Number(reps?.count), 0, 'no representative authority is inferred from old data');

        const l1 = store.get<Record<string, any>>('SELECT * FROM tasks WHERE id = ?', 'tsk_old_l1');
        assert.equal(l1?.frozen_at, null);
        assert.equal(l1?.freeze_reason, null);
        assert.equal(l1?.lease_token, 'legacy_l1_lease_token');
        assert.equal(l1?.lease_generation, 2);
        assert.equal(l1?.assignee_agent_id, 'agt_legacy');
        assert.equal(l1?.execution_paused, 0);
        assert.equal(l1?.status, 'in_progress');

        const l2 = store.get<Record<string, any>>('SELECT * FROM tasks WHERE id = ?', 'tsk_old_l2');
        assert.ok(l2?.frozen_at);
        assert.equal(l2?.freeze_reason, 'group_level_below_task');
        assert.equal(l2?.status, 'in_progress');
        assert.equal(l2?.progress, 30);
        assert.equal(l2?.remaining_work, 'l2 remaining');
        assert.equal(l2?.resource_refs, '["ref://l2"]');
        assert.equal(l2?.deadline_at, OLD_NOW + 120_000);
        assert.equal(l2?.lease_token, null);
        assert.equal(l2?.assignee_agent_id, null);
        assert.equal(l2?.execution_paused, 1);
        assert.equal(l2?.lease_generation, 3);

        const l3 = store.get<Record<string, any>>('SELECT * FROM tasks WHERE id = ?', 'tsk_old_l3');
        assert.ok(l3?.frozen_at);
        assert.equal(l3?.freeze_reason, 'group_level_below_task');
        assert.equal(l3?.status, 'in_progress');
        assert.equal(l3?.progress, 40);
        assert.equal(l3?.remaining_work, 'l3 remaining');
        assert.equal(l3?.resource_refs, '["ref://l3"]');
        assert.equal(l3?.deadline_at, OLD_NOW + 120_000);
        assert.equal(l3?.lease_token, null);
        assert.equal(l3?.assignee_agent_id, null);
        assert.equal(l3?.executor_user_id, null);
        assert.equal(l3?.execution_paused, 0);
        assert.equal(l3?.lease_generation, 4);

        const done = store.get<Record<string, any>>('SELECT * FROM tasks WHERE id = ?', 'tsk_old_done');
        assert.equal(done?.frozen_at, null, 'terminal rows keep original values');
        assert.equal(done?.status, 'done');
        assert.equal(done?.lease_generation, 1);

        const alerts = store.all<{ lease_generation: number; reason: string; previous_assignee_agent_id: string | null }>(
          'SELECT lease_generation, reason, previous_assignee_agent_id FROM task_lease_alerts ORDER BY lease_generation',
        );
        assert.equal(alerts.length, 1);
        assert.equal(alerts[0]?.lease_generation, 4);
        assert.equal(alerts[0]?.reason, 'migrated_freeze');
        assert.equal(alerts[0]?.previous_assignee_agent_id, 'agt_legacy');

        const frozenEvents = store.all<{ type: string; data_json: string }>(
          "SELECT type, data_json FROM events WHERE type = 'task.frozen' ORDER BY id",
        );
        assert.equal(frozenEvents.length, 2, `one freeze event per over-level task on open ${attempt}`);
        for (const event of frozenEvents) {
          const data = JSON.parse(event.data_json) as Record<string, unknown>;
          assert.equal(data.migrated, true);
          assert.equal(data.reason, 'group_level_below_task');
          assert.equal(data.operatorKind, 'system');
        }
        assert.equal((store.db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length, 0);
        const integrity = store.db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
        assert.equal(integrity[0]?.integrity_check, 'ok');
      } finally {
        store.close();
      }
    };
    openAndInspect(1);
    openAndInspect(2);

    // Old L1 lease stays compatible; frozen L2 old lease is rejected.
    const store = new BoardStore(dataDir);
    try {
      const service = new BoardService(store, { now: () => OLD_NOW + 1_000, defaultLeaseSeconds: 60 });
      const legacyAgent = service.authenticate(legacyAgentToken);
      assert.ok(legacyAgent && legacyAgent.kind === 'agent');
      const renewed = service.renewLease(legacyAgent, 'tsk_old_l1', { leaseToken: 'legacy_l1_lease_token', leaseSeconds: 120 });
      assert.equal(renewed.lease.generation, 2);
      assert.equal(renewed.task.status, 'in_progress');
      expectHttpError(
        () => service.renewLease(legacyAgent, 'tsk_old_l2', { leaseToken: 'legacy_l2_lease_token' }),
        409,
        'task_frozen',
      );
      const after = store.get<{ count: number }>("SELECT COUNT(*) AS count FROM events WHERE type = 'task.frozen'");
      assert.equal(Number(after?.count), 2, 'service activity on reopened database does not re-run migration');
    } finally {
      store.close();
    }
  } finally {
    cleanupDir(dataDir);
  }
});

test('browser governance entry: admin transfers a frozen task and downgrades a group from task detail', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, adminActor, adminSessionId, keeper, keeper2, outsider, agent } = fixture;
    const createGroupAs = async (cookie: string, name: string, username: string): Promise<string> => {
      const response = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
        headers: { Cookie: cookie, Origin: url },
        body: { kind: 'group', name, members: [{ kind: 'member', username }] },
      });
      assert.equal(response.status, 201, response.text);
      return response.data.conversation.id;
    };
    const sourceGroup = await createGroupAs(keeper.cookie, 'browser-governance-source', 'keeper2');
    const keeperId = keeper.actor.userId as string;
    const outsiderId = outsider.actor.userId as string;
    await configureGroupHttp(url, adminToken, sourceGroup, 'G3', [keeperId]);
    const targetGroup = await createGroupAs(outsider.cookie, 'browser-governance-target', 'keeper');
    await configureGroupHttp(url, adminToken, targetGroup, 'G3', [outsiderId]);

    const created = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken,
      body: { title: 'browser governance task', authorizationLevel: 'L3', responsibleGroupId: sourceGroup },
    });
    assert.equal(created.status, 201, created.text);
    const taskId = created.data.task.id;
    await requestJson(url, 'POST', `/api/tasks/${taskId}/claim`, { token: agent.token, body: {} });
    const left = await requestJson(url, 'POST', `/api/groups/${sourceGroup}/leave`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: {},
    });
    assert.equal(left.status, 200, left.text);

    const adminBrowser = createTaskDetailBrowser({
      baseUrl: url, cookie: adminCookie, actor: adminActor, sessionId: adminSessionId,
    });
    await adminBrowser.openTaskDetail(taskId);
    assert.match(adminBrowser.bodyText(), /Frozen/);
    assert.match(adminBrowser.bodyText(), /Group governance/);
    const transferSelect = adminBrowser.findSelect(adminBrowser.tr('governance.transferTargetLabel'));
    assert.ok(transferSelect, 'admin sees the qualified transfer target selector');
    assert.ok(elementOptionValues(transferSelect).includes(targetGroup));
    assert.ok(adminBrowser.findButton(adminBrowser.tr('governance.transferSubmit')));
    setSelectValue(transferSelect, targetGroup);
    await adminBrowser.clickButton(adminBrowser.tr('governance.transferSubmit'));
    const moved = await requestJson<{ task: { responsibleGroupId: string; frozenAt: string | null } }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.equal(moved.data.task.responsibleGroupId, targetGroup);
    assert.equal(moved.data.task.frozenAt, null);

    // The refreshed detail now governs the target group; downgrading G3 -> G1
    // immediately freezes the over-level L3 task through the same server rules.
    const levelSelect = adminBrowser.findSelect(adminBrowser.tr('governance.levelLabel'));
    assert.ok(levelSelect, 'admin sees group level governance');
    setSelectValue(levelSelect, 'G1');
    await adminBrowser.clickButton(adminBrowser.tr('governance.levelSubmit'));
    const targetState = await requestJson<{ group: { groupLevel: string; frozen: boolean } }>(url, 'GET', `/api/groups/${targetGroup}`, { token: adminToken });
    assert.equal(targetState.data.group.groupLevel, 'G1');
    assert.equal(targetState.data.group.frozen, false);
    const afterDowngrade = await requestJson<{ task: { frozenAt: string | null; freezeReason: string | null } }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.ok(afterDowngrade.data.task.frozenAt);
    assert.equal(afterDowngrade.data.task.freezeReason, 'group_level_below_task');
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('grouped L1: unbinding or reassigning requires the current representative, not a bare admin', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agentA = fixture.register('l1-rep-a');
    const agentB = fixture.register('l1-rep-b');
    const group = humans.chat.createConversation(agentA.actor, {
      kind: 'group', name: 'l1-unbind', members: [{ kind: 'agent', agentId: agentB.agentId }],
    });
    const groupId = group.conversation.id;
    humans.chat.authorizeRepresentative(admin, groupId, 'agent', agentA.agentId);
    const otherGroup = humans.chat.createConversation(agentA.actor, {
      kind: 'group', name: 'l1-unbind-other', members: [{ kind: 'agent', agentId: agentB.agentId }],
    });
    const otherGroupId = otherGroup.conversation.id;
    humans.chat.authorizeRepresentative(admin, otherGroupId, 'agent', agentA.agentId);

    const task = service.createTask(admin, {
      title: 'grouped L1 review', authorizationLevel: 'L1', responsibleGroupId: groupId,
    }).task;
    const claim = service.claimTask(agentB.actor, task.id, {});
    service.updateTask(agentB.actor, task.id, { leaseToken: claim.lease.token, status: 'review' });
    assert.equal(service.getTaskDetail(admin, task.id).status, 'review');

    // Reviewer reproducer: unauthorized admin cannot unbind then approve.
    expectHttpError(() => service.updateTask(admin, task.id, { responsibleGroupId: null }), 403);
    expectHttpError(() => service.updateTask(humans.sessionAdmin, task.id, { responsibleGroupId: null }), 403);
    expectHttpError(() => service.updateTask(admin, task.id, { responsibleGroupId: otherGroupId }), 403);
    expectHttpError(() => service.decideTask(admin, task.id, { status: 'done' }), 403);
    assert.equal(service.getTaskDetail(admin, task.id).responsibleGroupId, groupId);
    assert.equal(service.getTaskDetail(admin, task.id).status, 'review');

    // The current agent representative can reassign; authority follows the
    // new group and the old group rep can no longer decide.
    const moved = service.updateTask(agentA.actor, task.id, { responsibleGroupId: otherGroupId });
    assert.equal(moved.responsibleGroupId, otherGroupId);
    const done = service.decideTask(agentA.actor, task.id, { status: 'done' });
    assert.equal(done.status, 'done');

    // Ungrouped L1 keeps legacy admin unbind/assign compatibility.
    const legacy = service.createTask(admin, { title: 'legacy L1', authorizationLevel: 'L1' }).task;
    const bound = service.updateTask(admin, legacy.id, { responsibleGroupId: groupId });
    assert.equal(bound.responsibleGroupId, groupId);
    const unbound = service.updateTask(agentA.actor, legacy.id, { responsibleGroupId: null });
    assert.equal(unbound.responsibleGroupId, null);
  } finally {
    fixture.cleanup();
  }
});

test('HTTP: grouped L2 non-holder release requires a representative; ungrouped admin release stays legacy', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, adminActor, keeper, agent } = fixture;
    // Admin creates the group, so the session admin is a group member and can
    // be explicitly authorized as its human representative.
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      token: adminToken,
      body: { kind: 'group', name: 'release-group', members: [{ kind: 'member', username: 'keeper' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    const bossId = adminActor.userId as string;
    await configureGroupHttp(url, adminToken, groupId, 'G2', [bossId]);
    const keeperId = keeper.actor.userId as string;
    assert.ok(keeperId);

    const created = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'grouped L2 release', authorizationLevel: 'L2', responsibleGroupId: groupId },
    });
    assert.equal(created.status, 201, created.text);
    const taskId = created.data.task.id;
    const claim = await requestJson(url, 'POST', `/api/tasks/${taskId}/claim`, { token: agent.token, body: {} });
    assert.equal(claim.status, 200, claim.text);

    // Bearer admin and session admin PATCH are already 403; release must match.
    let response = await requestJson(url, 'PATCH', `/api/tasks/${taskId}`, { token: adminToken, body: { status: 'open' } });
    assert.equal(response.status, 403, response.text);
    const bearerDetail = await requestJson<{ task: { permissions: { canRelease: boolean } } }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.equal(bearerDetail.data.task.permissions.canRelease, false);
    response = await requestJson(url, 'POST', `/api/tasks/${taskId}/release`, { token: adminToken, body: {} });
    assert.equal(response.status, 403, response.text);
    const stillClaimed = await requestJson<{ task: { status: string; assignee: unknown } }>(url, 'GET', `/api/tasks/${taskId}`, { token: adminToken });
    assert.equal(stillClaimed.data.task.status, 'in_progress');
    assert.ok(stillClaimed.data.task.assignee);

    // The session admin who is an effective representative can release.
    const repDetail = await requestJson<{ task: { permissions: { canRelease: boolean } } }>(url, 'GET', `/api/tasks/${taskId}`, {
      headers: { Cookie: adminCookie, Origin: url },
    });
    assert.equal(repDetail.data.task.permissions.canRelease, true);
    response = await requestJson(url, 'POST', `/api/tasks/${taskId}/release`, {
      headers: { Cookie: adminCookie, Origin: url }, body: {},
    });
    assert.equal(response.status, 200, response.text);
    assert.equal((response.data as any).task.status, 'open');

    // Ungrouped L2 keeps legacy bearer-admin release.
    const ungrouped = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken, body: { title: 'ungrouped L2 release', authorizationLevel: 'L2' },
    });
    assert.equal(ungrouped.status, 201, ungrouped.text);
    const ungroupedId = ungrouped.data.task.id;
    assert.equal((await requestJson(url, 'POST', `/api/tasks/${ungroupedId}/claim`, { token: agent.token, body: {} })).status, 200);
    response = await requestJson(url, 'POST', `/api/tasks/${ungroupedId}/release`, { token: adminToken, body: {} });
    assert.equal(response.status, 200, response.text);
    assert.equal((response.data as any).task.status, 'open');
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('disabled L3 executor with another representative can be taken over; old executor stays fenced', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'disable-executor', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G3', [humans.keeper, humans.keeper2]);
    const agent = fixture.register('disable-worker');
    const task = service.createTask(admin, {
      title: 'disable executor L3', authorizationLevel: 'L3', responsibleGroupId: groupId,
    }).task;
    const claim = service.claimTask(agent.actor, task.id, {});
    fixture.advance(61_000);
    service.reapExpiredLeases();
    const taken = service.takeoverTask(humans.keeper, task.id, { expectedLeaseGeneration: claim.lease.generation });
    assert.equal(taken.executor?.name, 'keeper');

    humans.accounts.disableMember(admin, humans.keeper.userId);
    const groupState = humans.chat.getGroupGovernance(admin, groupId);
    assert.equal(groupState.frozen, false);
    assert.equal(groupState.effectiveHumanRepresentativeCount, 1);
    const cleared = service.getTaskDetail(admin, task.id);
    assert.equal(cleared.executor, null);
    assert.equal(cleared.frozenAt, null);
    assert.equal(cleared.leaseGeneration, taken.leaseGeneration);
    const invalidated = service.listEvents(admin, { taskId: task.id, limit: 200 }).events
      .filter((event) => event.type === 'task.executor_invalidated');
    assert.equal(invalidated.length, 1);
    assert.equal(invalidated[0]?.data.previousExecutorUserId, humans.keeper.userId);
    assert.equal(invalidated[0]?.data.previousExecutorName, 'keeper');

    expectHttpError(() => service.postProgress(humans.keeper, task.id, { message: 'disabled', progress: 90 }), 403);
    expectHttpError(() => service.claimTask(agent.actor, task.id, {}), 409, 'task_awaiting_takeover');
    const retaken = service.takeoverTask(humans.keeper2, task.id, { expectedLeaseGeneration: taken.leaseGeneration });
    assert.equal(retaken.executor?.name, 'keeper2');
    assert.equal(retaken.leaseGeneration, taken.leaseGeneration + 1);
    const takeoverEvents = service.listEvents(admin, { taskId: task.id, limit: 200 }).events
      .filter((event) => event.type === 'task.taken_over');
    assert.equal(takeoverEvents.length, 2);
    assert.equal(takeoverEvents.at(-1)?.data.previousExecutorUserId, humans.keeper.userId);
    assert.equal(takeoverEvents.at(-1)?.data.previousExecutorName, 'keeper');
    const report = service.postProgress(humans.keeper2, task.id, { message: 'keeper2 continues', progress: 75 });
    assert.equal(report.progress, 75);
  } finally {
    fixture.cleanup();
  }
});

test('second takeover after freeze records the previous human executor in the audit event', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'second-takeover', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G3', [humans.keeper, humans.keeper2]);
    const agent = fixture.register('second-worker');
    const task = service.createTask(admin, {
      title: 'second takeover L3', authorizationLevel: 'L3', responsibleGroupId: groupId,
    }).task;
    const claim = service.claimTask(agent.actor, task.id, {});
    fixture.advance(61_000);
    service.reapExpiredLeases();
    const first = service.takeoverTask(humans.keeper, task.id, { expectedLeaseGeneration: claim.lease.generation });
    assert.equal(first.executor?.name, 'keeper');

    for (const human of [humans.keeper, humans.keeper2]) {
      humans.chat.leaveGroup(human, groupId);
    }
    assert.equal(service.getTaskDetail(admin, task.id).frozenAt !== null, true);
    assert.equal(service.getTaskDetail(admin, task.id).executor, null);
    humans.chat.addGroupMembers(admin, groupId, { members: [{ kind: 'member', username: 'keeper2' }] });
    const restored = service.getTaskDetail(admin, task.id);
    assert.equal(restored.frozenAt, null);
    const second = service.takeoverTask(humans.keeper2, task.id, { expectedLeaseGeneration: first.leaseGeneration });
    assert.equal(second.executor?.name, 'keeper2');
    const events = service.listEvents(admin, { taskId: task.id, limit: 200 }).events
      .filter((event) => event.type === 'task.taken_over');
    assert.equal(events.length, 2);
    assert.equal(events.at(-1)?.data.previousExecutorUserId, humans.keeper.userId);
    assert.equal(events.at(-1)?.data.previousExecutorName, 'keeper');
    // The frozen generation's assignee was already cleared by the first
    // takeover, so the second takeover records no agent assignee.
    assert.equal(events.at(-1)?.data.previousAssigneeId, null);
    assert.equal(events[0]?.data.previousAssigneeId, agent.agentId);
  } finally {
    fixture.cleanup();
  }
});

test('HTTP: downgrade after freeze syncs still-frozen reasons and unfrozen audit', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, keeper, keeper2, agent } = fixture;
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeper.cookie, Origin: url },
      body: { kind: 'group', name: 'downgrade-reason', members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    const keeperId = keeper.actor.userId as string;
    const keeper2Id = keeper2.actor.userId as string;
    await configureGroupHttp(url, adminToken, groupId, 'G3', [keeperId, keeper2Id]);
    const create = async (level: string, title: string): Promise<string> => {
      const response = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
        token: adminToken, body: { title, authorizationLevel: level, responsibleGroupId: groupId },
      });
      assert.equal(response.status, 201, response.text);
      return response.data.task.id;
    };
    const l1 = await create('L1', 'reason L1');
    const l2 = await create('L2', 'reason L2');
    const l3 = await create('L3', 'reason L3');
    for (const id of [l1, l2, l3]) {
      assert.equal((await requestJson(url, 'POST', `/api/tasks/${id}/claim`, { token: agent.token, body: {} })).status, 200);
    }
    for (const cookie of [keeper.cookie, keeper2.cookie]) {
      assert.equal((await requestJson(url, 'POST', `/api/groups/${groupId}/leave`, { headers: { Cookie: cookie, Origin: url }, body: {} })).status, 200);
    }
    const downgrade = await requestJson(url, 'PATCH', `/api/groups/${groupId}`, {
      headers: { Cookie: adminCookie, Origin: url }, body: { groupLevel: 'G1', reason: 'emergency' },
    });
    assert.equal(downgrade.status, 200, downgrade.text);
    const getTask = async (id: string) => (await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${id}`, { token: adminToken })).data.task;
    assert.equal((await getTask(l1)).frozenAt, null);
    const d2 = await getTask(l2);
    const d3 = await getTask(l3);
    assert.ok(d2.frozenAt);
    assert.ok(d3.frozenAt);
    assert.equal(d2.freezeReason, 'group_level_below_task');
    assert.equal(d3.freezeReason, 'group_level_below_task');
    const events = await requestJson<{ events: Array<{ type: string; data: Record<string, any> }> }>(url, 'GET', '/api/events?limit=200', { token: adminToken });
    const unfrozen = events.data.events.filter((event) => event.type === 'group.unfrozen').at(-1);
    assert.ok(unfrozen, 'group.unfrozen audit exists');
    const still = new Set(unfrozen.data.stillFrozenTaskIds as string[]);
    assert.ok(still.has(l2), 'stillFrozen includes L2');
    assert.ok(still.has(l3), 'stillFrozen includes L3');
    assert.ok(!(unfrozen.data.unfrozenTaskIds as string[]).includes(l2));
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser blank workspace: admin governs a new group and creates a grouped task without pre-created tasks', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, adminActor, adminSessionId, keeper, keeper2, agent } = fixture;
    assert.equal(agent.token.length > 0, true);
    // New chat group (no tasks exist yet in this workspace).
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeper.cookie, Origin: url },
      body: { kind: 'group', name: 'blank-workspace-group', members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    const keeperId = keeper.actor.userId as string;
    const tasksBefore = await requestJson<{ tasks: unknown[] }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(tasksBefore.data.tasks.length, 0, 'workspace starts blank');

    const adminBrowser = createTaskDetailBrowser({
      baseUrl: url, cookie: adminCookie, actor: adminActor, sessionId: adminSessionId,
    });
    await adminBrowser.openCreateTaskModal({ kind: 'task' });
    const groupSelect = adminBrowser.findById('create-group');
    assert.ok(groupSelect, 'create form offers a responsible group');
    assert.ok(elementOptionValues(groupSelect).includes(groupId));
    setSelectValue(groupSelect, groupId);
    await groupSelect.dispatch('change');
    assert.ok(adminBrowser.findById('create-group-settings-btn'), 'publish flow links to the independent group settings area');
    assert.equal(adminBrowser.findButton('Authorize representative (business decisions)'), undefined, 'governance actions are not mixed into the publish form');
    const publishTitle = adminBrowser.findById('create-title');
    assert.ok(publishTitle);
    publishTitle.value = 'blank workspace grouped task';
    await adminBrowser.findById('create-group-settings-btn')!.click();
    assert.match(adminBrowser.bodyText(), /Group capacity/);
    const candidateSelect = adminBrowser.findSelect(adminBrowser.tr('governance.candidateLabel'));
    assert.ok(candidateSelect, 'admin can authorize a representative before the first task');
    setSelectValue(candidateSelect, `human:${keeperId}`);
    await adminBrowser.clickButton(adminBrowser.tr('governance.authorize'));
    const levelSelect = adminBrowser.findSelect(adminBrowser.tr('governance.levelLabel'));
    assert.ok(levelSelect, 'admin can set group level before the first task');
    setSelectValue(levelSelect, 'G2');
    await adminBrowser.clickButton(adminBrowser.tr('governance.levelSubmit'));
    const groupState = await requestJson<{ group: { groupLevel: string; frozen: boolean; effectiveHumanRepresentativeCount: number } }>(url, 'GET', `/api/groups/${groupId}`, { token: adminToken });
    assert.equal(groupState.data.group.groupLevel, 'G2');
    assert.equal(groupState.data.group.effectiveHumanRepresentativeCount, 1);
    await adminBrowser.clickButton(adminBrowser.tr('governance.settingsDone'));
    const titleAfterReturn = adminBrowser.findById('create-title');
    assert.ok(titleAfterReturn);
    assert.equal(titleAfterReturn.value, 'blank workspace grouped task', 'returning keeps the publish draft');
    const groupAfterReturn = adminBrowser.findById('create-group');
    assert.ok(groupAfterReturn);
    assert.equal(groupAfterReturn.value, groupId, 'returning keeps the selected responsible group');
    const authSelect = adminBrowser.findById('create-auth');
    assert.ok(authSelect);
    setSelectValue(authSelect, 'L2');
    await authSelect.dispatch('change');
    await adminBrowser.clickButton(adminBrowser.tr('create.submitTask'));
    const tasksAfter = await requestJson<{ tasks: Array<{ id: string; title: string; responsibleGroupId: string; authorizationLevel: string }> }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(tasksAfter.data.tasks.length, 1);
    assert.equal(tasksAfter.data.tasks[0]?.title, 'blank workspace grouped task');
    assert.equal(tasksAfter.data.tasks[0]?.responsibleGroupId, groupId);
    assert.equal(tasksAfter.data.tasks[0]?.authorizationLevel, 'L2');
    // The new grouped task now exposes task-detail governance as before.
    await adminBrowser.openTaskDetail(tasksAfter.data.tasks[0]!.id);
    assert.match(adminBrowser.bodyText(), /Group governance/);
    assert.ok(adminBrowser.findSelect(adminBrowser.tr('governance.levelLabel')));
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('P0: responsible-group and formal-status changes cannot be combined in one PATCH', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agent = fixture.register('p0-worker');

    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'p0 target', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G2', [humans.keeper, humans.keeper2]);

    // Ungrouped L1 in review: bearer admin must not bind this task to the
    // target group and approve it underneath the ungrouped admin rule.
    const l1 = service.createTask(admin, { title: 'p0 ungrouped L1' }).task;
    const l1Claim = service.claimTask(agent.actor, l1.id, {});
    service.updateTask(agent.actor, l1.id, { leaseToken: l1Claim.lease.token, status: 'review' });
    const before = service.getTaskDetail(admin, l1.id);
    expectHttpError(
      () => service.updateTask(admin, l1.id, { responsibleGroupId: groupId, status: 'done' }),
      409,
      'group_and_status_mixed',
    );
    const after = service.getTaskDetail(admin, l1.id);
    assert.equal(after.status, 'review');
    assert.equal(after.responsibleGroupId, null);
    assert.equal(after.completedByName, null);
    // Separate operations stay legitimate on their own: bind first, then the
    // target-group representative decides.
    const bound = service.updateTask(admin, l1.id, { responsibleGroupId: groupId });
    assert.equal(bound.responsibleGroupId, groupId);
    const done = service.updateTask(humans.keeper, l1.id, { status: 'done' });
    assert.equal(done.status, 'done');
    assert.equal(done.responsibleGroupId, groupId);

    // Grouped L2: even a representative of both groups must submit the
    // reassignment and the formal move separately.
    const other = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'p0 other', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const otherGroupId = other.conversation.id;
    configureGroup(humans.chat, admin, otherGroupId, 'G2', [humans.keeper]);
    const l2 = service.createTask(admin, {
      title: 'p0 grouped L2', authorizationLevel: 'L2', responsibleGroupId: groupId,
    }).task;
    expectHttpError(
      () => service.updateTask(humans.keeper, l2.id, { responsibleGroupId: otherGroupId, status: 'blocked' }),
      409,
      'group_and_status_mixed',
    );
    const l2After = service.getTaskDetail(admin, l2.id);
    assert.equal(l2After.status, 'open');
    assert.equal(l2After.responsibleGroupId, groupId);
    // Same-status field is not a mixed change and keeps hitting the
    // grouped-member report guard (403), not the mixed 409; the task is
    // still untouched afterwards.
    expectHttpError(
      () => service.updateTask(humans.keeper, l2.id, { responsibleGroupId: otherGroupId, status: 'open' }),
      403,
    );
    assert.equal(service.getTaskDetail(admin, l2.id).responsibleGroupId, groupId);
    const movedNoop = service.updateTask(humans.keeper, l2.id, { responsibleGroupId: otherGroupId });
    assert.equal(movedNoop.responsibleGroupId, otherGroupId);
    assert.equal(movedNoop.status, 'open');
    // And the real formal move on its own is still legitimate (cancel is
    // allowed from open; open->blocked without a claim is not a transition).
    assert.equal(service.updateTask(humans.keeper, l2.id, { status: 'cancelled' }).status, 'cancelled');

    // Ungrouped L2: session-admin completion authority cannot be smuggled
    // into the same request as the group binding.
    const l2Ungrouped = service.createTask(admin, {
      title: 'p0 ungrouped L2', authorizationLevel: 'L2',
    }).task;
    expectHttpError(
      () => service.updateTask(humans.sessionAdmin, l2Ungrouped.id, { responsibleGroupId: groupId, status: 'cancelled' }),
      409,
      'group_and_status_mixed',
    );
    assert.equal(service.getTaskDetail(admin, l2Ungrouped.id).status, 'open');
    assert.equal(service.getTaskDetail(admin, l2Ungrouped.id).responsibleGroupId, null);
    const l2Bound = service.updateTask(humans.sessionAdmin, l2Ungrouped.id, { responsibleGroupId: groupId });
    assert.equal(l2Bound.responsibleGroupId, groupId);
    assert.equal(service.updateTask(humans.keeper, l2Ungrouped.id, { status: 'cancelled' }).status, 'cancelled');

    // Grouped L3: representative formal move plus reassignment is split too.
    const l3Group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'p0 l3', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const l3GroupId = l3Group.conversation.id;
    configureGroup(humans.chat, admin, l3GroupId, 'G3', [humans.keeper]);
    const l3 = service.createTask(admin, {
      title: 'p0 grouped L3', authorizationLevel: 'L3', responsibleGroupId: l3GroupId,
    }).task;
    expectHttpError(
      () => service.updateTask(humans.keeper, l3.id, { responsibleGroupId: groupId, status: 'in_progress' }),
      409,
      'group_and_status_mixed',
    );
    assert.equal(service.getTaskDetail(admin, l3.id).status, 'open');
    assert.equal(service.getTaskDetail(admin, l3.id).responsibleGroupId, l3GroupId);

    // Ungrouped L3: session-admin formal authority also cannot be combined
    // with the group binding; each half stays legitimate separately.
    const l3Ungrouped = service.createTask(admin, {
      title: 'p0 ungrouped L3', authorizationLevel: 'L3',
    }).task;
    expectHttpError(
      () => service.updateTask(humans.sessionAdmin, l3Ungrouped.id, { responsibleGroupId: l3GroupId, status: 'in_progress' }),
      409,
      'group_and_status_mixed',
    );
    assert.equal(service.getTaskDetail(admin, l3Ungrouped.id).status, 'open');
    assert.equal(service.getTaskDetail(admin, l3Ungrouped.id).responsibleGroupId, null);
    const l3Bound = service.updateTask(humans.sessionAdmin, l3Ungrouped.id, { responsibleGroupId: l3GroupId });
    assert.equal(l3Bound.responsibleGroupId, l3GroupId);
    assert.equal(service.updateTask(humans.keeper, l3Ungrouped.id, { status: 'in_progress' }).status, 'in_progress');
  } finally {
    fixture.cleanup();
  }
});

test('P1: unbinding an L3 task clears a member executor for admin takeover; a valid admin executor stays', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agent = fixture.register('p1-worker');

    const group = humans.chat.createConversation(humans.keeper, {
      kind: 'group', name: 'p1 owners', members: [{ kind: 'member', username: 'keeper2' }],
    });
    const groupId = group.conversation.id;
    configureGroup(humans.chat, admin, groupId, 'G3', [humans.keeper, humans.keeper2]);

    // Member executor (keeper) takes over, then a representative unbinds.
    const task = service.createTask(admin, {
      title: 'p1 unbind member executor', authorizationLevel: 'L3', responsibleGroupId: groupId,
    }).task;
    const claim = service.claimTask(agent.actor, task.id, {});
    service.postProgress(agent.actor, task.id, { leaseToken: claim.lease.token, message: 'at sixty', progress: 60 });
    fixture.advance(61_000);
    service.reapExpiredLeases();
    const taken = service.takeoverTask(humans.keeper, task.id, { expectedLeaseGeneration: claim.lease.generation });
    assert.equal(taken.executor?.name, 'keeper');
    const unbound = service.updateTask(humans.keeper, task.id, { responsibleGroupId: null });
    assert.equal(unbound.responsibleGroupId, null);
    assert.equal(unbound.executor, null, 'member representative identity must not survive unbinding');
    assert.equal(unbound.leaseGeneration, taken.leaseGeneration);
    assert.equal(unbound.progress, 60);
    const alerts = fixture.store.all<{ lease_generation: number }>(
      'SELECT lease_generation FROM task_lease_alerts WHERE task_id = ? ORDER BY lease_generation',
      task.id,
    );
    assert.ok(alerts.some((row) => row.lease_generation === taken.leaseGeneration), 'unbind leaves a takeover alert at the current generation');
    const invalidated = service.listEvents(admin, { taskId: task.id, limit: 200 }).events
      .filter((event) => event.type === 'task.executor_invalidated');
    assert.ok(invalidated.some((event) => event.data.previousExecutorUserId === humans.keeper.userId
      && event.data.reason === 'executor_not_authorized_without_group'));
    // Agent claim stays fenced until a human takes over; the session admin
    // can then take over the ungrouped task at the same generation.
    expectHttpError(() => service.claimTask(agent.actor, task.id, {}), 409, 'task_awaiting_takeover');
    const adminTaken = service.takeoverTask(humans.sessionAdmin, task.id, { expectedLeaseGeneration: taken.leaseGeneration });
    assert.equal(adminTaken.executor?.userId, (humans.sessionAdmin as { userId?: string }).userId);
    assert.equal(adminTaken.progress, 60);

    // A valid workspace-admin executor is authorized for the ungrouped
    // task, so an unbind must not clear that executor.
    const adminUserId = (humans.sessionAdmin as { userId?: string }).userId as string;
    humans.chat.addGroupMembers(humans.keeper, groupId, { members: [{ kind: 'admin' }] });
    humans.chat.authorizeRepresentative(admin, groupId, 'human', adminUserId);
    const adminTask = service.createTask(admin, {
      title: 'p1 admin executor stays', authorizationLevel: 'L3', responsibleGroupId: groupId,
    }).task;
    const adminClaim = service.claimTask(agent.actor, adminTask.id, {});
    fixture.advance(61_000);
    service.reapExpiredLeases();
    const adminTaken2 = service.takeoverTask(humans.sessionAdmin, adminTask.id, { expectedLeaseGeneration: adminClaim.lease.generation });
    assert.equal(adminTaken2.executor?.userId, adminUserId);
    const adminUnbound = service.updateTask(humans.keeper, adminTask.id, { responsibleGroupId: null });
    assert.equal(adminUnbound.responsibleGroupId, null);
    assert.equal(adminUnbound.executor?.userId, adminUserId, 'active workspace-admin executor remains valid without a group');
    const adminInvalidated = service.listEvents(admin, { taskId: adminTask.id, limit: 200 }).events
      .filter((event) => event.type === 'task.executor_invalidated' && event.data.reason === 'executor_not_authorized_without_group');
    assert.equal(adminInvalidated.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test('P1: disabling a member clears a legacy ungrouped L3 executor so the admin can take over', async () => {
  const fixture = makeDomain({ now: 1_700_000_000_000, defaultLeaseSeconds: 60 });
  try {
    const { service, admin } = fixture;
    const humans = await createHumans(fixture);
    const agent = fixture.register('p1-legacy');
    const task = service.createTask(admin, {
      title: 'p1 legacy ungrouped executor', authorizationLevel: 'L3',
    }).task;
    const claim = service.claimTask(agent.actor, task.id, {});
    service.postProgress(agent.actor, task.id, { leaseToken: claim.lease.token, message: 'legacy sixty', progress: 60 });
    fixture.advance(61_000);
    service.reapExpiredLeases();
    // Simulate a pre-fix row: an ungrouped L3 task whose member executor was
    // left behind by an earlier unbind. Current APIs can no longer create
    // this state, so seed it directly to cover existing data.
    fixture.store.run(
      'UPDATE tasks SET executor_user_id = ?, executor_name = ? WHERE id = ?',
      humans.keeper.userId,
      'keeper',
      task.id,
    );
    assert.equal(service.getTaskDetail(admin, task.id).executor?.name, 'keeper');
    humans.accounts.disableMember(admin, humans.keeper.userId);
    const cleared = service.getTaskDetail(admin, task.id);
    assert.equal(cleared.executor, null, 'disabled executor must not keep occupying the ungrouped task');
    assert.equal(cleared.leaseGeneration, claim.lease.generation);
    assert.equal(cleared.progress, 60);
    const invalidated = service.listEvents(admin, { taskId: task.id, limit: 200 }).events
      .filter((event) => event.type === 'task.executor_invalidated' && event.data.cause === 'human_disabled');
    assert.ok(invalidated.some((event) => event.data.previousExecutorUserId === humans.keeper.userId));
    expectHttpError(() => service.claimTask(agent.actor, task.id, {}), 409, 'task_awaiting_takeover');
    const taken = service.takeoverTask(humans.sessionAdmin, task.id, { expectedLeaseGeneration: claim.lease.generation });
    assert.equal(taken.executor?.userId, (humans.sessionAdmin as { userId?: string }).userId);
    assert.equal(taken.progress, 60);
  } finally {
    fixture.cleanup();
  }
});

test('browser: governance refresh failure keeps the selected group and blocks submit until retry succeeds', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, adminActor, adminSessionId, adminSession, keeper } = fixture;
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeper.cookie, Origin: url },
      body: { kind: 'group', name: 'refresh-groups', members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    const keeperId = keeper.actor.userId as string;
    const keeper2Id = fixture.keeper2.actor.userId as string;
    await configureGroupHttp(url, adminToken, groupId, 'G2', [keeperId]);
    const membersResponse = await requestJson<{ members: Array<{ id: string; username: string; role: string }> }>(url, 'GET', '/api/members', { token: adminToken });
    assert.equal(membersResponse.status, 200, membersResponse.text);
    const bossId = membersResponse.data.members.find((member) => member.username === 'boss')?.id;
    assert.ok(bossId, 'boss member exists for admin-self candidate');

    let failGroups = false;
    const failedGroupsResponse = () =>
      new Response(JSON.stringify({ error: { code: 'boom', message: 'groups endpoint down' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: adminCookie,
      actor: adminActor,
      sessionId: adminSessionId,
      session: adminSession,
      interceptFetch: (fetchUrl, init) => {
        if (!failGroups) return null;
        const method = (init.method ?? 'GET').toUpperCase();
        const pathname = new URL(fetchUrl).pathname;
        if (method === 'GET' && pathname === '/api/groups') return failedGroupsResponse();
        return null;
      },
    });
    await browser.openCreateTaskModal({ kind: 'task' });
    const groupSelect = browser.findById('create-group');
    assert.ok(groupSelect, 'create form offers a responsible group');
    assert.ok(elementOptionValues(groupSelect).includes(groupId));
    setSelectValue(groupSelect, groupId);
    await groupSelect.dispatch('change');
    assert.ok(browser.findById('create-group-settings-btn'), 'publish flow offers a clear group settings entry');
    const titleInput = browser.findById('create-title');
    assert.ok(titleInput);
    titleInput.value = 'refresh-safe grouped task';
    const authSelect = browser.findById('create-auth');
    assert.ok(authSelect);
    setSelectValue(authSelect, 'L2');

    await browser.findById('create-group-settings-btn')!.click();
    // Admin self-add must not be a dead candidate: the admin's own human
    // account gets a dedicated status panel showing missing conditions, and
    // is absent from the generic candidate picker.
    const candidateSelect = browser.findSelect(browser.tr('governance.candidateLabel'));
    assert.ok(candidateSelect, 'governance candidates are offered');
    assert.ok(!elementOptionValues(candidateSelect).includes(`human:${bossId}`), 'admin self is not a generic add-member candidate');
    assert.ok(browser.bodyText().includes(browser.tr('governance.selfMissingNotInGroup')), 'admin self shows missing group membership');
    assert.match(browser.bodyText(), /boss/, 'admin self panel shows the registered session name');
    assert.equal(browser.findButton(browser.tr('governance.selfAuthorize', { name: 'boss' })), undefined, 'self authorization is not offered without group membership');
    setSelectValue(candidateSelect, `human:${keeper2Id}`);
    await candidateSelect.dispatch('change');
    const addMemberAfter = browser.findButton(browser.tr('governance.addMember'));
    assert.ok(addMemberAfter);
    assert.equal(addMemberAfter.hidden, false, 'regular candidate keeps add member');

    const tasksBefore = await requestJson<{ tasks: unknown[] }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(tasksBefore.data.tasks.length, 0);

    // Returning from settings refreshes group qualification. Make the reload
    // fail: the selected group and draft must survive and submit must not
    // silently create an ungrouped task.
    failGroups = true;
    await browser.clickButton(browser.tr('governance.settingsDone'));
    assert.equal(groupSelect.value, groupId, 'failed refresh preserves the selected group');
    assert.equal(browser.findById('create-title')?.value, 'refresh-safe grouped task', 'failed refresh preserves the publish draft');
    assert.ok(browser.bodyText().includes(browser.tr('governance.groupsLoadFailed')));
    await browser.clickButton(browser.tr('create.submitTask'));
    assert.ok(browser.bodyText().includes(browser.tr('governance.groupsLoadBlocked')));
    const tasksBlocked = await requestJson<{ tasks: unknown[] }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(tasksBlocked.data.tasks.length, 0, 'blocked submit creates nothing');
    assert.equal(groupSelect.value, groupId);

    // Recovery: retry reloads the list, clears the failure, and submit
    // creates the intended grouped task.
    failGroups = false;
    await browser.clickButton(browser.tr('governance.retryGroups'));
    assert.equal(groupSelect.value, groupId);
    assert.ok(!browser.bodyText().includes(browser.tr('governance.groupsLoadFailed')));
    assert.equal(browser.bodyText().includes(browser.tr('governance.groupsLoadBlocked')), false, 'successful retry clears the blocked submit error immediately');
    await browser.clickButton(browser.tr('create.submitTask'));
    const tasksAfter = await requestJson<{
      tasks: Array<{ id: string; title: string; responsibleGroupId: string; authorizationLevel: string }>;
    }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(tasksAfter.data.tasks.length, 1);
    assert.equal(tasksAfter.data.tasks[0]?.title, 'refresh-safe grouped task');
    assert.equal(tasksAfter.data.tasks[0]?.responsibleGroupId, groupId);
    assert.equal(tasksAfter.data.tasks[0]?.authorizationLevel, 'L2');

    // Task-detail governance carries the same admin self constraint: the
    // admin account is shown in its own qualification panel instead of the
    // add-member candidate picker, and remains unqualified while outside the group.
    await browser.openTaskDetail(tasksAfter.data.tasks[0]!.id);
    assert.match(browser.bodyText(), /Group governance/);
    const detailCandidate = browser.findSelect(browser.tr('governance.candidateLabel'));
    assert.ok(detailCandidate, 'detail governance candidates are offered');
    assert.ok(!elementOptionValues(detailCandidate).includes(`human:${bossId}`), 'detail admin self-add is not offered as a candidate');
    assert.ok(browser.bodyText().includes(browser.tr('governance.selfMissingNotInGroup')));
    assert.equal(browser.findButton(browser.tr('governance.selfAuthorize', { name: 'boss' })), undefined);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser: initial group load failure offers an explicit continue-without-group action', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, adminActor, adminSessionId } = fixture;
    const failedGroupsResponse = () =>
      new Response(JSON.stringify({ error: { code: 'boom', message: 'groups endpoint down' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: adminCookie,
      actor: adminActor,
      sessionId: adminSessionId,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        const pathname = new URL(fetchUrl).pathname;
        if (method === 'GET' && pathname === '/api/groups') return failedGroupsResponse();
        return null;
      },
    });
    await browser.openCreateTaskModal({ kind: 'task' });
    assert.ok(browser.bodyText().includes(browser.tr('governance.groupsLoadFailed')));
    assert.ok(browser.findButton(browser.tr('governance.retryGroups')));
    const continueBtn = browser.findButton(browser.tr('governance.continueWithoutGroup'));
    assert.ok(continueBtn, 'initial load failure offers an explicit no-group action');
    const titleInput = browser.findById('create-title');
    assert.ok(titleInput);
    titleInput.value = 'initial load ungrouped task';

    // Selecting the already-default empty option fires no change event, so
    // submit stays blocked until the explicit continue action is used.
    await browser.clickButton(browser.tr('create.submitTask'));
    assert.ok(browser.bodyText().includes(browser.tr('governance.groupsLoadBlocked')));
    const tasksBlocked = await requestJson<{ tasks: unknown[] }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(tasksBlocked.data.tasks.length, 0, 'blocked submit creates nothing');

    await browser.clickButton(browser.tr('governance.continueWithoutGroup'));
    assert.ok(browser.bodyText().includes(browser.tr('governance.continueWithoutGroupHint')));
    assert.equal(browser.bodyText().includes(browser.tr('governance.groupsLoadBlocked')), false, 'explicit continue clears the blocked submit error immediately');
    const groupSelect = browser.findById('create-group');
    assert.ok(groupSelect);
    assert.equal(groupSelect.value, '');
    await browser.clickButton(browser.tr('create.submitTask'));
    const tasksAfter = await requestJson<{
      tasks: Array<{ id: string; title: string; responsibleGroupId: string | null }>;
    }>(url, 'GET', '/api/tasks', { token: adminToken });
    assert.equal(tasksAfter.data.tasks.length, 1);
    assert.equal(tasksAfter.data.tasks[0]?.title, 'initial load ungrouped task');
    assert.equal(tasksAfter.data.tasks[0]?.responsibleGroupId, null);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser: clearing the blocked create error preserves unrelated submit errors', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, adminActor, adminSessionId } = fixture;
    let failGroups = true;
    const failedGroupsResponse = () =>
      new Response(JSON.stringify({ error: { code: 'boom', message: 'groups endpoint down' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: adminCookie,
      actor: adminActor,
      sessionId: adminSessionId,
      interceptFetch: (fetchUrl, init) => {
        if (!failGroups) return null;
        const method = (init.method ?? 'GET').toUpperCase();
        const pathname = new URL(fetchUrl).pathname;
        if (method === 'GET' && pathname === '/api/groups') return failedGroupsResponse();
        return null;
      },
    });
    await browser.openCreateTaskModal({ kind: 'task' });
    const titleInput = browser.findById('create-title');
    assert.ok(titleInput);
    titleInput.value = 'blocked then continued task';
    await browser.clickButton(browser.tr('create.submitTask'));
    assert.ok(browser.bodyText().includes(browser.tr('governance.groupsLoadBlocked')));
    await browser.clickButton(browser.tr('governance.continueWithoutGroup'));
    assert.equal(browser.bodyText().includes(browser.tr('governance.groupsLoadBlocked')), false, 'explicit continue clears the blocked error');

    // A missing title is unrelated to the group-load block: a successful
    // retry must keep it instead of wiping the whole submit error area.
    titleInput.value = '';
    await browser.clickButton(browser.tr('create.submitTask'));
    assert.ok(browser.bodyText().includes(browser.tr('create.titleRequired')));
    failGroups = false;
    await browser.clickButton(browser.tr('governance.retryGroups'));
    assert.ok(!browser.bodyText().includes(browser.tr('governance.groupsLoadFailed')));
    assert.ok(browser.bodyText().includes(browser.tr('create.titleRequired')), 'successful retry preserves unrelated errors');

    // Likewise, explicit continue preserves an unrelated error that is
    // already shown when it is clicked.
    failGroups = true;
    await browser.openCreateTaskModal({ kind: 'task' });
    const secondTitleInput = browser.findById('create-title');
    assert.ok(secondTitleInput);
    secondTitleInput.value = '';
    await browser.clickButton(browser.tr('create.submitTask'));
    assert.ok(browser.bodyText().includes(browser.tr('create.titleRequired')));
    await browser.clickButton(browser.tr('governance.continueWithoutGroup'));
    assert.ok(browser.bodyText().includes(browser.tr('create.titleRequired')), 'explicit continue preserves unrelated errors');
    assert.equal(browser.bodyText().includes(browser.tr('governance.groupsLoadBlocked')), false);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('browser: task detail governance reports load failures distinctly and retries independently', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, adminCookie, adminActor, adminSessionId, keeper, outsider, agent } = fixture;
    const createGroupAs = async (cookie: string, name: string, username: string): Promise<string> => {
      const response = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
        headers: { Cookie: cookie, Origin: url },
        body: { kind: 'group', name, members: [{ kind: 'member', username }] },
      });
      assert.equal(response.status, 201, response.text);
      return response.data.conversation.id;
    };
    const sourceGroup = await createGroupAs(keeper.cookie, 'detail-failure-source', 'keeper2');
    await configureGroupHttp(url, adminToken, sourceGroup, 'G3', [keeper.actor.userId as string]);
    const targetGroup = await createGroupAs(outsider.cookie, 'detail-failure-target', 'keeper');
    await configureGroupHttp(url, adminToken, targetGroup, 'G3', [outsider.actor.userId as string]);
    const created = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: adminToken,
      body: { title: 'detail governance failure task', authorizationLevel: 'L3', responsibleGroupId: sourceGroup },
    });
    assert.equal(created.status, 201, created.text);
    const taskId = created.data.task.id;
    assert.equal((await requestJson(url, 'POST', `/api/tasks/${taskId}/claim`, { token: agent.token, body: {} })).status, 200);
    assert.equal((await requestJson(url, 'POST', `/api/groups/${sourceGroup}/leave`, {
      headers: { Cookie: keeper.cookie, Origin: url }, body: {},
    })).status, 200);

    let failingPaths = new Set<string>(['/api/groups']);
    const failedResponse = () =>
      new Response(JSON.stringify({ error: { code: 'boom', message: 'governance endpoint down' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    const browser = createTaskDetailBrowser({
      baseUrl: url,
      cookie: adminCookie,
      actor: adminActor,
      sessionId: adminSessionId,
      interceptFetch: (fetchUrl, init) => {
        const method = (init.method ?? 'GET').toUpperCase();
        if (method === 'GET' && failingPaths.has(new URL(fetchUrl).pathname)) return failedResponse();
        return null;
      },
    });

    // Group list failure: never claim there are no qualified targets or no
    // representatives; hide group-dependent controls and offer retry.
    await browser.openTaskDetail(taskId);
    assert.match(browser.bodyText(), /Group governance/);
    assert.ok(browser.bodyText().includes(browser.tr('governance.detailGroupsLoadFailed')));
    assert.equal(browser.bodyText().includes(browser.tr('governance.noTargets')), false);
    assert.equal(browser.bodyText().includes(browser.tr('governance.noRepresentatives')), false);
    assert.equal(browser.findSelect(browser.tr('governance.transferTargetLabel')), undefined);
    assert.equal(browser.findSelect(browser.tr('governance.levelLabel')), undefined);
    assert.ok(browser.findButton(browser.tr('governance.retryDetail')));

    failingPaths = new Set();
    await browser.clickButton(browser.tr('governance.retryDetail'));
    assert.equal(browser.bodyText().includes(browser.tr('governance.detailGroupsLoadFailed')), false);
    const transferSelect = browser.findSelect(browser.tr('governance.transferTargetLabel'));
    assert.ok(transferSelect, 'retry restores the real transfer targets');
    assert.ok(elementOptionValues(transferSelect).includes(targetGroup));

    // Candidate failure: groups still load independently, so frozen transfer
    // and group-level governance stay available while candidates report failure.
    failingPaths = new Set(['/api/members']);
    await browser.openTaskDetail(taskId);
    assert.ok(browser.bodyText().includes(browser.tr('governance.detailCandidatesLoadFailed')));
    assert.equal(browser.bodyText().includes(browser.tr('governance.detailGroupsLoadFailed')), false);
    assert.equal(browser.bodyText().includes(browser.tr('governance.noTargets')), false);
    const transferWhileCandidatesFail = browser.findSelect(browser.tr('governance.transferTargetLabel'));
    assert.ok(transferWhileCandidatesFail, 'group list loads independently from members/agents');
    assert.ok(elementOptionValues(transferWhileCandidatesFail).includes(targetGroup));
    assert.ok(browser.findSelect(browser.tr('governance.levelLabel')));
    assert.equal(browser.findSelect(browser.tr('governance.candidateLabel')), undefined);

    failingPaths = new Set();
    await browser.clickButton(browser.tr('governance.retryDetail'));
    assert.equal(browser.bodyText().includes(browser.tr('governance.detailCandidatesLoadFailed')), false);
    assert.ok(browser.findSelect(browser.tr('governance.candidateLabel')));
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});

test('HTTP: PATCH cancel and return clear execution_paused on restored paused tasks', async () => {
  const fixture = await startHttpHumanFixture();
  try {
    const { url, adminToken, keeper, keeper2, agent } = fixture;
    const groupResponse = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
      headers: { Cookie: keeper.cookie, Origin: url },
      body: { kind: 'group', name: 'pause-clear-owners', members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(groupResponse.status, 201, groupResponse.text);
    const groupId = groupResponse.data.conversation.id;
    await configureGroupHttp(
      url,
      adminToken,
      groupId,
      'G2',
      [keeper.actor.userId as string, keeper2.actor.userId as string],
    );
    const create = async (level: 'L1' | 'L2', title: string): Promise<string> => {
      const response = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
        token: adminToken,
        body: { title, authorizationLevel: level, responsibleGroupId: groupId },
      });
      assert.equal(response.status, 201, response.text);
      return response.data.task.id;
    };
    const cancelId = await create('L1', 'pause clear cancel');
    const returnId = await create('L2', 'pause clear return');
    for (const id of [cancelId, returnId]) {
      const claimed = await requestJson(url, 'POST', `/api/tasks/${id}/claim`, { token: agent.token, body: {} });
      assert.equal(claimed.status, 200, claimed.text);
    }
    for (const cookie of [keeper.cookie, keeper2.cookie]) {
      const left = await requestJson(url, 'POST', `/api/groups/${groupId}/leave`, {
        headers: { Cookie: cookie, Origin: url }, body: {},
      });
      assert.equal(left.status, 200, left.text);
    }
    const rejoined = await requestJson(url, 'POST', `/api/groups/${groupId}/members`, {
      token: adminToken,
      body: { members: [{ kind: 'member', username: 'keeper2' }] },
    });
    assert.equal(rejoined.status, 200, rejoined.text);

    const getTask = async (id: string) => {
      const response = await requestJson<{ task: Record<string, any> }>(url, 'GET', `/api/tasks/${id}`, { token: adminToken });
      assert.equal(response.status, 200, response.text);
      return response.data.task;
    };
    for (const id of [cancelId, returnId]) {
      const restored = await getTask(id);
      assert.equal(restored.frozenAt, null);
      assert.equal(restored.executionPaused, true);
    }

    const cancelled = await requestJson<{ task: Record<string, any> }>(url, 'PATCH', `/api/tasks/${cancelId}`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { status: 'cancelled' },
    });
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(cancelled.data.task.status, 'cancelled');
    assert.equal(cancelled.data.task.executionPaused, false);

    const returned = await requestJson<{ task: Record<string, any> }>(url, 'PATCH', `/api/tasks/${returnId}`, {
      headers: { Cookie: keeper2.cookie, Origin: url }, body: { status: 'open' },
    });
    assert.equal(returned.status, 200, returned.text);
    assert.equal(returned.data.task.status, 'open');
    assert.equal(returned.data.task.executionPaused, false);
  } finally {
    await fixture.running.app.close();
    cleanupDir(fixture.dataDir);
  }
});
