import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../src/errors.ts';
import { makeDomain } from './helpers.ts';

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

/** Create a task, claim it with the agent, and submit it for review. */
function reviewTask() {
  const domain = makeDomain();
  const { service, admin } = domain;
  const alice = domain.register('alice');
  const created = service.createTask(admin, { kind: 'task', title: 'Return reason target' }).task;
  const claim = service.claimTask(alice.actor, created.id);
  service.updateTask(alice.actor, created.id, { leaseToken: claim.lease.token, status: 'review' });
  return { domain, alice, taskId: created.id };
}

test('PATCH review to open requires a non-empty reason and stores it with the return', (t) => {
  const { domain, taskId } = reviewTask();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;

  expectHttpError(() => service.updateTask(admin, taskId, { status: 'open' }), 400, 'validation_error');
  assert.equal(service.getTaskDetail(admin, taskId).status, 'review', 'missing reason must not change status');
  expectHttpError(
    () => service.updateTask(admin, taskId, { status: 'open', changesRequestedReason: '   ' }),
    400,
    'validation_error',
  );
  assert.equal(service.getTaskDetail(admin, taskId).status, 'review', 'blank reason must not change status');

  const returned = service.updateTask(admin, taskId, { status: 'open', changesRequestedReason: 'Fix the summary wording' });
  assert.equal(returned.status, 'open');
  assert.equal(returned.changesRequestedReason, 'Fix the summary wording');
  assert.equal(returned.changesRequestedByName, 'admin');
  assert.ok(returned.changesRequestedAt, 'return timestamp is recorded');
  const last = returned.progressLog.at(-1);
  assert.equal(last?.kind, 'return', 'reason is recorded in the progress log as a return entry');
  assert.equal(last?.message, 'Fix the summary wording');
  assert.equal(last?.actor.name, 'admin');
  const event = service.listEvents(admin, { taskId, limit: 200 }).events
    .filter((item) => item.type === 'task.status_changed').at(-1);
  assert.equal(event?.data.changesRequestedReason, 'Fix the summary wording', 'event carries the bound reason');
});

test('decision endpoint requires the reason only for an actual review return', (t) => {
  const { domain, taskId } = reviewTask();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;

  expectHttpError(() => service.decideTask(admin, taskId, { status: 'open' }), 400, 'validation_error');
  assert.equal(service.getTaskDetail(admin, taskId).status, 'review');
  expectHttpError(
    () => service.decideTask(admin, taskId, { status: 'done', changesRequestedReason: 'Not a return' }),
    400,
    'validation_error',
  );
  expectHttpError(
    () => service.decideTask(admin, taskId, { status: 'open', changesRequestedReason: '' }),
    400,
    'validation_error',
  );

  const returned = service.decideTask(admin, taskId, { status: 'open', changesRequestedReason: 'Decision return reason' });
  assert.equal(returned.status, 'open');
  assert.equal(returned.changesRequestedReason, 'Decision return reason');
  const last = returned.progressLog.at(-1);
  assert.equal(last?.kind, 'return');
  assert.equal(last?.message, 'Decision return reason');
});

test('approve and cancel do not need a reason, and a reason is rejected outside a return', (t) => {
  const { domain, taskId } = reviewTask();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;

  expectHttpError(
    () => service.updateTask(admin, taskId, { status: 'done', changesRequestedReason: 'Nope' }),
    400,
    'validation_error',
  );
  const done = service.updateTask(admin, taskId, { status: 'done' });
  assert.equal(done.status, 'done');
  assert.equal(done.changesRequestedReason, null);

  const second = reviewTask();
  t.after(() => second.domain.cleanup());
  const cancelled = second.domain.service.updateTask(second.domain.admin, second.taskId, { status: 'cancelled' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.changesRequestedReason, null);
});

test('in-flight open stays a legacy reason-less move and keeps no reason', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');
  const created = service.createTask(admin, { kind: 'task', title: 'In flight' }).task;
  service.claimTask(alice.actor, created.id);
  assert.equal(service.getTaskDetail(admin, created.id).status, 'in_progress');

  expectHttpError(
    () => service.updateTask(admin, created.id, { status: 'open', changesRequestedReason: 'Dropped?' }),
    400,
    'validation_error',
  );
  const reopened = service.updateTask(admin, created.id, { status: 'open' });
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.changesRequestedReason, null, 'in-flight open is not a review return');
});

test('the reason follows the returned round and clears on resubmission; history keeps every return', (t) => {
  const { domain, alice, taskId } = reviewTask();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;

  service.updateTask(admin, taskId, { status: 'open', changesRequestedReason: 'First round: add a test' });
  const claimed = service.claimTask(alice.actor, taskId);
  assert.equal(
    service.getTaskDetail(alice.actor, taskId).changesRequestedReason,
    'First round: add a test',
    'the claiming agent still sees the round reason',
  );

  service.updateTask(alice.actor, taskId, { leaseToken: claimed.lease.token, status: 'review' });
  const resubmitted = service.getTaskDetail(admin, taskId);
  assert.equal(resubmitted.status, 'review');
  assert.equal(resubmitted.changesRequestedReason, null, 'resubmission clears the previous round reason');
  assert.equal(resubmitted.changesRequestedAt, null);
  assert.ok(
    resubmitted.progressLog.some((entry) => entry.kind === 'return' && entry.message === 'First round: add a test'),
    'history still traces the first return',
  );

  const secondReturn = service.updateTask(admin, taskId, { status: 'open', changesRequestedReason: 'Second round: cover the empty case' });
  assert.equal(secondReturn.changesRequestedReason, 'Second round: cover the empty case');
  const returns = secondReturn.progressLog.filter((entry) => entry.kind === 'return');
  assert.deepEqual(returns.map((entry) => entry.message), [
    'First round: add a test',
    'Second round: cover the empty case',
  ]);
});

test('a stale lease generation still fences a reasoned return', (t) => {
  const { domain, alice, taskId } = reviewTask();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;

  service.updateTask(admin, taskId, { status: 'open', changesRequestedReason: 'First return' });
  const claim = service.claimTask(alice.actor, taskId);
  assert.equal(claim.lease.generation, 2);
  service.updateTask(alice.actor, taskId, { leaseToken: claim.lease.token, status: 'review' });

  const error = expectHttpError(
    () => service.updateTask(admin, taskId, {
      status: 'open',
      expectedLeaseGeneration: 1,
      changesRequestedReason: 'Stale round',
    }),
    409,
    'stale_lease_generation',
  );
  assert.equal((error.details as { leaseGeneration?: number } | undefined)?.leaseGeneration, 2);
  assert.equal(service.getTaskDetail(admin, taskId).status, 'review');
  assert.equal(service.getTaskDetail(admin, taskId).changesRequestedReason, null);
});
