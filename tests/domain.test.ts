import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ensureAdminToken, ADMIN_TOKEN_FILE, ADMIN_TOKEN_HASH_KEY } from '../src/auth.ts';
import { BoardService, adminActor } from '../src/board.ts';
import type { Actor } from '../src/board.ts';
import { HttpError } from '../src/errors.ts';
import { BoardStore } from '../src/store.ts';
import { TEST_ADMIN_TOKEN, makeDomain, makeTempDir, cleanupDir } from './helpers.ts';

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

async function expectHttpErrorAsync(fn: () => Promise<unknown>, status: number, code?: string): Promise<HttpError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    assert.equal(error.status, status);
    if (code) assert.equal(error.code, code);
    return error;
  }
  assert.fail('Expected async function to throw an HttpError');
}

test('admin bootstrap hashes env tokens and persists generated local token files with 0600', () => {
  const dataDir = makeTempDir('offclock-auth-');
  try {
    const store = new BoardStore(dataDir);
    const info = ensureAdminToken(store, dataDir, TEST_ADMIN_TOKEN);
    assert.equal(info.source, 'env');
    const storedHash = store.getSetting(ADMIN_TOKEN_HASH_KEY);
    assert.ok(storedHash);
    assert.notEqual(storedHash, TEST_ADMIN_TOKEN);
    assert.equal(storedHash?.includes(TEST_ADMIN_TOKEN), false);
    const service = new BoardService(store);
    assert.deepEqual(service.authenticate(TEST_ADMIN_TOKEN), adminActor());
    assert.equal(service.authenticate('not-the-token'), null);
    store.close();

    const generatedDir = makeTempDir('offclock-generated-');
    try {
      const generatedStore = new BoardStore(generatedDir);
      const generatedInfo = ensureAdminToken(generatedStore, generatedDir, undefined);
      assert.equal(generatedInfo.source, 'generated');
      const tokenFile = path.join(generatedDir, ADMIN_TOKEN_FILE);
      assert.equal(generatedInfo.tokenFile, tokenFile);
      assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
      const rawToken = readFileSync(tokenFile, 'utf8').trim();
      assert.ok(rawToken.startsWith('offclock_admin_'));
      assert.equal(JSON.stringify(generatedInfo).includes(rawToken), false);
      const generatedService = new BoardService(generatedStore);
      assert.equal(generatedService.authenticate(rawToken)?.kind, 'admin');
      assert.equal(generatedService.authenticate('wrong'), null);
      // A restart without an env token reuses the matching generated token file.
      const restarted = ensureAdminToken(generatedStore, generatedDir, undefined);
      assert.equal(restarted.source, 'file');
      assert.equal(generatedService.authenticate(rawToken)?.kind, 'admin');
      // Switching to env bootstrap invalidates the old generated token and removes the stale file.
      ensureAdminToken(generatedStore, generatedDir, TEST_ADMIN_TOKEN);
      assert.equal(generatedService.authenticate(rawToken), null);
      assert.equal(generatedService.authenticate(TEST_ADMIN_TOKEN)?.kind, 'admin');
      generatedStore.close();
    } finally {
      cleanupDir(generatedDir);
    }
  } finally {
    cleanupDir(dataDir);
  }
});

test('agent registration generates tokens once, never returns existing tokens by name, and rotation invalidates old tokens', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());

  const first = domain.service.registerAgent(domain.admin, { name: 'researcher', role: 'analyst', description: 'reads docs' });
  assert.ok(first.token.startsWith('offclock_agent_'));
  assert.equal(first.agent.name, 'researcher');
  assert.equal('token' in first.agent, false);
  const dbPath = path.join(domain.dataDir, 'offclock.sqlite');
  const walPath = `${dbPath}-wal`;
  const data = Buffer.concat([readFileSync(dbPath), existsSync(walPath) ? readFileSync(walPath) : Buffer.alloc(0)]);
  assert.equal(data.includes(first.token), false, 'raw agent token must not be stored in SQLite or its WAL');
  const stored = domain.store.get<{ token_hash: string }>('SELECT token_hash FROM agents WHERE id = ?', first.agent.id);
  assert.ok(stored?.token_hash && stored.token_hash !== first.token);

  const duplicate = expectHttpError(
    () => domain.service.registerAgent(domain.admin, { name: 'RESEARCHER' }),
    409,
    'agent_name_taken',
  );
  assert.equal(String(duplicate.message).includes(first.token), false);
  expectHttpError(() => domain.service.registerAgent(domain.admin, { name: '-bad name' }), 400, 'validation_error');

  const researcher = domain.service.authenticate(first.token);
  assert.equal(researcher?.kind, 'agent');
  expectHttpError(() => domain.service.registerAgent(researcher as Actor, { name: 'other' }), 403, 'forbidden');

  const rotated = domain.service.rotateAgentToken(domain.admin, first.agent.id);
  assert.notEqual(rotated.token, first.token);
  assert.equal(domain.service.authenticate(first.token), null);
  assert.equal(domain.service.authenticate(rotated.token)?.name, 'researcher');

  const publicAgents = JSON.stringify(domain.service.listAgents(domain.admin));
  assert.equal(publicAgents.includes(rotated.token), false);
  assert.equal(publicAgents.includes('token_hash'), false);
  assert.equal(globalThis.structuredClone(rotated.agent).name, 'researcher');
});

test('task claims are exclusive and per-claim lease tokens fence stale workers, expiry, renew, and release', (t) => {
  const domain = makeDomain({ now: 1_700_000_000_000 });
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');
  const bob = domain.register('bob');
  const task = service.createTask(admin, { kind: 'goal', title: 'Ship fix' }).task;

  const claim1 = service.claimTask(alice.actor, task.id, { leaseSeconds: 10 });
  assert.equal(claim1.task.status, 'in_progress');
  assert.equal(claim1.lease.generation, 1);
  assert.match(claim1.lease.token, /^offclock_lease_/);
  assert.equal(claim1.task.leaseActive, true);
  assert.equal(JSON.stringify(claim1.task).includes(claim1.lease.token), false, 'lease token must not appear on task reads');

  const second = expectHttpError(() => service.claimTask(alice.actor, task.id), 409, 'task_already_claimed');
  assert.equal((second.details as { holder: { id: string } }).holder.id, alice.agentId);
  const bobClaim = expectHttpError(() => service.claimTask(bob.actor, task.id), 409, 'task_already_claimed');
  assert.equal((bobClaim.details as { holder: { name: string } }).holder.name, 'alice');

  expectHttpError(() => service.renewLease(alice.actor, task.id, { leaseToken: 'wrong-token' }), 409, 'stale_lease');
  expectHttpError(() => service.renewLease(bob.actor, task.id, { leaseToken: claim1.lease.token }), 403, 'forbidden');
  expectHttpError(() => service.renewLease(alice.actor, task.id, {}), 400, 'lease_token_required');
  expectHttpError(
    () => service.updateTask(alice.actor, task.id, { progress: 10 }),
    400,
    'lease_token_required',
  );
  // A valid token held by the wrong actor still cannot mutate the task.
  expectHttpError(
    () => service.updateTask(bob.actor, task.id, { leaseToken: claim1.lease.token, progress: 10 }),
    403,
    'forbidden',
  );
  const withProgress = service.updateTask(alice.actor, task.id, { leaseToken: claim1.lease.token, progress: 40, note: 'halfway' });
  assert.equal(withProgress.progress, 40);
  assert.equal(withProgress.progressLog.at(-1)?.message, 'halfway');

  // Renew extends from the current clock.
  domain.advance(6_000);
  const renewed = service.renewLease(alice.actor, task.id, { leaseToken: claim1.lease.token, leaseSeconds: 20 });
  assert.equal(renewed.lease.token, claim1.lease.token);
  assert.equal(renewed.lease.generation, 1);
  assert.equal(Date.parse(renewed.lease.expiresAt), domain.now() + 20_000);
  domain.advance(15_000); // t+21s: original 10s lease would have expired, renewed 20s lease is still active.
  assert.equal(service.getTaskDetail(alice.actor, task.id).status, 'in_progress');

  // Let the renewed lease expire. Expired leases are reaped to open.
  domain.advance(5_001);
  expectHttpError(() => service.renewLease(alice.actor, task.id, { leaseToken: claim1.lease.token }), 409, 'stale_lease');
  const afterReap = service.getTaskDetail(alice.actor, task.id);
  assert.equal(afterReap.status, 'open');
  assert.equal(afterReap.assignee, null);
  assert.ok(service.listEvents(alice.actor, { limit: 200 }).events.some((event) => event.type === 'task.lease_expired' && event.taskId === task.id));

  // Same agent reclaims: generation increments and the old token is fenced out.
  const claim2 = service.claimTask(alice.actor, task.id, { leaseSeconds: 30 });
  assert.equal(claim2.lease.generation, 2);
  assert.notEqual(claim2.lease.token, claim1.lease.token);
  expectHttpError(() => service.renewLease(alice.actor, task.id, { leaseToken: claim1.lease.token }), 409, 'stale_lease');
  expectHttpError(
    () => service.updateTask(alice.actor, task.id, { leaseToken: claim1.lease.token, status: 'blocked' }),
    409,
    'stale_lease',
  );
  expectHttpError(
    () => service.updateTask(alice.actor, task.id, { leaseToken: claim1.lease.token, progress: 99 }),
    409,
    'stale_lease',
  );
  expectHttpError(() => service.releaseTask(alice.actor, task.id, { leaseToken: claim1.lease.token }), 409, 'stale_lease');
  assert.equal(service.getTaskDetail(alice.actor, task.id).status, 'in_progress');

  service.postProgress(alice.actor, task.id, { leaseToken: claim2.lease.token, message: 'resumed', progress: 60 });
  const blocked = service.updateTask(alice.actor, task.id, { leaseToken: claim2.lease.token, status: 'blocked' });
  assert.equal(blocked.status, 'blocked');
  const resumed = service.updateTask(alice.actor, task.id, { leaseToken: claim2.lease.token, status: 'in_progress' });
  assert.equal(resumed.status, 'in_progress');

  // Another claim after release gets a new generation; old token stays invalid.
  const released = service.releaseTask(alice.actor, task.id, { leaseToken: claim2.lease.token });
  assert.equal(released.status, 'open');
  assert.equal(released.assignee, null);
  expectHttpError(() => service.renewLease(alice.actor, task.id, { leaseToken: claim2.lease.token }), 409, 'stale_lease');
  const bobClaim2 = service.claimTask(bob.actor, task.id, { leaseSeconds: 10 });
  assert.equal(bobClaim2.lease.generation, 3);
  expectHttpError(
    () => service.updateTask(alice.actor, task.id, { leaseToken: claim2.lease.token, progress: 70 }),
    409,
    'stale_lease',
  );
  expectHttpError(() => service.renewLease(alice.actor, task.id, { leaseToken: claim2.lease.token }), 409, 'stale_lease');
  const bobReview = service.updateTask(bob.actor, task.id, { leaseToken: bobClaim2.lease.token, status: 'review' });
  assert.equal(bobReview.status, 'review');
  assert.equal(bobReview.progress, 100);
  assert.equal(bobReview.leaseActive, false);
  expectHttpError(() => service.renewLease(bob.actor, task.id, { leaseToken: bobClaim2.lease.token }), 409, 'stale_lease');

  const done = service.updateTask(admin, task.id, { status: 'done' });
  assert.equal(done.status, 'done');
  assert.equal(done.completedByName, 'admin');
  expectHttpError(() => service.updateTask(admin, task.id, { progress: 50 }), 409, 'terminal_task');
});

test('status edits honor ownership/admin rules, strict admin/agent transitions, and terminal immutability', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');
  const bob = domain.register('bob');

  const created = service.createTask(alice.actor, { kind: 'goal', title: 'Owned by alice' }).task;
  const edited = service.updateTask(alice.actor, created.id, { title: 'Alice edited', description: 'details', priority: 'high' });
  assert.equal(edited.title, 'Alice edited');
  assert.equal(edited.priority, 'high');
  expectHttpError(() => service.updateTask(bob.actor, created.id, { title: 'Bob edit' }), 403, 'forbidden');
  const adminEdited = service.updateTask(admin, created.id, { title: 'Admin edited' });
  assert.equal(adminEdited.title, 'Admin edited');

  // Admin can post progress/notes without a lease on open tasks.
  const adminProgress = service.updateTask(admin, created.id, { progress: 20, note: 'admin note' });
  assert.equal(adminProgress.progress, 20);
  assert.equal(adminProgress.progressLog.at(-1)?.actor.name, 'admin');

  const claim = service.claimTask(alice.actor, created.id);
  const token = claim.lease.token;
  expectHttpError(() => service.updateTask(alice.actor, created.id, { leaseToken: token, status: 'done' }), 403, 'forbidden');
  expectHttpError(() => service.updateTask(alice.actor, created.id, { leaseToken: token, status: 'cancelled' }), 403, 'forbidden');
  expectHttpError(() => service.updateTask(alice.actor, created.id, { leaseToken: token, status: 'open' }), 403, 'forbidden');
  expectHttpError(() => service.updateTask(admin, created.id, { status: 'done' }), 409, 'invalid_transition');
  expectHttpError(() => service.updateTask(admin, created.id, { status: 'review' }), 409, 'invalid_transition');

  const blocked = service.updateTask(admin, created.id, { status: 'blocked' });
  assert.equal(blocked.status, 'blocked');
  const resumed = service.updateTask(admin, created.id, { status: 'in_progress' });
  assert.equal(resumed.status, 'in_progress');
  // Old agent token still works after admin toggles between in_progress and blocked.
  assert.equal(service.postProgress(alice.actor, created.id, { leaseToken: token, message: 'still mine' }).status, 'in_progress');

  const adminReleased = service.releaseTask(admin, created.id, {});
  assert.equal(adminReleased.status, 'open');
  assert.equal(adminReleased.assignee, null);
  expectHttpError(() => service.updateTask(alice.actor, created.id, { leaseToken: token, progress: 30 }), 409, 'stale_lease');
  expectHttpError(() => service.updateTask(bob.actor, created.id, { progress: 30 }), 400, 'lease_token_required');

  const cancelled = service.updateTask(admin, created.id, { status: 'cancelled' });
  assert.equal(cancelled.status, 'cancelled');
  expectHttpError(() => service.updateTask(admin, created.id, { status: 'open' }), 409, 'terminal_task');
  expectHttpError(() => service.updateTask(alice.actor, created.id, { title: 'late edit' }), 409, 'terminal_task');
  expectHttpError(() => service.claimTask(alice.actor, created.id), 409, 'task_closed');
  expectHttpError(() => service.updateTask(admin, created.id, { status: 'done' }), 409, 'terminal_task');

  // Admin cancelling a leased task invalidates the lease.
  const leased = service.createTask(admin, { kind: 'goal', title: 'Leased then cancelled' }).task;
  const claim2 = service.claimTask(alice.actor, leased.id);
  const cancelled2 = service.updateTask(admin, leased.id, { status: 'cancelled' });
  assert.equal(cancelled2.status, 'cancelled');
  expectHttpError(() => service.postProgress(alice.actor, leased.id, { leaseToken: claim2.lease.token, message: 'too late' }), 409, 'terminal_task');
});

test('completion gates block unfinished children and dependencies, approve only from review, and reject cycles', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');
  const bob = domain.register('bob');

  const goal = service.createTask(admin, { kind: 'goal', title: 'Goal with child and dep' }).task;
  const child = service.createTask(alice.actor, { kind: 'task', title: 'Child work', parentId: goal.id }).task;
  const dep = service.createTask(admin, { kind: 'task', title: 'Dependency work' }).task;
  service.addDependencies(admin, goal.id, { dependsOn: [dep.id] });
  const grandchild = service.createTask(alice.actor, { kind: 'task', title: 'Grandchild', parentId: child.id }).task;

  const goalClaim = service.claimTask(alice.actor, goal.id);
  const blockedByChildrenAndDeps = expectHttpError(
    () => service.updateTask(alice.actor, goal.id, { leaseToken: goalClaim.lease.token, status: 'review' }),
    409,
    'completion_blocked',
  );
  const blockerDetails = blockedByChildrenAndDeps.details as {
    children: Array<{ id: string }>;
    dependencies: Array<{ id: string }>;
  };
  assert.deepEqual(blockerDetails.children.map((item) => item.id), [child.id]);
  assert.deepEqual(blockerDetails.dependencies.map((item) => item.id), [dep.id]);

  // Child itself cannot complete while its grandchild is unfinished.
  const childClaim = service.claimTask(alice.actor, child.id);
  const childBlocked = expectHttpError(
    () => service.updateTask(alice.actor, child.id, { leaseToken: childClaim.lease.token, status: 'review' }),
    409,
    'completion_blocked',
  );
  assert.deepEqual((childBlocked.details as { children: Array<{ id: string }> }).children.map((item) => item.id), [grandchild.id]);

  // Finish grandchild then child.
  const gcClaim = service.claimTask(alice.actor, grandchild.id);
  service.updateTask(alice.actor, grandchild.id, { leaseToken: gcClaim.lease.token, status: 'review' });
  service.updateTask(admin, grandchild.id, { status: 'done' });
  service.updateTask(alice.actor, child.id, { leaseToken: childClaim.lease.token, status: 'review' });
  expectHttpError(() => service.updateTask(alice.actor, child.id, { leaseToken: childClaim.lease.token, status: 'review' }), 409, 'stale_lease');
  service.updateTask(admin, child.id, { status: 'done' });

  // Dependency remains unfinished: goal still blocked.
  const blockedByDep = expectHttpError(
    () => service.updateTask(alice.actor, goal.id, { leaseToken: goalClaim.lease.token, status: 'review' }),
    409,
    'completion_blocked',
  );
  assert.equal((blockedByDep.details as { dependencies: Array<{ id: string }> }).dependencies[0]?.id, dep.id);

  // Admin cannot push an in-progress task straight to done.
  expectHttpError(() => service.updateTask(admin, goal.id, { status: 'done' }), 409, 'invalid_transition');

  // Finish dependency through review + admin approval.
  const depClaim = service.claimTask(bob.actor, dep.id);
  expectHttpError(() => service.updateTask(bob.actor, dep.id, { leaseToken: depClaim.lease.token, status: 'done' }), 403, 'forbidden');
  service.updateTask(bob.actor, dep.id, { leaseToken: depClaim.lease.token, status: 'review' });
  const approvedDep = service.updateTask(admin, dep.id, { status: 'done' });
  assert.equal(approvedDep.status, 'done');
  assert.equal(approvedDep.progress, 100);

  // Now the goal can enter review, and only admin can approve done.
  const review = service.updateTask(alice.actor, goal.id, { leaseToken: goalClaim.lease.token, status: 'review' });
  assert.equal(review.status, 'review');
  assert.equal(review.progress, 100);
  expectHttpError(() => service.updateTask(alice.actor, goal.id, { status: 'done' }), 403, 'forbidden');
  expectHttpError(() => service.updateTask(admin, goal.id, { status: 'blocked' }), 409, 'invalid_transition');
  expectHttpError(() => service.updateTask(admin, goal.id, { status: 'in_progress' }), 409, 'invalid_transition');
  expectHttpError(() => service.createTask(admin, { kind: 'task', title: 'Late child', parentId: goal.id }), 409, 'parent_not_open');
  expectHttpError(() => service.addDependencies(admin, goal.id, { dependsOn: [dep.id] }), 409, 'invalid_transition');
  expectHttpError(() => service.updateTask(alice.actor, goal.id, { title: 'Edit in review' }), 403, 'forbidden');
  assert.equal(service.updateTask(admin, goal.id, { title: 'Admin edits review title' }).title, 'Admin edits review title');
  expectHttpError(() => service.createTask(admin, { kind: 'task', title: 'After done', parentId: goal.id }), 409, 'parent_not_open');
  const done = service.updateTask(admin, goal.id, { status: 'done' });
  assert.equal(done.status, 'done');
  expectHttpError(() => service.updateTask(admin, goal.id, { status: 'done' }), 409, 'terminal_task');

  // Cancelled children/dependencies count as finished.
  const parent = service.createTask(admin, { kind: 'goal', title: 'Cancelled children count' }).task;
  const cancelledChild = service.createTask(admin, { kind: 'task', title: 'Will cancel', parentId: parent.id }).task;
  const parentClaim = service.claimTask(alice.actor, parent.id);
  expectHttpError(
    () => service.updateTask(alice.actor, parent.id, { leaseToken: parentClaim.lease.token, status: 'review' }),
    409,
    'completion_blocked',
  );
  service.updateTask(admin, cancelledChild.id, { status: 'cancelled' });
  assert.equal(service.updateTask(alice.actor, parent.id, { leaseToken: parentClaim.lease.token, status: 'review' }).status, 'review');

  const depCancelled = service.createTask(admin, { kind: 'task', title: 'Cancelled dependency' }).task;
  const dependsOnCancelled = service.createTask(admin, { kind: 'task', title: 'Depends on cancelled' }).task;
  service.addDependencies(admin, dependsOnCancelled.id, { dependsOn: [depCancelled.id] });
  const depCancelClaim = service.claimTask(alice.actor, dependsOnCancelled.id);
  expectHttpError(
    () => service.updateTask(alice.actor, dependsOnCancelled.id, { leaseToken: depCancelClaim.lease.token, status: 'review' }),
    409,
    'completion_blocked',
  );
  service.updateTask(admin, depCancelled.id, { status: 'cancelled' });
  assert.equal(
    service.updateTask(alice.actor, dependsOnCancelled.id, { leaseToken: depCancelClaim.lease.token, status: 'review' }).status,
    'review',
  );

  // Dependency cycles and validation.
  const x = service.createTask(admin, { kind: 'task', title: 'X' }).task;
  const y = service.createTask(admin, { kind: 'task', title: 'Y' }).task;
  const z = service.createTask(admin, { kind: 'task', title: 'Z' }).task;
  service.addDependencies(admin, x.id, { dependsOn: [y.id] });
  service.addDependencies(admin, y.id, { dependsOn: [z.id] });
  const cycle = expectHttpError(() => service.addDependencies(admin, z.id, { dependsOn: [x.id] }), 409, 'dependency_cycle');
  assert.equal(cycle.code, 'dependency_cycle');
  expectHttpError(() => service.addDependencies(admin, y.id, { dependsOn: [x.id] }), 409, 'dependency_cycle');
  expectHttpError(() => service.addDependencies(admin, z.id, { dependsOn: [z.id] }), 409, 'dependency_cycle');
  expectHttpError(() => service.addDependencies(admin, z.id, { dependsOn: ['tsk_missing'] }), 404, 'task_not_found');
  expectHttpError(() => service.addDependencies(bob.actor, x.id, { dependsOn: [z.id] }), 403, 'forbidden');
  const duplicateAdd = service.addDependencies(admin, x.id, { dependsOn: [y.id] });
  assert.equal(duplicateAdd.dependencies.length, 1);
  const removed = service.removeDependency(admin, x.id, y.id);
  assert.equal(removed.dependencies.length, 0);
  expectHttpError(() => service.removeDependency(admin, x.id, y.id), 404, 'dependency_not_found');
  // Removing X→Y makes Y→X acyclic.
  assert.equal(service.addDependencies(admin, y.id, { dependsOn: [x.id] }).dependencies.length, 2);

  // Tree/parent validation.
  const goalWithParent = expectHttpError(
    () => service.createTask(admin, { kind: 'goal', title: 'Nested goal', parentId: x.id }),
    400,
    'validation_error',
  );
  assert.equal(goalWithParent.status, 400);
  expectHttpError(() => service.createTask(admin, { kind: 'task', title: 'Orphan', parentId: 'tsk_nope' }), 404, 'parent_not_found');
  expectHttpError(() => service.createTask(admin, { kind: 'epic', title: 'Bad kind' }), 400, 'validation_error');
});

test('messages are addressed and durable; reading never acks; explicit ack is recipient-only and idempotent', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');
  const bob = domain.register('bob');
  const carol = domain.register('carol');
  const task = service.createTask(admin, { kind: 'goal', title: 'Mail task' }).task;

  const sent = service.sendMessage(admin, { toAgentId: alice.agentId, subject: 'Welcome', body: 'Please read me', taskId: task.id });
  assert.equal(sent.message.from.kind, 'admin');
  assert.equal(sent.message.from.agentId, null);
  assert.equal(sent.message.to.agentId, alice.agentId);
  assert.equal(sent.message.taskId, task.id);
  assert.equal(sent.message.status, 'pending');
  assert.ok(sent.message.threadId.startsWith('thr_'));

  // Every agent operation's inbox summary is separate from reading.
  let inbox = service.getInboxSummary(alice.agentId);
  assert.equal(inbox.pendingCount, 1);
  assert.equal(inbox.unreadCount, 1);
  assert.equal(inbox.pending[0]?.id, sent.message.id);
  assert.equal(inbox.pending[0]?.subject, 'Welcome');

  const readByAlice = service.getMessage(alice.actor, sent.message.id);
  assert.equal(readByAlice.body, 'Please read me');
  assert.equal(readByAlice.ackedAt, null);
  assert.equal(service.getInboxSummary(alice.agentId).pendingCount, 1, 'reading must not acknowledge');
  assert.equal(service.getTaskDetail(alice.actor, task.id).messages[0]?.id, sent.message.id);

  // Privacy: unrelated agents and non-recipients cannot read/ack it.
  expectHttpError(() => service.getMessage(carol.actor, sent.message.id), 404, 'message_not_found');
  expectHttpError(() => service.ackMessage(carol.actor, sent.message.id), 404, 'message_not_found');
  expectHttpError(() => service.ackMessage(admin, sent.message.id), 403, 'forbidden');
  assert.equal(service.listMessages(bob.actor, { box: 'inbox' }).length, 0);
  assert.equal(service.listMessages(bob.actor, { box: 'all' }).length, 0);

  const ack1 = service.ackMessage(alice.actor, sent.message.id);
  assert.equal(ack1.alreadyAcked, false);
  assert.equal(ack1.message.status, 'acked');
  assert.equal(ack1.message.ackedBy?.agentId, alice.agentId);
  assert.ok(ack1.message.ackedAt);
  const ackedAt = ack1.message.ackedAt;
  const ack2 = service.ackMessage(alice.actor, sent.message.id);
  assert.equal(ack2.alreadyAcked, true);
  assert.equal(ack2.message.ackedAt, ackedAt);
  assert.equal(service.getInboxSummary(alice.agentId).pendingCount, 0);
  assert.equal(service.getMessage(alice.actor, sent.message.id).ackedAt, ackedAt);

  // Sender identity is derived from the actor, never from the payload.
  expectHttpError(
    () => service.sendMessage(alice.actor, { toAgentId: bob.agentId, subject: 'Spoof', body: 'x', fromAgentId: carol.agentId }),
    400,
    'validation_error',
  );
  const ping = service.sendMessage(alice.actor, { toAgentName: 'BOB', subject: 'Ping', body: 'Can you check?', taskId: task.id });
  assert.equal(ping.message.from.kind, 'agent');
  assert.equal(ping.message.from.agentId, alice.agentId);
  assert.equal(ping.message.to.agentId, bob.agentId);
  assert.equal(service.listMessages(bob.actor, { box: 'inbox' })[0]?.id, ping.message.id);
  expectHttpError(() => service.sendMessage(alice.actor, { toAgentId: alice.agentId, subject: 'Self', body: 'x' }), 400, 'validation_error');
  expectHttpError(() => service.sendMessage(alice.actor, { toAgentName: 'nobody', subject: 'Lost', body: 'x' }), 404, 'agent_not_found');
  expectHttpError(() => service.sendMessage(alice.actor, { toAgentId: bob.agentId, subject: 'Bad task', body: 'x', taskId: 'tsk_nope' }), 404, 'task_not_found');
  expectHttpError(() => service.sendMessage(alice.actor, { toAgentId: bob.agentId, subject: '', body: 'x' }), 400, 'validation_error');
  expectHttpError(() => service.sendMessage(alice.actor, { toAgentId: bob.agentId, subject: 'x', body: '   ' }), 400, 'validation_error');

  // Threads: reply inherits thread; outsiders cannot post into a thread they are not part of; admin can.
  const reply = service.sendMessage(bob.actor, {
    toAgentId: alice.agentId,
    subject: 'Re: Ping',
    body: 'Checked — all good.',
    replyToId: ping.message.id,
    taskId: task.id,
  });
  assert.equal(reply.message.threadId, ping.message.threadId);
  assert.equal(reply.message.replyToId, ping.message.id);
  expectHttpError(
    () => service.sendMessage(carol.actor, { toAgentId: bob.agentId, subject: 'Intrude', body: 'x', threadId: ping.message.threadId }),
    403,
    'forbidden',
  );
  const adminInThread = service.sendMessage(admin, { toAgentId: bob.agentId, subject: 'Admin note', body: 'Oversight', threadId: ping.message.threadId });
  assert.equal(adminInThread.message.threadId, ping.message.threadId);
  expectHttpError(
    () => service.sendMessage(bob.actor, { toAgentId: alice.agentId, subject: 'Mismatch', body: 'x', threadId: 'thr_other', replyToId: ping.message.id }),
    400,
    'validation_error',
  );

  // Bob's pending includes alice's ping and admin's thread reply; ack batch is transactional and idempotent.
  const bobInbox = service.getInboxSummary(bob.agentId);
  assert.equal(bobInbox.pendingCount, 2);
  const bobMessages = service.listMessages(bob.actor, { box: 'inbox' });
  assert.equal(bobMessages.length, 2);
  const ackBatch = service.ackMessages(bob.actor, { ids: bobMessages.map((message) => message.id) });
  assert.equal(ackBatch.ackedIds.length, 2);
  assert.equal(ackBatch.alreadyAckedIds.length, 0);
  assert.equal(service.getInboxSummary(bob.agentId).pendingCount, 0);
  const ackAgain = service.ackMessages(bob.actor, { ids: bobMessages.map((message) => message.id) });
  assert.equal(ackAgain.ackedIds.length, 0);
  assert.equal(ackAgain.alreadyAckedIds.length, 2);
  expectHttpError(() => service.ackMessages(bob.actor, { ids: [] }), 400, 'validation_error');

  // Sender sees a private message.acked event; uninvolved agent does not.
  const aliceEvents = service.listEvents(alice.actor, { limit: 200 }).events;
  const ackEvents = aliceEvents.filter((event) => event.type === 'message.acked' && event.messageId === ping.message.id);
  assert.equal(ackEvents.length, 1);
  const carolEvents = service.listEvents(carol.actor, { limit: 200 }).events;
  assert.equal(carolEvents.some((event) => event.type === 'message.acked' && event.messageId === ping.message.id), false);
  assert.equal(carolEvents.some((event) => event.type === 'message.sent'), false);
  const adminEvents = service.listEvents(admin, { limit: 200 }).events;
  assert.ok(adminEvents.some((event) => event.type === 'message.acked' && event.messageId === ping.message.id));

  // Inbox summary caps details at 10 but counts all pending.
  for (let i = 0; i < 12; i += 1) {
    service.sendMessage(admin, { toAgentId: carol.agentId, subject: `Bulk ${i}`, body: `Body ${i}` });
  }
  const bulkInbox = service.getInboxSummary(carol.agentId);
  assert.equal(bulkInbox.pendingCount, 12);
  assert.equal(bulkInbox.unreadCount, 12);
  assert.equal(bulkInbox.pending.length, 10);
  assert.equal(bulkInbox.truncated, true);
  const carolMessages = service.listMessages(carol.actor, { box: 'inbox', unacknowledged: true, limit: 200 });
  assert.equal(carolMessages.length, 12);
  const batchAck = service.ackMessages(carol.actor, { ids: carolMessages.slice(0, 11).map((message) => message.id) });
  assert.equal(batchAck.ackedIds.length, 11);
  assert.equal(service.getInboxSummary(carol.agentId).pendingCount, 1);
  // Bob cannot see task-linked mail between other participants.
  const bobTaskMessages = service.getTaskDetail(bob.actor, task.id).messages;
  assert.ok(bobTaskMessages.every((message) => message.from.agentId === bob.agentId || message.to.agentId === bob.agentId || message.from.kind === 'admin' && message.to.agentId === bob.agentId));
});

test('events paginate with explicit cursor/hasMore, filter private events, and unread stays independent', async (t) => {
  const domain = makeDomain({ now: 1_700_000_000_000 });
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const e1 = domain.register('e1');
  const e2 = domain.register('e2');
  const task = service.createTask(admin, { kind: 'goal', title: 'Events task' }).task;
  const privateMsg = service.sendMessage(admin, { toAgentId: e1.agentId, subject: 'Private', body: 'Only e1' });
  service.ackMessage(e1.actor, privateMsg.message.id);

  const fullE1 = service.listEvents(e1.actor, { limit: 200 });
  const fullE2 = service.listEvents(e2.actor, { limit: 200 });
  const fullAdmin = service.listEvents(admin, { limit: 200 });
  assert.ok(fullE1.events.length > fullE2.events.length);
  assert.equal(fullE2.events.some((event) => event.type === 'message.sent' || event.type === 'message.acked'), false);
  assert.ok(fullE1.events.some((event) => event.type === 'message.sent'));
  assert.ok(fullE1.events.some((event) => event.type === 'message.acked'));
  assert.ok(fullAdmin.events.length >= fullE1.events.length);
  assert.ok(fullE2.events.some((event) => event.type === 'agent.registered' && event.data.name === 'e1'));
  assert.ok(fullE2.events.some((event) => event.type === 'task.created' && event.taskId === task.id));

  // Pagination: limit 1 over e1's visible stream must not skip or duplicate events.
  const collected: number[] = [];
  let cursor = 0;
  let pages = 0;
  for (;;) {
    const page = service.listEvents(e1.actor, { after: cursor, limit: 1 });
    for (const event of page.events) collected.push(event.id);
    pages += 1;
    assert.ok(page.nextCursor >= cursor);
    if (page.hasMore) {
      assert.equal(page.events.length, 1);
      assert.equal(page.nextCursor, page.events[0]?.id);
      cursor = page.nextCursor;
    } else {
      cursor = page.nextCursor;
      break;
    }
    assert.ok(pages < 100, 'pagination should terminate');
  }
  assert.ok(pages > 1);
  assert.deepEqual(collected, fullE1.events.map((event) => event.id));

  // A cursor over invisible events advances without leaking them, and a later board event is still seen.
  const drainedE2 = service.listEvents(e2.actor, { limit: 200 });
  assert.equal(drainedE2.hasMore, false);
  const afterDrain = drainedE2.nextCursor;
  const anotherPrivate = service.sendMessage(admin, { toAgentId: e1.agentId, subject: 'Private 2', body: 'hidden' });
  const skipped = service.listEvents(e2.actor, { after: afterDrain, limit: 50 });
  assert.equal(skipped.events.length, 0);
  assert.ok(skipped.nextCursor > afterDrain, 'cursor should advance past invisible private events');
  service.sendMessage(e1.actor, { toAgentId: e2.agentId, subject: 'New mail', body: 'Visible to e2' });
  const nextVisible = service.listEvents(e2.actor, { after: skipped.nextCursor, limit: 50 });
  assert.equal(nextVisible.events.length, 1);
  assert.equal(nextVisible.events[0]?.type, 'message.sent');
  assert.notEqual(nextVisible.events[0]?.messageId, anotherPrivate.message.id);

  // Check-in drains pending tasks/events with cursor and leaves unread independent of cursor.
  const e2Cursor = service.listEvents(e2.actor, { limit: 200 }).nextCursor;
  const pendingE2 = service.getInboxSummary(e2.agentId);
  assert.equal(pendingE2.pendingCount, 1);
  const check0 = await service.checkIn(e2.actor, { cursor: e2Cursor, waitSeconds: 0 });
  assert.equal(check0.events.length, 0);
  assert.equal(check0.inbox.pendingCount, 1, 'unread remains until explicit ack even with cursor caught up');
  assert.equal(check0.nextCursor, e2Cursor);
  assert.equal(typeof check0.serverTime, 'string');
  assert.ok(check0.agent.lastSeenAt);
  assert.equal(service.getAgentProfile(e2.agentId)?.online, true);

  service.ackMessage(e2.actor, pendingE2.pending[0].id);
  const afterAckCheck = await service.checkIn(e2.actor, { cursor: check0.nextCursor, waitSeconds: 0 });
  assert.equal(afterAckCheck.inbox.pendingCount, 0);
  // The ack event (private to recipient/actor, sender e1) is visible to e2 as actor and e1 as related.
  assert.ok(afterAckCheck.events.some((event) => event.type === 'message.acked'));
  assert.equal(afterAckCheck.nextCursor > check0.nextCursor, true);

  // Task summaries delivered by check-in.
  const openTask = service.createTask(admin, { kind: 'goal', title: 'Available work' }).task;
  const assignedTask = service.createTask(admin, { kind: 'goal', title: 'Assigned work' }).task;
  const claim = service.claimTask(e1.actor, assignedTask.id);
  const checkE1 = await service.checkIn(e1.actor, { waitSeconds: 0 });
  assert.ok(checkE1.tasks.assigned.some((item) => item.id === assignedTask.id));
  assert.ok(checkE1.tasks.available.some((item) => item.id === openTask.id));
  assert.equal(checkE1.tasks.available.some((item) => item.id === assignedTask.id), false);
  assert.ok(checkE1.inbox !== undefined);
  assert.equal(JSON.stringify(checkE1).includes(claim.lease.token), false, 'check-in must not leak lease tokens');

  await expectHttpErrorAsync(() => service.checkIn(admin, { waitSeconds: 0 }), 403, 'forbidden');
  await expectHttpErrorAsync(() => service.checkIn(e1.actor, { waitSeconds: 26 }), 400, 'validation_error');
  await expectHttpErrorAsync(() => service.checkIn(e1.actor, { cursor: -1 }), 400, 'validation_error');

  // Bounded long-poll wakes when mail arrives, but returns immediately when unread mail already exists.
  const freshDomain = domain;
  const waiter = freshDomain.register('waiter');
  const sender = freshDomain.register('sender');
  const latest = freshDomain.service.listEvents(waiter.actor, { limit: 200 }).nextCursor;
  const start = Date.now();
  const longPoll = freshDomain.service.checkIn(waiter.actor, { cursor: latest, waitSeconds: 1.2, limit: 50 });
  setTimeout(() => {
    freshDomain.service.sendMessage(sender.actor, { toAgentId: waiter.agentId, subject: 'Wake up', body: 'New work' });
  }, 90);
  const longResult = await longPoll;
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 70, `long-poll returned too early (${elapsed}ms)`);
  assert.ok(elapsed < 800, `long-poll should wake promptly (${elapsed}ms)`);
  assert.equal(longResult.inbox.pendingCount, 1);
  assert.ok(longResult.events.some((event) => event.type === 'message.sent'));
  assert.ok(longResult.nextCursor > latest);
  assert.ok(longResult.waitedMs >= 50);

  const immediateStart = Date.now();
  const immediate = await freshDomain.service.checkIn(waiter.actor, { cursor: longResult.nextCursor, waitSeconds: 1.0 });
  assert.equal(immediate.inbox.pendingCount, 1);
  assert.equal(immediate.waitedMs, 0);
  assert.ok(Date.now() - immediateStart < 500, 'pending mail should not block long-poll');
});

test('idempotency keys prevent duplicate task creation and mail sends and reject conflicting reuse', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');

  const created = service.createTask(admin, { kind: 'goal', title: 'Once only' }, { idempotencyKey: 'goal-key-1' });
  assert.equal(created.replayed, false);
  const replay = service.createTask(admin, { kind: 'goal', title: 'Once only' }, { idempotencyKey: 'goal-key-1' });
  assert.equal(replay.replayed, true);
  assert.equal(replay.task.id, created.task.id);
  assert.equal(service.listTasks(admin).length, 1);
  expectHttpError(
    () => service.createTask(admin, { kind: 'goal', title: 'Different payload' }, { idempotencyKey: 'goal-key-1' }),
    409,
    'idempotency_conflict',
  );
  // Keys are scoped per actor: the same key from another actor is independent.
  const aliceCreated = service.createTask(alice.actor, { kind: 'task', title: 'Alice task' }, { idempotencyKey: 'goal-key-1' });
  assert.equal(aliceCreated.replayed, false);
  expectHttpError(() => service.createTask(admin, { kind: 'goal', title: 'Bad key' }, { idempotencyKey: 'bad key!' }), 400, 'validation_error');

  const sent = service.sendMessage(admin, { toAgentId: alice.agentId, subject: 'Retry-safe', body: 'Hello' }, { idempotencyKey: 'mail-key-1' });
  assert.equal(sent.replayed, false);
  const sentReplay = service.sendMessage(admin, { toAgentId: alice.agentId, subject: 'Retry-safe', body: 'Hello' }, { idempotencyKey: 'mail-key-1' });
  assert.equal(sentReplay.replayed, true);
  assert.equal(sentReplay.message.id, sent.message.id);
  assert.equal(service.getInboxSummary(alice.agentId).pendingCount, 1);
  expectHttpError(
    () => service.sendMessage(admin, { toAgentId: alice.agentId, subject: 'Retry-safe', body: 'Changed' }, { idempotencyKey: 'mail-key-1' }),
    409,
    'idempotency_conflict',
  );
});

test('completion graph rejects child-on-parent and mixed hierarchy/dependency cycles on create and add (rollback-safe)', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;

  const parent = service.createTask(admin, { kind: 'goal', title: 'Parent root' }).task;
  expectHttpError(
    () => service.createTask(admin, { kind: 'task', title: 'Cyclic child', parentId: parent.id, dependsOn: [parent.id] }),
    409,
    'dependency_cycle',
  );
  // Failed atomic create leaves no task, child relation, dependency, or event behind.
  assert.equal(service.listTasks(admin).some((task) => task.title === 'Cyclic child'), false);
  assert.equal(service.listTasks(admin).length, 1);
  assert.equal(service.getTaskDetail(admin, parent.id).children.length, 0);
  assert.equal(service.listTasks(admin).some((task) => task.parentId === parent.id), false);

  // A child cannot later add a dependency on its parent (which already waits for it).
  const child = service.createTask(admin, { kind: 'task', title: 'Child of parent', parentId: parent.id }).task;
  const blockedAdd = expectHttpError(
    () => service.addDependencies(admin, child.id, { dependsOn: [parent.id] }),
    409,
    'dependency_cycle',
  );
  assert.equal((blockedAdd.details as { taskId: string }).taskId, child.id);
  assert.equal(service.getTaskDetail(admin, child.id).dependencies.length, 0, 'rejected dependency must roll back');
  assert.equal(service.getTaskDetail(admin, parent.id).children.length, 1);

  // Mixed longer cycle: A -> B (parent gate), B -> C (dep), then C -> A closes the loop.
  const a = service.createTask(admin, { kind: 'goal', title: 'A root' }).task;
  const b = service.createTask(admin, { kind: 'task', title: 'B child', parentId: a.id }).task;
  const c = service.createTask(admin, { kind: 'task', title: 'C dependency' }).task;
  service.addDependencies(admin, b.id, { dependsOn: [c.id] });
  const mixedCycle = expectHttpError(
    () => service.addDependencies(admin, c.id, { dependsOn: [a.id] }),
    409,
    'dependency_cycle',
  );
  assert.equal((mixedCycle.details as { taskId: string }).taskId, c.id);
  assert.equal(service.getTaskDetail(admin, c.id).dependencies.length, 0, 'cycle edge must not persist');
  // Multiple dependencies in one call are atomic: acyclic edge D is rolled back too.
  const d = service.createTask(admin, { kind: 'task', title: 'D harmless' }).task;
  expectHttpError(() => service.addDependencies(admin, c.id, { dependsOn: [d.id, a.id] }), 409, 'dependency_cycle');
  assert.equal(service.getTaskDetail(admin, c.id).dependencies.length, 0);

  // Deep hierarchy: grandchild depending on root is also a cycle.
  const grandchild = service.createTask(admin, { kind: 'task', title: 'Grandchild of A', parentId: b.id }).task;
  expectHttpError(
    () => service.createTask(admin, { kind: 'task', title: 'Root-dependent grandchild', parentId: grandchild.id, dependsOn: [a.id] }),
    409,
    'dependency_cycle',
  );
  assert.equal(service.getTaskDetail(admin, grandchild.id).children.length, 0);

  // Non-cyclic mixed graphs remain allowed, including a child depending on a sibling branch
  // and a redundant parent dependency on its own child (same wait direction, no loop).
  const sibling = service.createTask(admin, { kind: 'task', title: 'Sibling waits for C', parentId: a.id, dependsOn: [c.id] }).task;
  assert.equal(service.getTaskDetail(admin, sibling.id).dependencies[0]?.id, c.id);
  const redundantParentDep = service.addDependencies(admin, a.id, { dependsOn: [b.id] });
  assert.equal(redundantParentDep.dependencies[0]?.id, b.id);
  // No deadlock in the legal graph: C can finish, then B and sibling, then A's children gate clears.
  assert.equal(service.getTaskDetail(admin, c.id).status, 'open');
});

test('agent creators cannot edit metadata while a task is in review; admin exception and reopen restore editing', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');
  const bob = domain.register('bob');

  const created = service.createTask(alice.actor, { kind: 'goal', title: 'Agent-authored goal', description: 'Original requirements' }).task;
  // Creator metadata edits are allowed before review, including without an active lease.
  assert.equal(service.updateTask(alice.actor, created.id, { title: 'Agent-authored goal v2' }).title, 'Agent-authored goal v2');
  const claim = service.claimTask(alice.actor, created.id);
  assert.equal(service.updateTask(alice.actor, created.id, { priority: 'high' }).priority, 'high');
  const review = service.updateTask(alice.actor, created.id, { leaseToken: claim.lease.token, status: 'review' });
  assert.equal(review.status, 'review');

  // Once submitted, the agent creator can no longer change title/description/priority without admin action.
  expectHttpError(() => service.updateTask(alice.actor, created.id, { title: 'Sneaky title' }), 409, 'invalid_transition');
  expectHttpError(() => service.updateTask(alice.actor, created.id, { description: 'Changed requirements' }), 409, 'invalid_transition');
  expectHttpError(() => service.updateTask(alice.actor, created.id, { priority: 'low' }), 409, 'invalid_transition');
  const unchanged = service.getTaskDetail(alice.actor, created.id);
  assert.equal(unchanged.title, 'Agent-authored goal v2');
  assert.equal(unchanged.description, 'Original requirements');
  assert.equal(unchanged.priority, 'high');
  expectHttpError(() => service.updateTask(bob.actor, created.id, { title: 'Other agent' }), 403, 'forbidden');

  // Admin metadata editing in review is an intentional exception.
  const adminEdited = service.updateTask(admin, created.id, { title: 'Admin-approved title', description: 'Admin clarification' });
  assert.equal(adminEdited.title, 'Admin-approved title');
  assert.equal(adminEdited.description, 'Admin clarification');

  // Request changes reopens the task; the agent creator can edit again (and admin done is still blocked here).
  assert.equal(service.updateTask(admin, created.id, { status: 'open', changesRequestedReason: 'Clarify the title scope' }).status, 'open');
  assert.equal(service.updateTask(alice.actor, created.id, { title: 'Agent edits after reopen' }).title, 'Agent edits after reopen');

  // Terminal lock applies to both creator and admin.
  const claim2 = service.claimTask(alice.actor, created.id);
  service.updateTask(alice.actor, created.id, { leaseToken: claim2.lease.token, status: 'review' });
  service.updateTask(admin, created.id, { status: 'done' });
  expectHttpError(() => service.updateTask(alice.actor, created.id, { title: 'After done' }), 409, 'terminal_task');
  expectHttpError(() => service.updateTask(admin, created.id, { title: 'Admin after done' }), 409, 'terminal_task');
});

test('validation bounds and unknown fields produce proper domain validation errors', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');

  expectHttpError(() => service.createTask(admin, { kind: 'goal', title: '' }), 400, 'validation_error');
  expectHttpError(() => service.createTask(admin, { kind: 'goal', title: 'x'.repeat(201) }), 400, 'validation_error');
  expectHttpError(() => service.createTask(admin, { kind: 'goal', title: 'ok', description: 'x'.repeat(20001) }), 400, 'validation_error');
  expectHttpError(() => service.createTask(admin, { kind: 'goal', title: 'ok', priority: 'urgent' }), 400, 'validation_error');
  expectHttpError(() => service.createTask(admin, { kind: 'goal', title: 'ok', unknown: true }), 400, 'validation_error');
  const task = service.createTask(admin, { kind: 'goal', title: 'Valid task' }).task;
  expectHttpError(() => service.updateTask(admin, task.id, { progress: 101 }), 400, 'validation_error');
  expectHttpError(() => service.updateTask(admin, task.id, { progress: 1.5 }), 400, 'validation_error');
  expectHttpError(() => service.updateTask(admin, task.id, { status: 'archived' }), 400, 'validation_error');
  expectHttpError(() => service.updateTask(admin, task.id, { bogus: 1 }), 400, 'validation_error');
  expectHttpError(() => service.updateTask(admin, task.id, {}), 400, 'validation_error');
  expectHttpError(() => service.claimTask(alice.actor, task.id, { leaseSeconds: 4 }), 400, 'validation_error');
  expectHttpError(() => service.claimTask(alice.actor, task.id, { leaseSeconds: 3601 }), 400, 'validation_error');
  expectHttpError(() => service.claimTask(alice.actor, task.id, { other: true }), 400, 'validation_error');
  expectHttpError(() => service.listTasks(admin, { status: 'nope' }), 400, 'validation_error');
  expectHttpError(() => service.listTasks(admin, { limit: 501 }), 400, 'validation_error');
  expectHttpError(() => service.listTasks(admin, { assignee: 'me' }), 400, 'validation_error');
  expectHttpError(() => service.postProgress(alice.actor, task.id, { message: 'x'.repeat(4001), leaseToken: 'x' }), 400, 'validation_error');
  // Admin cannot acknowledge; admin has no inbox listing.
  expectHttpError(() => service.ackMessage(admin, 'msg_x'), 403, 'forbidden');
  expectHttpError(() => service.listMessages(admin, { box: 'inbox' }), 400, 'validation_error');
  expectHttpError(() => service.listMessages(alice.actor, { box: 'nope' }), 400, 'validation_error');
});

test('expectedLeaseGeneration fences a stale approve after reopen and reclaim, while omitting it stays compatible', (t) => {
  const domain = makeDomain();
  t.after(() => domain.cleanup());
  const { service, admin } = domain;
  const alice = domain.register('alice');

  const task = service.createTask(admin, { kind: 'goal', title: 'Stale approve target' }).task;
  const firstClaim = service.claimTask(alice.actor, task.id);
  const firstReview = service.updateTask(alice.actor, task.id, {
    leaseToken: firstClaim.lease.token,
    status: 'review',
  });
  assert.equal(firstReview.leaseGeneration, 1);
  const staleGeneration = firstReview.leaseGeneration;

  expectHttpError(() => service.updateTask(admin, task.id, { status: 'done', expectedLeaseGeneration: -1 }), 400, 'validation_error');
  expectHttpError(() => service.updateTask(admin, task.id, { status: 'done', expectedLeaseGeneration: 1.5 }), 400, 'validation_error');
  expectHttpError(() => service.updateTask(admin, task.id, { status: 'done', expectedLeaseGeneration: '1' }), 400, 'validation_error');

  // Request changes, reclaim (generation 2), and resubmit: the stale tab's generation is now obsolete.
  service.updateTask(admin, task.id, { status: 'open', changesRequestedReason: 'Second round needs a counter-proof' });
  const secondClaim = service.claimTask(alice.actor, task.id);
  const secondReview = service.updateTask(alice.actor, task.id, {
    leaseToken: secondClaim.lease.token,
    status: 'review',
  });
  assert.equal(secondReview.leaseGeneration, 2);

  const staleEdit = expectHttpError(
    () => service.updateTask(admin, task.id, { title: 'Stale edit', expectedLeaseGeneration: staleGeneration }),
    409,
    'stale_lease_generation',
  );
  assert.deepEqual(staleEdit.details, { status: 'review', leaseGeneration: 2, expectedLeaseGeneration: 1 });
  assert.equal(service.getTaskDetail(admin, task.id).title, 'Stale approve target', 'stale update must not mutate the task');

  const staleApprove = expectHttpError(
    () => service.updateTask(admin, task.id, { status: 'done', expectedLeaseGeneration: staleGeneration }),
    409,
    'stale_lease_generation',
  );
  assert.deepEqual(staleApprove.details, { status: 'review', leaseGeneration: 2, expectedLeaseGeneration: 1 });
  assert.equal(service.getTaskDetail(admin, task.id).status, 'review', 'stale approve must not approve the replacement');

  const approved = service.updateTask(admin, task.id, { status: 'done', expectedLeaseGeneration: 2 });
  assert.equal(approved.status, 'done');

  // REST compatibility: callers that omit expectedLeaseGeneration keep working.
  const legacy = service.createTask(admin, { kind: 'goal', title: 'Legacy approve target' }).task;
  const legacyClaim = service.claimTask(alice.actor, legacy.id);
  service.updateTask(alice.actor, legacy.id, { leaseToken: legacyClaim.lease.token, status: 'review' });
  assert.equal(service.updateTask(admin, legacy.id, { status: 'done' }).status, 'done');
});
