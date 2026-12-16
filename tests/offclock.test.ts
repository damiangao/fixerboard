import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  TEST_ADMIN_TOKEN,
  buildTestConfig,
  cleanupDir,
  makeTempDir,
  registerAgentHttp,
  requestJson,
  startTestApp,
} from './helpers.ts';

interface OffclockTaskView {
  id: string;
  kind: string;
  title: string;
  status: string;
  priority: string;
  progress: number;
  assignee: { id: string; name: string; role: string } | null;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  duringAbsence: boolean;
  absenceChangedAt: string | null;
  stillInReview?: boolean;
}

interface OffclockCountsView {
  submittedDuringAbsence: number;
  pendingReviews: number;
  newPendingReviews: number;
  preexistingPendingReviews: number;
  blockedTasks: number;
  newBlockedTasks: number;
  preexistingBlockedTasks: number;
}

interface OffclockBriefingView {
  id: string;
  startedAt: string;
  startedBy: string;
  startCursor: number;
  generatedAt: string;
  counts: OffclockCountsView;
  submittedDuringAbsence: OffclockTaskView[];
  pendingReviews: OffclockTaskView[];
  blockedTasks: OffclockTaskView[];
}

interface OffclockStatusView {
  active: boolean;
  offclock: OffclockBriefingView | null;
  serverTime: string;
}

interface OffclockEndView {
  active: boolean;
  offclock: null;
  ended: {
    id: string;
    startedAt: string;
    endedAt: string;
    startCursor: number;
    endCursor: number;
    counts: OffclockCountsView;
  };
  serverTime: string;
}

function assertNoSavingsFields(value: unknown, location = 'response'): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertNoSavingsFields(child, `${location}[${index}]`));
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      assert.equal(/saved|saving/i.test(key), false, `${location}.${key} must not expose a time-saved metric`);
      assertNoSavingsFields(child, `${location}.${key}`);
    }
  }
}

async function createTaskHttp(url: string, token: string, title: string): Promise<string> {
  const response = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
    token,
    body: { kind: 'goal', title },
  });
  assert.equal(response.status, 201, `create task failed: ${response.text}`);
  return response.data.task.id;
}

async function claimTaskHttp(url: string, token: string, taskId: string): Promise<string> {
  const response = await requestJson<{ lease: { token: string } }>(
    url,
    'POST',
    `/api/tasks/${encodeURIComponent(taskId)}/claim`,
    { token, body: { leaseSeconds: 600 } },
  );
  assert.equal(response.status, 200, `claim failed: ${response.text}`);
  return response.data.lease.token;
}

async function patchTaskHttp(
  url: string,
  token: string,
  taskId: string,
  body: Record<string, unknown>,
): Promise<{ status: string }> {
  const response = await requestJson<{ task: { status: string } }>(
    url,
    'PATCH',
    `/api/tasks/${encodeURIComponent(taskId)}`,
    { token, body },
  );
  assert.equal(response.status, 200, `patch failed: ${response.text}`);
  return response.data.task;
}

test('HTTP offclock: admin-only start/get/end, exact event boundary, pre-existing queues, persistence across restart, and stale guards', async (t) => {
  const baseDir = makeTempDir('fixerboard-offclock-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  let current = await startTestApp(config);
  t.after(async () => {
    await current.app.close();
    cleanupDir(baseDir);
  });
  const alice = await registerAgentHttp(current.url, TEST_ADMIN_TOKEN, 'alice');

  // Seed tasks before the boundary: one already in review and one already blocked.
  const preReviewTaskId = await createTaskHttp(current.url, TEST_ADMIN_TOKEN, 'Pre-existing review');
  await patchTaskHttp(current.url, alice.token, preReviewTaskId, {
    leaseToken: await claimTaskHttp(current.url, alice.token, preReviewTaskId),
    status: 'review',
  });
  const preBlockedTaskId = await createTaskHttp(current.url, TEST_ADMIN_TOKEN, 'Pre-existing blocked');
  await patchTaskHttp(current.url, alice.token, preBlockedTaskId, {
    leaseToken: await claimTaskHttp(current.url, alice.token, preBlockedTaskId),
    status: 'blocked',
  });

  const newReviewTaskId = await createTaskHttp(current.url, TEST_ADMIN_TOKEN, 'Submitted during absence');
  const blockedDuringTaskId = await createTaskHttp(current.url, TEST_ADMIN_TOKEN, 'Blocked during absence');
  const approvedDuringTaskId = await createTaskHttp(current.url, TEST_ADMIN_TOKEN, 'Submitted then approved');

  // Permissions: only the admin token may use Offclock.
  assert.equal((await requestJson(current.url, 'GET', '/api/offclock')).status, 401);
  const agentGet = await requestJson<{ error: { code: string } }>(current.url, 'GET', '/api/offclock', { token: alice.token });
  assert.equal(agentGet.status, 403);
  assert.equal(agentGet.data.error.code, 'forbidden');
  assert.equal((await requestJson(current.url, 'POST', '/api/offclock/start', { token: alice.token })).status, 403);
  assert.equal(
    (await requestJson(current.url, 'POST', '/api/offclock/end', { token: alice.token, body: { id: 'off_x' } })).status,
    403,
  );

  const inactive = await requestJson<OffclockStatusView>(current.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(inactive.status, 200);
  assert.equal(inactive.data.active, false);
  assert.equal(inactive.data.offclock, null);
  assert.equal(typeof inactive.data.serverTime, 'string');

  // The start boundary is the exact current event cursor.
  const eventsBefore = await requestJson<{ nextCursor: number }>(current.url, 'GET', '/api/events?limit=200', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(eventsBefore.status, 200);
  const boundaryCursor = eventsBefore.data.nextCursor;

  const started = await requestJson<OffclockStatusView>(current.url, 'POST', '/api/offclock/start', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(started.status, 201);
  assert.equal(started.data.active, true);
  assert.ok(started.data.offclock);
  const first = started.data.offclock;
  assert.match(first.id, /^off_/);
  assert.equal(first.startedBy, 'admin');
  assert.equal(first.startCursor, boundaryCursor, 'start cursor must equal the exact event stream position');
  assertNoSavingsFields(started.data);

  assert.deepEqual(first.submittedDuringAbsence, []);
  assert.deepEqual(first.pendingReviews.map((task) => task.id), [preReviewTaskId]);
  assert.equal(first.pendingReviews[0]?.duringAbsence, false, 'a review submitted before start is pre-existing');
  assert.equal(first.pendingReviews[0]?.assignee?.name, 'alice');
  assert.deepEqual(first.blockedTasks.map((task) => task.id), [preBlockedTaskId]);
  assert.equal(first.blockedTasks[0]?.duringAbsence, false, 'blocked before start is pre-existing');
  assert.deepEqual(first.counts, {
    submittedDuringAbsence: 0,
    pendingReviews: 1,
    newPendingReviews: 0,
    preexistingPendingReviews: 1,
    blockedTasks: 1,
    newBlockedTasks: 0,
    preexistingBlockedTasks: 1,
  });

  // Duplicate start must not reset the boundary or create a second session.
  const duplicateStart = await requestJson<{
    error: { code: string; details: { id: string; startCursor: number } };
  }>(current.url, 'POST', '/api/offclock/start', { token: TEST_ADMIN_TOKEN });
  assert.equal(duplicateStart.status, 409);
  assert.equal(duplicateStart.data.error.code, 'offclock_already_active');
  assert.equal(duplicateStart.data.error.details.id, first.id);
  assert.equal(duplicateStart.data.error.details.startCursor, boundaryCursor);

  // Work performed while the admin is away.
  await patchTaskHttp(current.url, alice.token, newReviewTaskId, {
    leaseToken: await claimTaskHttp(current.url, alice.token, newReviewTaskId),
    status: 'review',
  });
  await patchTaskHttp(current.url, alice.token, blockedDuringTaskId, {
    leaseToken: await claimTaskHttp(current.url, alice.token, blockedDuringTaskId),
    status: 'blocked',
  });
  await patchTaskHttp(current.url, alice.token, approvedDuringTaskId, {
    leaseToken: await claimTaskHttp(current.url, alice.token, approvedDuringTaskId),
    status: 'review',
  });

  const during = await requestJson<OffclockStatusView>(current.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(during.status, 200);
  assert.equal(during.data.active, true);
  const briefing = during.data.offclock;
  assert.ok(briefing);
  assert.equal(briefing.id, first.id);
  assert.equal(briefing.startCursor, boundaryCursor);
  assertNoSavingsFields(during.data);

  const submittedIds = briefing.submittedDuringAbsence.map((task) => task.id);
  assert.deepEqual(submittedIds, [newReviewTaskId, approvedDuringTaskId], 'new submissions exclude pre-existing review');
  for (const task of briefing.submittedDuringAbsence) {
    assert.equal(task.duringAbsence, true);
    assert.equal(task.stillInReview, true);
    assert.notEqual(task.submittedAt, null);
    assert.notEqual(task.absenceChangedAt, null);
  }

  const reviewById = new Map(briefing.pendingReviews.map((task) => [task.id, task]));
  assert.equal(reviewById.size, 3);
  assert.equal(reviewById.get(preReviewTaskId)?.duringAbsence, false);
  assert.equal(reviewById.get(newReviewTaskId)?.duringAbsence, true);
  assert.equal(reviewById.get(approvedDuringTaskId)?.duringAbsence, true);
  assert.equal(reviewById.has(preBlockedTaskId), false);

  const blockedById = new Map(briefing.blockedTasks.map((task) => [task.id, task]));
  assert.equal(blockedById.size, 2);
  assert.equal(blockedById.get(preBlockedTaskId)?.duringAbsence, false);
  assert.equal(blockedById.get(blockedDuringTaskId)?.duringAbsence, true);
  assert.equal(blockedById.has(newReviewTaskId), false);

  assert.deepEqual(briefing.counts, {
    submittedDuringAbsence: 2,
    pendingReviews: 3,
    newPendingReviews: 2,
    preexistingPendingReviews: 1,
    blockedTasks: 2,
    newBlockedTasks: 1,
    preexistingBlockedTasks: 1,
  });

  // Handling a submission from the existing task detail (PATCH done) updates the live briefing.
  const approved = await patchTaskHttp(current.url, TEST_ADMIN_TOKEN, approvedDuringTaskId, { status: 'done' });
  assert.equal(approved.status, 'done');
  const afterApproval = await requestJson<OffclockStatusView>(current.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  const afterBriefing = afterApproval.data.offclock;
  assert.ok(afterBriefing);
  const handledSubmission = afterBriefing.submittedDuringAbsence.find((task) => task.id === approvedDuringTaskId);
  assert.ok(handledSubmission, 'deliveries during absence stay in the factual list after handling');
  assert.equal(handledSubmission.status, 'done');
  assert.equal(handledSubmission.stillInReview, false);
  assert.equal(
    afterBriefing.pendingReviews.some((task) => task.id === approvedDuringTaskId),
    false,
    'approved task leaves the current review queue',
  );
  assert.equal(afterBriefing.counts.pendingReviews, 2);
  assert.equal(afterBriefing.counts.newPendingReviews, 1);
  assert.equal(afterBriefing.counts.preexistingPendingReviews, 1);
  assert.equal(afterBriefing.counts.submittedDuringAbsence, 2);
  assert.equal(afterBriefing.counts.blockedTasks, 2);

  // Stale/duplicate end prevention and validation.
  const wrongEnd = await requestJson<{ error: { code: string } }>(current.url, 'POST', '/api/offclock/end', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'off_not_the_active_briefing' },
  });
  assert.equal(wrongEnd.status, 409);
  assert.equal(wrongEnd.data.error.code, 'offclock_stale_end');
  assert.equal(
    (await requestJson(current.url, 'POST', '/api/offclock/end', { token: TEST_ADMIN_TOKEN, body: {} })).status,
    400,
  );
  assert.equal(
    (await requestJson(current.url, 'POST', '/api/offclock/end', { token: TEST_ADMIN_TOKEN, body: { id: '' } })).status,
    400,
  );
  assert.equal(
    (
      await requestJson(current.url, 'POST', '/api/offclock/end', {
        token: TEST_ADMIN_TOKEN,
        body: { id: first.id, extra: true },
      })
    ).status,
    400,
  );
  assert.equal((await requestJson(current.url, 'DELETE', '/api/offclock', { token: TEST_ADMIN_TOKEN })).status, 405);
  assert.equal((await requestJson(current.url, 'GET', '/api/offclock/start', { token: TEST_ADMIN_TOKEN })).status, 405);
  assert.equal((await requestJson(current.url, 'GET', '/api/offclock/end', { token: TEST_ADMIN_TOKEN })).status, 405);
  assert.equal((await requestJson(current.url, 'POST', '/api/offclock/end')).status, 401);
  const stillActive = await requestJson<OffclockStatusView>(current.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(stillActive.data.active, true);
  assert.equal(stillActive.data.offclock?.id, first.id);

  // Restart the server: the active briefing and its exact boundary survive untouched.
  await current.app.close();
  current = await startTestApp(buildTestConfig({ dataDir }));
  const afterRestart = await requestJson<OffclockStatusView>(current.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.data.active, true);
  assert.equal(afterRestart.data.offclock?.id, first.id);
  assert.equal(afterRestart.data.offclock?.startedAt, first.startedAt);
  assert.equal(afterRestart.data.offclock?.startCursor, boundaryCursor);
  assert.deepEqual(afterRestart.data.offclock?.counts, afterBriefing.counts);
  assert.deepEqual(
    afterRestart.data.offclock?.pendingReviews.map((task) => task.id).sort(),
    [preReviewTaskId, newReviewTaskId].sort(),
  );
  assert.equal(afterRestart.data.offclock?.submittedDuringAbsence.length, 2);

  // End with the exact briefing id, even through the restarted server.
  const ended = await requestJson<OffclockEndView>(current.url, 'POST', '/api/offclock/end', {
    token: TEST_ADMIN_TOKEN,
    body: { id: first.id },
  });
  assert.equal(ended.status, 200);
  assert.equal(ended.data.active, false);
  assert.equal(ended.data.offclock, null);
  assert.equal(ended.data.ended.id, first.id);
  assert.equal(ended.data.ended.startedAt, first.startedAt);
  assert.equal(ended.data.ended.startCursor, boundaryCursor);
  assert.ok(ended.data.ended.endCursor >= boundaryCursor);
  assert.equal(Number.isFinite(Date.parse(ended.data.ended.endedAt)), true);
  assert.deepEqual(ended.data.ended.counts, afterBriefing.counts);
  assertNoSavingsFields(ended.data);

  const afterEnd = await requestJson<OffclockStatusView>(current.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(afterEnd.data.active, false);
  assert.equal(afterEnd.data.offclock, null);
  const repeatedEnd = await requestJson<{ error: { code: string } }>(current.url, 'POST', '/api/offclock/end', {
    token: TEST_ADMIN_TOKEN,
    body: { id: first.id },
  });
  assert.equal(repeatedEnd.status, 409);
  assert.equal(repeatedEnd.data.error.code, 'offclock_not_active');

  // An old briefing id is stale after a new cycle starts.
  const secondStart = await requestJson<OffclockStatusView>(current.url, 'POST', '/api/offclock/start', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(secondStart.status, 201);
  const second = secondStart.data.offclock;
  assert.ok(second);
  assert.notEqual(second.id, first.id);
  assert.ok(second.startCursor >= ended.data.ended.endCursor);
  const staleOldEnd = await requestJson<{ error: { code: string } }>(current.url, 'POST', '/api/offclock/end', {
    token: TEST_ADMIN_TOKEN,
    body: { id: first.id },
  });
  assert.equal(staleOldEnd.status, 409);
  assert.equal(staleOldEnd.data.error.code, 'offclock_stale_end');
  const secondStillActive = await requestJson<OffclockStatusView>(current.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(secondStillActive.data.offclock?.id, second.id);
  assert.equal(
    (
      await requestJson<OffclockEndView>(current.url, 'POST', '/api/offclock/end', {
        token: TEST_ADMIN_TOKEN,
        body: { id: second.id },
      })
    ).status,
    200,
  );
  assert.equal(current.app.store.getSetting('offclock_active'), undefined);
});

test('HTTP offclock duplicate start stays exclusive across two app instances sharing one data dir', async (t) => {
  const baseDir = makeTempDir('fixerboard-offclock-multi-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const app1 = await startTestApp(config);
  const app2 = await startTestApp(config);
  t.after(async () => {
    await app1.app.close();
    await app2.app.close();
    cleanupDir(baseDir);
  });

  const starts = await Promise.all([
    requestJson<OffclockStatusView>(app1.url, 'POST', '/api/offclock/start', { token: TEST_ADMIN_TOKEN }),
    requestJson<OffclockStatusView>(app2.url, 'POST', '/api/offclock/start', { token: TEST_ADMIN_TOKEN }),
  ]);
  const created = starts.filter((response) => response.status === 201);
  const rejected = starts.filter((response) => response.status === 409);
  assert.equal(created.length, 1, 'exactly one start wins across app instances');
  assert.equal(rejected.length, 1);
  assert.equal(
    (rejected[0]?.data as unknown as { error?: { code: string } }).error?.code,
    'offclock_already_active',
  );
  const activeId = created[0]?.data.offclock?.id;
  assert.ok(activeId);

  const fromOther = await requestJson<OffclockStatusView>(app2.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(fromOther.data.active, true);
  assert.equal(fromOther.data.offclock?.id, activeId);
  const ended = await requestJson<OffclockEndView>(app2.url, 'POST', '/api/offclock/end', {
    token: TEST_ADMIN_TOKEN,
    body: { id: activeId },
  });
  assert.equal(ended.status, 200);
  const inactive = await requestJson<OffclockStatusView>(app1.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(inactive.data.active, false);
});

test('HTTP offclock: historical submission timestamp survives reopen/edit and a stale approve is fenced', async (t) => {
  const baseDir = makeTempDir('fixerboard-offclock-stale-approve-');
  const dataDir = path.join(baseDir, 'data');
  const running = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const alice = await registerAgentHttp(running.url, TEST_ADMIN_TOKEN, 'alice');
  const taskId = await createTaskHttp(running.url, TEST_ADMIN_TOKEN, 'Reopened submission');

  const started = await requestJson<OffclockStatusView>(running.url, 'POST', '/api/offclock/start', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(started.status, 201);

  await patchTaskHttp(running.url, alice.token, taskId, {
    leaseToken: await claimTaskHttp(running.url, alice.token, taskId),
    status: 'review',
  });
  const getTask = async () =>
    (
      await requestJson<{ task: { status: string; title: string; submittedAt: string | null; leaseGeneration: number } }>(
        running.url,
        'GET',
        `/api/tasks/${encodeURIComponent(taskId)}`,
        { token: TEST_ADMIN_TOKEN },
      )
    ).data.task;
  const staleGeneration = (await getTask()).leaseGeneration;
  assert.equal(staleGeneration, 1);

  const during = await requestJson<OffclockStatusView>(running.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  const submitted = during.data.offclock?.submittedDuringAbsence.find((task) => task.id === taskId);
  assert.ok(submitted);
  assert.notEqual(submitted.absenceChangedAt, null);
  assert.equal(submitted.submittedAt, submitted.absenceChangedAt);
  const originalAbsenceChangedAt = submitted.absenceChangedAt as string;

  // Reopen (clears submittedAt) and edit: the historical submission must keep its absence timestamp.
  await patchTaskHttp(running.url, TEST_ADMIN_TOKEN, taskId, { status: 'open' });
  await patchTaskHttp(running.url, TEST_ADMIN_TOKEN, taskId, { title: 'Edited after reopen' });
  const afterReopen = await requestJson<OffclockStatusView>(running.url, 'GET', '/api/offclock', {
    token: TEST_ADMIN_TOKEN,
  });
  const historical = afterReopen.data.offclock?.submittedDuringAbsence.find((task) => task.id === taskId);
  assert.ok(historical);
  assert.equal(historical.absenceChangedAt, originalAbsenceChangedAt, 'absenceChangedAt must survive reopen/edit');
  assert.equal(historical.submittedAt, null);
  assert.equal(historical.status, 'open');
  assert.equal(historical.title, 'Edited after reopen');
  assert.equal(historical.stillInReview, false);

  // Reclaim and resubmit (generation 2), then a stale tab approving with generation 1 must be fenced.
  await patchTaskHttp(running.url, alice.token, taskId, {
    leaseToken: await claimTaskHttp(running.url, alice.token, taskId),
    status: 'review',
  });
  const replacement = await getTask();
  assert.equal(replacement.leaseGeneration, 2);

  const staleApprove = await requestJson<{ error: { code: string; details: { leaseGeneration: number } } }>(
    running.url,
    'PATCH',
    `/api/tasks/${encodeURIComponent(taskId)}`,
    { token: TEST_ADMIN_TOKEN, body: { status: 'done', expectedLeaseGeneration: staleGeneration } },
  );
  assert.equal(staleApprove.status, 409);
  assert.equal(staleApprove.data.error.code, 'stale_lease_generation');
  assert.equal(staleApprove.data.error.details.leaseGeneration, 2);
  assert.equal((await getTask()).status, 'review', 'stale approve must not approve the replacement submission');

  const approved = await patchTaskHttp(running.url, TEST_ADMIN_TOKEN, taskId, {
    status: 'done',
    expectedLeaseGeneration: replacement.leaseGeneration,
  });
  assert.equal(approved.status, 'done');
});

test('served app.js sends the displayed generation on approve and guards late offclock responses', async (t) => {
  const baseDir = makeTempDir('fixerboard-offclock-ui-');
  const dataDir = path.join(baseDir, 'data');
  const running = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });

  const response = await fetch(`${running.url}/app.js`);
  assert.equal(response.status, 200);
  const source = await response.text();
  // Exercise the served handlers with a delayed mutation and a newer poll.
  const { runInNewContext } = await import('node:vm');
  const handlers = source.slice(source.indexOf('function setOffclockState('), source.indexOf('function offclockStat('));
  for (const action of ['startOffclock', 'endOffclock']) {
    const pending = Promise.withResolvers<unknown>();
    const state = {
      actor: { kind: 'admin' }, token: 'test', offclockRequest: 0, offclockMutationRequest: 0,
      offclock: { active: action === 'endOffclock', briefing: action === 'endOffclock' ? { id: 'A' } : null },
    };
    const ui = runInNewContext(`${handlers}\n({ startOffclock, endOffclock, loadOffclock })`, {
      state, withBusy: (_: unknown, run: () => Promise<void>) => run(),
      api: (method: string) => method === 'POST' ? pending.promise : { active: true, offclock: { id: 'B' } },
      renderOffclock() {}, toast() {}, loadTasks() {},
    });
    const late = ui[action]();
    await ui.loadOffclock();
    assert.equal(state.offclock.briefing?.id, 'B');
    pending.resolve(action === 'endOffclock' ? { ended: { id: 'A' } } : { active: true, offclock: { id: 'A' } });
    await late;
    assert.equal(state.offclock.briefing?.id, 'B', `${action} must preserve the replacement briefing`);
  }
  assert.ok(source.includes('expectedLeaseGeneration: task.leaseGeneration'), 'Approve must send the displayed generation');
  assert.ok(
    source.includes('task.absenceChangedAt || task.submittedAt || task.updatedAt'),
    'historical submissions must use absenceChangedAt over submittedAt/updatedAt',
  );
  assert.ok(
    source.split('const mutationId = ++state.offclockMutationRequest;').length - 1 >= 2,
    'both /start and /end must capture the mutation sequence',
  );
  assert.ok(source.includes('mutationId === state.offclockMutationRequest'), 'late start/end and stale GET responses must be discarded');
  assert.ok(source.includes('state.offclockMutationRequest += 1;'), 'logout must invalidate in-flight offclock responses');
});
