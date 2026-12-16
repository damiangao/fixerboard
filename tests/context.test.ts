import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { applyPatch } from 'diff';
import { ensureAdminToken } from '../src/auth.ts';
import { BoardService, adminActor } from '../src/board.ts';
import type { Actor, AgentActor } from '../src/board.ts';
import { ContextService } from '../src/context.ts';
import { HttpError } from '../src/errors.ts';
import { BoardStore } from '../src/store.ts';
import { TEST_ADMIN_TOKEN, cleanupDir, makeTempDir } from './helpers.ts';
import { sha256Hex } from '../src/util.ts';

function write(root: string, relativePath: string, content: string | Buffer): void {
  const full = path.join(root, ...relativePath.split('/'));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

async function expectReject(promise: Promise<unknown>, status: number, code?: string): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    assert.equal(error.status, status);
    if (code) assert.equal(error.code, code);
    return error;
  }
  assert.fail('Expected promise to reject with HttpError');
}

function expectThrow(fn: () => unknown, status: number, code?: string): HttpError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    assert.equal(error.status, status);
    if (code) assert.equal(error.code, code);
    return error;
  }
  assert.fail('Expected function to throw HttpError');
}

interface ContextFixture {
  baseDir: string;
  root: string;
  dataDir: string;
  store: BoardStore;
  board: BoardService;
  context: ContextService;
  actor: AgentActor;
  other: AgentActor;
  admin: Actor;
  now(): number;
  write(relativePath: string, content: string | Buffer): void;
  read(relativePath: string, forceFull?: boolean, actor?: Actor): Promise<Awaited<ReturnType<ContextService['read']>>>;
  ack(input: Record<string, unknown>, actor?: Actor): ReturnType<ContextService['ack']>;
  cleanup(): void;
}

function makeContextFixture(options: { maxBytes?: number; dataDirInsideRoot?: boolean; workspaceRoot?: string; afterStat?: (realPath: string) => void | Promise<void> } = {}): ContextFixture {
  const baseDir = makeTempDir('fixerboard-context-');
  const root = options.workspaceRoot ?? path.join(baseDir, 'workspace');
  mkdirSync(root, { recursive: true });
  const dataDir = options.dataDirInsideRoot ? path.join(root, 'board-data') : path.join(baseDir, 'data');
  const store = new BoardStore(dataDir);
  ensureAdminToken(store, dataDir, TEST_ADMIN_TOKEN);
  let clock = 1_700_000_000_000;
  const admin = adminActor();
  const board = new BoardService(store, { now: () => clock });
  const registered = board.registerAgent(admin, { name: 'reader' });
  const registeredOther = board.registerAgent(admin, { name: 'other' });
  const actor = board.authenticate(registered.token) as AgentActor;
  const other = board.authenticate(registeredOther.token) as AgentActor;
  const context = new ContextService(store, {
    workspaceRoot: root,
    dataDir,
    maxBytes: options.maxBytes ?? 1024 * 1024,
    now: () => clock,
    afterStat: options.afterStat,
  });
  return {
    baseDir,
    root,
    dataDir,
    store,
    board,
    context,
    actor,
    other,
    admin,
    now: () => clock,
    write(relativePath, content) {
      write(root, relativePath, content);
    },
    read(relativePath, forceFull, who = actor) {
      return context.read(who, forceFull === undefined ? { path: relativePath } : { path: relativePath, forceFull });
    },
    ack(input, who = actor) {
      return context.ack(who, input);
    },
    cleanup() {
      try {
        store.close();
      } catch {
        // Ignore double close.
      }
      cleanupDir(baseDir);
    },
  };
}

test('context protocol: full, ack, unchanged, diff from acknowledged snapshot, late ack, forceFull, and stale rejection', async (t) => {
  const f = makeContextFixture();
  t.after(() => f.cleanup());
  const contentA = 'alpha\nbeta\ngamma\n';
  f.write('src/notes.txt', contentA);

  const first = await f.read('src/notes.txt');
  assert.equal(first.status, 'full');
  assert.equal(first.content, contentA);
  assert.equal(first.hash, sha256Hex(contentA));
  assert.equal(first.size, Buffer.byteLength(contentA));
  assert.equal(first.needsAck, true);
  assert.equal(first.acknowledged, false);
  assert.equal(first.forced, false);
  assert.equal(first.baseVersion, 0);
  assert.equal(first.acknowledgedVersion, null);
  assert.equal(first.baseHash, null);
  assert.deepEqual(first.acknowledgement, { kind: 'content', path: 'src/notes.txt', hash: sha256Hex(contentA) });
  assert.equal(f.context.getState(f.actor).states.length, 0, 'reading must not advance the acknowledged baseline');

  const second = await f.read('src/notes.txt');
  assert.equal(second.status, 'full');
  assert.equal(second.content, contentA);

  await expectReject(f.context.read(f.actor, { path: 'src/notes.txt', extra: true }), 400, 'validation_error');
  await expectReject(f.read('src/notes.txt', 'yes' as never), 400, 'validation_error');
  expectThrow(() => f.ack({ path: 'src/notes.txt', hash: 'not-a-hash' }), 400, 'validation_error');
  expectThrow(() => f.ack({ path: 'src/notes.txt', hash: 'a'.repeat(64) }), 409, 'stale_delivery');
  expectThrow(() => f.ack({ path: 'src/other.txt', hash: sha256Hex(contentA) }), 409, 'delivery_not_found');
  assert.equal(f.context.getState(f.actor).states.length, 0);

  const ackA = f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentA) });
  assert.equal(ackA.acked, true);
  assert.equal(ackA.alreadyAcked, false);
  assert.equal(ackA.version, 1);
  assert.equal(ackA.hash, sha256Hex(contentA));
  assert.equal(ackA.deleted, false);
  const ackAAgain = f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentA) });
  assert.equal(ackAAgain.alreadyAcked, true);
  assert.equal(ackAAgain.version, 1);
  let state = f.context.getState(f.actor);
  assert.equal(state.states.length, 1);
  assert.equal(state.states[0]?.acknowledgedVersion, 1);
  assert.equal(state.states[0]?.acknowledgedHash, sha256Hex(contentA));
  assert.equal(state.states[0]?.deleted, false);
  assert.equal(state.states[0]?.snapshotCount, 1);

  const unchanged = await f.read('src/notes.txt');
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(unchanged.content, undefined);
  assert.equal(unchanged.diff, undefined);
  assert.equal(unchanged.needsAck, false);
  assert.equal(unchanged.acknowledged, true);
  assert.equal(unchanged.hash, sha256Hex(contentA));
  assert.equal(unchanged.baseVersion, 1);
  assert.equal(unchanged.acknowledgedVersion, 1);

  // Diff is against the acknowledged baseline, not the last raw read.
  const contentB = 'alpha\nbeta changed\ngamma\ndelta\n';
  f.write('src/notes.txt', contentB);
  const changed = await f.read('src/notes.txt');
  assert.equal(changed.status, 'changed');
  assert.equal(changed.content, undefined);
  assert.ok(changed.diff);
  assert.equal(changed.hash, sha256Hex(contentB));
  assert.equal(changed.baseVersion, 1);
  assert.equal(changed.baseHash, sha256Hex(contentA));
  assert.equal(changed.acknowledgedVersion, 1);
  assert.equal(changed.needsAck, true);
  assert.deepEqual(changed.acknowledgement, { kind: 'content', path: 'src/notes.txt', hash: sha256Hex(contentB) });
  assert.equal(applyPatch(contentA, changed.diff as string), contentB, 'unified diff must reconstruct the target');
  assert.equal(f.context.getState(f.actor).states[0]?.acknowledgedVersion, 1, 'delivery alone must not advance baseline');

  // Regression/out-of-order/stale hashes are rejected and never move the baseline.
  const regression = expectThrow(() => f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentA) }), 409, 'stale_delivery');
  assert.equal(regression.code, 'stale_delivery');
  expectThrow(() => f.ack({ path: 'src/notes.txt', hash: sha256Hex('unknown') }), 409, 'stale_delivery');
  expectThrow(() => f.ack({ path: 'src/notes.txt', baseVersion: 1, hash: sha256Hex(contentB) }), 400, 'validation_error');
  assert.equal(f.context.getState(f.actor).states[0]?.acknowledgedVersion, 1);
  assert.equal(f.context.getState(f.actor).states[0]?.acknowledgedHash, sha256Hex(contentA));

  // Re-read replaces pending with the current delivery; ack advances to v2.
  const changedAgain = await f.read('src/notes.txt');
  assert.equal(changedAgain.status, 'changed');
  assert.equal(changedAgain.hash, sha256Hex(contentB));
  const ackB = f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentB) });
  assert.equal(ackB.version, 2);
  state = f.context.getState(f.actor);
  assert.equal(state.states[0]?.acknowledgedVersion, 2);
  assert.equal(state.states[0]?.acknowledgedHash, sha256Hex(contentB));
  assert.equal(state.states[0]?.snapshotCount, 2);
  assert.equal((await f.read('src/notes.txt')).status, 'unchanged');

  // Ack commits exactly what was delivered, even if the file changes before ack.
  const contentC = 'alpha\nbeta changed\ngamma\ndelta\nepsilon\n';
  f.write('src/notes.txt', contentC);
  const readC = await f.read('src/notes.txt');
  assert.equal(readC.status, 'changed');
  assert.equal(applyPatch(contentB, readC.diff as string), contentC);
  const contentD = 'zeta\nomega\n';
  f.write('src/notes.txt', contentD);
  const ackC = f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentC) });
  assert.equal(ackC.version, 3);
  assert.equal(f.context.getState(f.actor).states[0]?.acknowledgedHash, sha256Hex(contentC));
  const readD = await f.read('src/notes.txt');
  assert.equal(readD.status, 'changed');
  assert.equal(readD.baseVersion, 3);
  assert.equal(readD.baseHash, sha256Hex(contentC));
  assert.equal(applyPatch(contentC, readD.diff as string), contentD);
  // Old v2 hash is now a regression attempt and must fail.
  expectThrow(() => f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentB) }), 409, 'stale_delivery');
  const ackD = f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentD) });
  assert.equal(ackD.version, 4);

  // Files without a trailing newline still produce a reconstructable diff.
  const contentE = 'no trailing newline';
  f.write('src/notes.txt', contentE);
  const readE = await f.read('src/notes.txt');
  assert.equal(readE.status, 'changed');
  assert.equal(applyPatch(contentD, readE.diff as string), contentE);
  assert.equal(f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentE) }).version, 5);
  const contentF = 'no trailing newline!';
  f.write('src/notes.txt', contentF);
  const readF = await f.read('src/notes.txt');
  assert.equal(applyPatch(contentE, readF.diff as string), contentF);
  assert.equal(f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentF) }).version, 6);

  // forceFull: get full content despite an unchanged stored hash, and establish a new baseline.
  const normalUnchanged = await f.read('src/notes.txt');
  assert.equal(normalUnchanged.status, 'unchanged');
  const forced = await f.read('src/notes.txt', true);
  assert.equal(forced.status, 'full');
  assert.equal(forced.forced, true);
  assert.equal(forced.content, contentF);
  assert.equal(forced.hash, sha256Hex(contentF));
  assert.equal(forced.needsAck, true);
  assert.equal(forced.acknowledged, false);
  assert.equal(forced.baseVersion, 6);
  assert.equal(forced.acknowledgedVersion, 6);
  assert.equal(f.context.getState(f.actor).states[0]?.acknowledgedVersion, 6);
  const forcedAck = f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentF) });
  assert.equal(forcedAck.version, 7);
  assert.equal(forcedAck.alreadyAcked, false);
  assert.equal((await f.read('src/notes.txt')).status, 'unchanged');

  // forceFull on a changed file returns full content rather than a diff.
  const contentG = 'brand new content\n';
  f.write('src/notes.txt', contentG);
  const forcedChanged = await f.read('src/notes.txt', true);
  assert.equal(forcedChanged.status, 'full');
  assert.equal(forcedChanged.content, contentG);
  assert.equal(forcedChanged.diff, undefined);
  assert.equal(forcedChanged.forced, true);
  assert.equal(f.ack({ path: 'src/notes.txt', hash: sha256Hex(contentG) }).version, 8);

  // Baselines are per agent: another agent's first read is full.
  assert.equal(f.context.getState(f.other).states.length, 0);
  const otherRead = await f.read('src/notes.txt', undefined, f.other);
  assert.equal(otherRead.status, 'full');
  assert.equal(otherRead.content, contentG);
  assert.equal(otherRead.acknowledgedVersion, null);
  assert.equal(f.context.getState(f.actor).states[0]?.acknowledgedVersion, 8);
  assert.equal(f.context.getState(f.other).states.length, 0);
});

test('deletions are structured, acknowledgeable with baseVersion, and restore to full content', async (t) => {
  const f = makeContextFixture();
  t.after(() => f.cleanup());
  const file = 'src/remove-me.txt';
  const content = 'to be deleted\n';
  f.write(file, content);

  await expectReject(f.read('missing-first.txt'), 404, 'file_not_found');
  expectThrow(() => f.ack({ path: 'missing-first.txt', deleted: true, baseVersion: 1 }), 409, 'no_baseline');
  expectThrow(() => f.ack({ path: 'missing-first.txt', hash: sha256Hex(content) }), 409, 'delivery_not_found');

  const first = await f.read(file);
  assert.equal(f.ack({ path: file, hash: first.hash as string }).version, 1);
  rmSync(path.join(f.root, 'src', 'remove-me.txt'));

  const deleted = await f.read(file);
  assert.equal(deleted.status, 'deleted');
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.hash, null);
  assert.equal(deleted.size, 0);
  assert.equal(deleted.needsAck, true);
  assert.equal(deleted.acknowledged, false);
  assert.equal(deleted.baseVersion, 1);
  assert.equal(deleted.acknowledgedVersion, 1);
  assert.equal(deleted.baseHash, sha256Hex(content));
  assert.deepEqual(deleted.acknowledgement, { kind: 'deleted', path: file, baseVersion: 1 });
  assert.equal(deleted.content, undefined);
  assert.equal(f.context.getState(f.actor).states[0]?.acknowledgedVersion, 1);

  // Stale/out-of-order deletion and content acknowledgements are rejected.
  expectThrow(() => f.ack({ path: file, deleted: true }), 400, 'validation_error');
  expectThrow(() => f.ack({ path: file, deleted: true, baseVersion: 1, hash: sha256Hex(content) }), 400, 'validation_error');
  expectThrow(() => f.ack({ path: file, deleted: true, baseVersion: 2 }), 409, 'stale_delivery');
  expectThrow(() => f.ack({ path: file, hash: sha256Hex(content) }), 409, 'stale_delivery');
  assert.equal(f.context.getState(f.actor).states[0]?.acknowledgedVersion, 1);
  assert.equal(f.context.getState(f.actor).states[0]?.deleted, false);

  const ackDeleted = f.ack({ path: file, deleted: true, baseVersion: 1 });
  assert.equal(ackDeleted.acked, true);
  assert.equal(ackDeleted.alreadyAcked, false);
  assert.equal(ackDeleted.version, 2);
  assert.equal(ackDeleted.deleted, true);
  assert.equal(ackDeleted.hash, null);
  let state = f.context.getState(f.actor);
  assert.equal(state.states[0]?.acknowledgedVersion, 2);
  assert.equal(state.states[0]?.deleted, true);
  assert.equal(state.states[0]?.acknowledgedHash, null);
  assert.equal(state.states[0]?.snapshotCount, 2);

  const stillDeleted = await f.read(file);
  assert.equal(stillDeleted.status, 'deleted');
  assert.equal(stillDeleted.needsAck, false);
  assert.equal(stillDeleted.acknowledged, true);
  assert.equal(stillDeleted.acknowledgedVersion, 2);
  assert.equal(stillDeleted.acknowledgement, null);
  const ackDeletedAgain = f.ack({ path: file, deleted: true, baseVersion: 2 });
  assert.equal(ackDeletedAgain.alreadyAcked, true);
  assert.equal(ackDeletedAgain.version, 2);
  expectThrow(() => f.ack({ path: file, deleted: true, baseVersion: 1 }), 409, 'stale_delivery');

  // Restore: tombstone has no content baseline to diff, so full content is returned.
  f.write(file, content);
  const restored = await f.read(file);
  assert.equal(restored.status, 'full');
  assert.equal(restored.content, content);
  assert.equal(restored.baseVersion, 2);
  assert.equal(restored.acknowledgedVersion, 2);
  assert.equal(restored.baseHash, null);
  assert.equal(restored.diff, undefined);
  assert.equal(restored.needsAck, true);
  assert.equal(f.ack({ path: file, hash: sha256Hex(content) }).version, 3);
  assert.equal((await f.read(file)).status, 'unchanged');

  // A stale deletion ack cannot overwrite the restored baseline.
  expectThrow(() => f.ack({ path: file, deleted: true, baseVersion: 2 }), 409, 'stale_delivery');
  rmSync(path.join(f.root, 'src', 'remove-me.txt'));
  const deletedAgain = await f.read(file);
  assert.equal(deletedAgain.status, 'deleted');
  assert.equal(deletedAgain.baseVersion, 3);
  expectThrow(() => f.ack({ path: file, deleted: true, baseVersion: 2 }), 409, 'stale_delivery');
  assert.equal(f.ack({ path: file, deleted: true, baseVersion: 3 }).version, 4);
  assert.equal(f.context.getState(f.actor).states[0]?.snapshotCount, 4);

  // Reading a now-missing file with no baseline is a structured 404 and clears an older pending delivery.
  f.write('src/vanished.txt', 'briefly here');
  const briefly = await f.read('src/vanished.txt');
  assert.equal(briefly.status, 'full');
  rmSync(path.join(f.root, 'src', 'vanished.txt'));
  await expectReject(f.read('src/vanished.txt'), 404, 'file_not_found');
  expectThrow(() => f.ack({ path: 'src/vanished.txt', hash: sha256Hex('briefly here') }), 409, 'delivery_not_found');
});

test('context reads through EOF when a file grows between stat and read, never returning a truncated snapshot', async (t) => {
  let targetReal = '';
  let replacement: Buffer | null = null;
  const f = makeContextFixture({
    maxBytes: 64,
    afterStat: async (realPath) => {
      if (realPath === targetReal && replacement !== null) {
        writeFileSync(realPath, replacement);
        replacement = null;
      }
    },
  });
  t.after(() => f.cleanup());

  // Initial stat sees 10 bytes; the file grows to 30 bytes (still within cap) before read.
  // The old stat-sized buffer (11 bytes) would have returned truncated content with a matching hash.
  const withinContent = '0123456789' + 'g'.repeat(20);
  f.write('grow-within.txt', '0123456789');
  targetReal = realpathSync(path.join(f.root, 'grow-within.txt'));
  replacement = Buffer.from(withinContent, 'utf8');
  const within = await f.read('grow-within.txt');
  assert.equal(within.status, 'full');
  assert.equal(within.size, 30);
  assert.equal(within.content, withinContent);
  assert.equal(within.hash, sha256Hex(withinContent));
  assert.equal(f.ack({ path: 'grow-within.txt', hash: within.hash as string }).version, 1);
  const stored = f.store.get<{ content: string; size: number }>(
    "SELECT content, size FROM context_snapshots WHERE agent_id = ? AND path = 'grow-within.txt' AND version = 1",
    f.actor.id,
  );
  assert.equal(stored?.content, withinContent);
  assert.equal(stored?.size, 30);

  // Growth to exactly the cap is still accepted in full.
  const exactContent = '0123456789' + 'e'.repeat(54);
  assert.equal(Buffer.byteLength(exactContent), 64);
  f.write('grow-exact.txt', '0123456789');
  targetReal = realpathSync(path.join(f.root, 'grow-exact.txt'));
  replacement = Buffer.from(exactContent, 'utf8');
  const exact = await f.read('grow-exact.txt');
  assert.equal(exact.status, 'full');
  assert.equal(exact.size, 64);
  assert.equal(exact.content, exactContent);
  assert.equal(exact.hash, sha256Hex(exactContent));

  // Growth past the cap between stat and read must be rejected, not truncated or accepted.
  const oversizeContent = '0123456789' + 'h'.repeat(80);
  assert.ok(Buffer.byteLength(oversizeContent) > 64);
  f.write('grow-over.txt', '0123456789');
  targetReal = realpathSync(path.join(f.root, 'grow-over.txt'));
  replacement = Buffer.from(oversizeContent, 'utf8');
  await expectReject(f.read('grow-over.txt'), 413, 'file_too_large');
  assert.equal(f.context.getState(f.actor).states.some((item) => item.path === 'grow-over.txt'), false);
  assert.equal(f.store.get('SELECT agent_id FROM context_pending WHERE agent_id = ? AND path = ?', f.actor.id, 'grow-over.txt'), undefined);

  // Shrinking after stat is also read through EOF to the real end (no stale larger-size padding).
  const shrunkContent = 'short';
  f.write('shrink.txt', '0123456789abcdefghij');
  targetReal = realpathSync(path.join(f.root, 'shrink.txt'));
  replacement = Buffer.from(shrunkContent, 'utf8');
  const shrunk = await f.read('shrink.txt');
  assert.equal(shrunk.status, 'full');
  assert.equal(shrunk.content, shrunkContent);
  assert.equal(shrunk.hash, sha256Hex(shrunkContent));
});

test('context path safety blocks traversal, secrets, escaping symlinks, data dirs, binaries, and oversize files', async (t) => {
  const baseDir = makeTempDir('fixerboard-context-safe-');
  const root = path.join(baseDir, 'workspace');
  const outside = path.join(baseDir, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const f = makeContextFixture({ maxBytes: 32, workspaceRoot: root });
  t.after(() => {
    f.cleanup();
    cleanupDir(baseDir);
  });

  write(outside, 'secret.txt', 'outside secret');
  write(root, 'allowed.txt', 'allowed content');
  write(root, 'subdir/nested.txt', 'nested');
  write(root, '.env', 'TOP_SECRET=1');
  write(root, '.env.local', 'LOCAL_SECRET=1');
  write(root, '.envrc', 'export TOKEN=abc');
  write(root, 'sub/.env.production', 'PROD=1');
  write(root, 'secrets/api.txt', 'keys');
  write(root, 'node_modules/pkg/index.js', 'module.exports = 1;');
  write(root, '.git/config', '[core]');
  write(root, 'sub/credentials.json', '{}');
  write(root, 'keys/server.pem', 'private key');
  write(root, 'id_rsa', 'private key');
  write(root, 'id_ed25519.pub', 'public key');
  write(root, '.npmrc', '//registry');
  symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));
  symlinkSync(path.join(root, '.env'), path.join(root, 'secret-link.txt'));
  symlinkSync(outside, path.join(root, 'escape-dir'));
  symlinkSync(path.join(root, 'allowed.txt'), path.join(root, 'alias.txt'));

  const blockedPaths = [
    '../outside/secret.txt',
    'sub/../../outside/secret.txt',
    '/etc/passwd',
    'sub\\..\\..\\outside\\secret.txt',
  ];
  for (const blockedPath of blockedPaths) {
    const error = await expectReject(f.read(blockedPath), 403, 'path_not_allowed');
    assert.equal(String(error.message).includes('outside secret'), false);
  }
  for (const blockedPath of [
    '.env',
    '.env.local',
    '.envrc',
    'sub/.env.production',
    'secrets/api.txt',
    'node_modules/pkg/index.js',
    '.git/config',
    'sub/credentials.json',
    'keys/server.pem',
    'id_rsa',
    'id_ed25519.pub',
    '.npmrc',
    'escape.txt',
    'escape-dir/secret.txt',
    'secret-link.txt',
  ]) {
    const error = await expectReject(f.read(blockedPath), 403, 'path_not_allowed');
    assert.equal(String(error.message).includes('TOP_SECRET'), false);
    assert.equal(String(error.message).includes('outside secret'), false);
  }

  // Lexical normalization and validation.
  await expectReject(f.read(''), 400, 'validation_error');
  await expectReject(f.context.read(f.actor, { path: 42 }), 400, 'validation_error');
  await expectReject(f.read('a'.repeat(1025)), 400, 'validation_error');
  await expectReject(f.read('bad\0name.txt'), 403, 'path_not_allowed');
  await expectReject(f.read('./allowed.txt/..'), 403, 'path_not_allowed');
  // Symlinks staying inside the root and away from blocked targets are allowed.
  const alias = await f.read('alias.txt');
  assert.equal(alias.status, 'full');
  assert.equal(alias.content, 'allowed content');
  await expectReject(f.read('././allowed.txt/../.env'), 403, 'path_not_allowed');
  await expectReject(f.read('subdir'), 400, 'not_a_file');
  await expectReject(f.read('subdir/'), 400, 'not_a_file');
  await expectReject(f.read('does-not-exist.txt'), 404, 'file_not_found');

  // UTF-8 / binary / size boundaries.
  f.write('exact32.txt', 'x'.repeat(32));
  const exact = await f.read('exact32.txt');
  assert.equal(exact.status, 'full');
  assert.equal(exact.size, 32);
  f.write('oversize.txt', 'x'.repeat(33));
  await expectReject(f.read('oversize.txt'), 413, 'file_too_large');
  f.write('binary.bin', Buffer.from([0xff, 0xfe, 0x41]));
  await expectReject(f.read('binary.bin'), 415, 'unsupported_file_type');
  f.write('nul.bin', Buffer.from('abc\0def', 'utf8'));
  await expectReject(f.read('nul.bin'), 415, 'unsupported_file_type');
  f.write('invalid-utf8.bin', Buffer.from([0xc3, 0x28]));
  await expectReject(f.read('invalid-utf8.bin'), 415, 'unsupported_file_type');
  f.write('empty.txt', '');
  const empty = await f.read('empty.txt');
  assert.equal(empty.status, 'full');
  assert.equal(empty.content, '');
  assert.equal(empty.hash, sha256Hex(''));
  assert.equal(empty.size, 0);
  assert.equal(f.ack({ path: 'empty.txt', hash: sha256Hex('') }).version, 1);

  // Admin cannot call read/ack; per-agent state is private.
  await expectReject(f.read('allowed.txt', undefined, f.admin), 403, 'forbidden');
  expectThrow(() => f.ack({ path: 'allowed.txt', hash: sha256Hex('allowed content') }, f.admin), 403, 'forbidden');
  expectThrow(() => f.context.getState(f.other, f.actor.id), 403, 'forbidden');
  expectThrow(() => f.context.getState(f.admin, undefined), 400, 'validation_error');
  expectThrow(() => f.context.getState(f.admin, 'agt_missing'), 404, 'agent_not_found');
  assert.equal(f.context.getState(f.admin, f.actor.id).states.length, 1);
});

test('context data directory inside workspace root is denied and misconfiguration is rejected', async (t) => {
  const baseDir = makeTempDir('fixerboard-context-datadir-');
  const root = path.join(baseDir, 'workspace');
  mkdirSync(root, { recursive: true });
  const dataDir = path.join(root, 'board-data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, 'admin-token'), 'fb_admin_supersecret\n');
  write(dataDir, 'nested/notes.txt', 'private board data');
  const store = new BoardStore(dataDir);
  const board = new BoardService(store);
  const reg = board.registerAgent(adminActor(), { name: 'inside-data-reader' });
  const actor = board.authenticate(reg.token) as AgentActor;
  const context = new ContextService(store, { workspaceRoot: root, dataDir, maxBytes: 1024 });
  t.after(() => {
    store.close();
    cleanupDir(baseDir);
  });
  await expectReject(context.read(actor, { path: 'board-data/admin-token' }), 403, 'path_not_allowed');
  await expectReject(context.read(actor, { path: 'board-data/nested/notes.txt' }), 403, 'path_not_allowed');
  await expectReject(context.read(actor, { path: 'board-data/../board-data/admin-token' }), 403, 'path_not_allowed');
  // Creating a state under the denied path should also fail before any ack is possible.
  expectThrow(() => context.ack(actor, { path: 'board-data/admin-token', hash: 'a'.repeat(64) }), 403, 'path_not_allowed');

  assert.throws(
    () => new ContextService(store, { workspaceRoot: root, dataDir: root }),
    /must not be the same directory/,
  );
});

test('context disabled mode returns 503 for read/ack but still exposes empty state', async (t) => {
  const baseDir = makeTempDir('fixerboard-context-disabled-');
  const dataDir = path.join(baseDir, 'data');
  const store = new BoardStore(dataDir);
  ensureAdminToken(store, dataDir, TEST_ADMIN_TOKEN);
  const board = new BoardService(store);
  const admin = adminActor();
  const reg = board.registerAgent(admin, { name: 'agent' });
  const actor = board.authenticate(reg.token) as AgentActor;
  const context = new ContextService(store, { dataDir });
  t.after(() => {
    store.close();
    cleanupDir(baseDir);
  });
  assert.equal(context.enabled, false);
  await expectReject(context.read(actor, { path: 'anything.txt' }), 503, 'context_disabled');
  expectThrow(() => context.ack(actor, { path: 'anything.txt', hash: 'a'.repeat(64) }), 503, 'context_disabled');
  assert.deepEqual(context.getState(actor), { agentId: actor.id, states: [] });
  assert.equal(context.getState(admin, actor.id).states.length, 0);
});
