import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { defaultDataDir, envValue, loadConfig } from '../src/config.ts';
import { BoardStore } from '../src/store.ts';
import { REPO_ROOT, buildTestConfig, cleanupDir, makeTempDir, requestJson, startTestApp } from './helpers.ts';

test('OFFCLOCK_* wins over FIXERBOARD_* and legacy names still work', (t) => {
  const dir = makeTempDir('offclock-env-');
  t.after(() => cleanupDir(dir));
  const legacyDir = path.join(dir, 'legacy');
  const nextDir = path.join(dir, 'next');

  // New value wins when both are set.
  const both = loadConfig({
    OFFCLOCK_HOST: '127.0.0.1',
    FIXERBOARD_HOST: 'localhost',
    OFFCLOCK_PORT: '4318',
    FIXERBOARD_PORT: '4319',
    OFFCLOCK_DATA_DIR: nextDir,
    FIXERBOARD_DATA_DIR: legacyDir,
    OFFCLOCK_ADMIN_TOKEN: 'next-admin-token-1234567890',
    FIXERBOARD_ADMIN_TOKEN: 'legacy-admin-token-123456789',
  });
  assert.equal(both.port, 4318);
  assert.equal(both.dataDir, nextDir);
  assert.equal(both.adminTokenEnv, 'next-admin-token-1234567890');

  // Legacy names alone keep working.
  const legacy = loadConfig({
    FIXERBOARD_HOST: '127.0.0.1',
    FIXERBOARD_PORT: '4319',
    FIXERBOARD_DATA_DIR: legacyDir,
    FIXERBOARD_ADMIN_TOKEN: 'legacy-admin-token-123456789',
  });
  assert.equal(legacy.port, 4319);
  assert.equal(legacy.dataDir, legacyDir);
  assert.equal(legacy.adminTokenEnv, 'legacy-admin-token-123456789');

  // Empty new value falls back to the legacy value.
  assert.equal(
    envValue({ OFFCLOCK_PORT: '', FIXERBOARD_PORT: '4320' }, 'OFFCLOCK_PORT', 'FIXERBOARD_PORT'),
    '4320',
  );
});

test('default data directory follows the directory that actually holds a database', (t) => {
  const dir = makeTempDir('offclock-datadir-');
  t.after(() => cleanupDir(dir));
  const legacyDir = path.join(dir, '.fixerboard');
  const nextDir = path.join(dir, '.offclock');
  mkdirSync(legacyDir);
  const legacy = new BoardStore(legacyDir, 'fixerboard.sqlite');
  legacy.setSetting('probe', 'legacy');
  legacy.close();

  // An empty new directory must not mask the existing legacy board.
  mkdirSync(nextDir);
  assert.equal(defaultDataDir(dir), legacyDir);

  // Two directories each holding a database are ambiguous and refused.
  const fresh = new BoardStore(nextDir);
  fresh.setSetting('probe', 'next');
  fresh.close();
  assert.throws(() => defaultDataDir(dir), /Both .*\.offclock.* and .*\.fixerboard.* contain a database/);
});

test('pre-rename database is opened in place, never renamed', (t) => {
  const dir = makeTempDir('offclock-db-compat-');
  t.after(() => cleanupDir(dir));

  // Create a database under the legacy file name with a known row.
  const legacy = new BoardStore(dir, 'fixerboard.sqlite');
  legacy.setSetting('rename_probe', 'legacy-data');
  legacy.close();
  assert.equal(existsSync(path.join(dir, 'fixerboard.sqlite')), true);

  // Opening with the default (new) name uses the legacy path in place:
  // no new file is created and the data stays readable.
  const reopened = new BoardStore(dir);
  assert.equal(reopened.dbPath, path.join(dir, 'fixerboard.sqlite'));
  assert.equal(reopened.getSetting('rename_probe'), 'legacy-data');
  reopened.close();
  assert.equal(existsSync(path.join(dir, 'offclock.sqlite')), false);
  assert.equal(existsSync(path.join(dir, 'fixerboard.sqlite')), true);
});

test('un-checkpointed WAL data stays readable through the legacy path while the first connection is open', (t) => {
  const dir = makeTempDir('offclock-wal-');
  t.after(() => cleanupDir(dir));

  // Keep the first connection open so committed data sits in the WAL
  // without a checkpoint back into the main database file.
  const first = new BoardStore(dir, 'fixerboard.sqlite');
  first.setSetting('wal_probe', 'wal-data');
  t.after(() => first.close());
  assert.equal(existsSync(path.join(dir, 'fixerboard.sqlite-wal')), true);

  // A second process opening the same directory must see the data
  // through the legacy path and must not create a new database file.
  const reader = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { BoardStore } from './src/store.ts'; const s = new BoardStore(process.argv[1]); console.log(s.getSetting('wal_probe') ?? 'missing'); s.close();",
      dir,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(reader.status, 0, reader.stderr);
  assert.equal(reader.stdout.trim(), 'wal-data');
  assert.equal(existsSync(path.join(dir, 'offclock.sqlite')), false);
});

test('two database files in one directory are refused instead of silently chosen', (t) => {
  const dir = makeTempDir('offclock-dualdb-');
  t.after(() => cleanupDir(dir));
  const legacy = new BoardStore(dir, 'fixerboard.sqlite');
  legacy.setSetting('probe', 'legacy');
  legacy.close();
  // A second database file under the new name (e.g. from a misconfigured
  // run) makes the directory ambiguous.
  copyFileSync(path.join(dir, 'fixerboard.sqlite'), path.join(dir, 'offclock.sqlite'));
  assert.equal(existsSync(path.join(dir, 'fixerboard.sqlite')), true);
  assert.equal(existsSync(path.join(dir, 'offclock.sqlite')), true);
  assert.throws(() => new BoardStore(dir), /Both .*offclock\.sqlite.* and .*fixerboard\.sqlite.* exist/);
});

test('show-admin-token CLI accepts the legacy environment and database names', (t) => {
  const dir = makeTempDir('offclock-token-legacy-');
  t.after(() => cleanupDir(dir));
  const script = path.join(REPO_ROOT, 'scripts', 'show-admin-token.mjs');

  // Legacy env token works.
  const envOnly = spawnSync(process.execPath, [script], {
    cwd: REPO_ROOT,
    env: { ...process.env, FIXERBOARD_ADMIN_TOKEN: 'legacy-admin-token-123456789' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(envOnly.status, 0);
  assert.equal(envOnly.stdout.trim(), 'legacy-admin-token-123456789');

  // Legacy database file name is found when the new one is absent.
  const legacy = new BoardStore(dir, 'fixerboard.sqlite');
  legacy.setSetting('admin_token_hash', '0'.repeat(64));
  legacy.close();
  writeFileSync(path.join(dir, 'admin-token'), 'legacy-token-value-1234567890\n');
  // Hash will not match, but the error must not claim the database is missing.
  const mismatch = spawnSync(process.execPath, [script], {
    cwd: REPO_ROOT,
    env: { ...process.env, FIXERBOARD_DATA_DIR: dir },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /does not match the database hash/);
});

test('login clears the legacy cookie and logout revokes both cookies', async (t) => {
  const dir = makeTempDir('offclock-cookie-');
  t.after(() => cleanupDir(dir));
  const running = await startTestApp(buildTestConfig({ dataDir: dir }));
  t.after(async () => running.app.close());

  const bootstrap = await requestJson<{ session: { id: string } }>(running.url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'admin', password: 'AdminPassw0rd!' },
    headers: { Origin: running.url },
  });
  assert.equal(bootstrap.status, 201);
  const sessionA = bootstrap.headers.getSetCookie().find((c) => c.startsWith('offclock_session='));
  assert.ok(sessionA, 'bootstrap sets the new session cookie');
  assert.ok(
    bootstrap.headers.getSetCookie().some((c) => c.startsWith('fixerboard_session=') && c.includes('Max-Age=0')),
    'bootstrap clears the legacy session cookie',
  );

  const login = await requestJson(running.url, 'POST', '/api/auth/login', {
    body: { username: 'admin', password: 'AdminPassw0rd!' },
    headers: { Origin: running.url },
  });
  assert.equal(login.status, 200);
  const sessionB = login.headers.getSetCookie().find((c) => c.startsWith('offclock_session='));
  assert.ok(sessionB, 'login sets the new session cookie');
  assert.ok(
    login.headers.getSetCookie().some((c) => c.startsWith('fixerboard_session=') && c.includes('Max-Age=0')),
    'login clears the legacy session cookie',
  );
  const tokenA = sessionA.split(';')[0].slice('offclock_session='.length);
  const tokenB = sessionB.split(';')[0].slice('offclock_session='.length);
  assert.notEqual(tokenA, tokenB);

  // Send the new cookie and a legacy-named cookie carrying the other
  // session: logout must revoke both, so neither works afterwards.
  const logout = await requestJson(running.url, 'POST', '/api/auth/logout', {
    headers: { Origin: running.url, Cookie: `offclock_session=${tokenB}; fixerboard_session=${tokenA}` },
  });
  assert.equal(logout.status, 200);
  assert.ok(
    logout.headers
      .getSetCookie()
      .some((c) => c.startsWith('fixerboard_session=') && c.includes('Max-Age=0')),
    'logout clears the legacy session cookie',
  );
  const meNew = await requestJson(running.url, 'GET', '/api/me', {
    headers: { Cookie: `offclock_session=${tokenB}` },
  });
  assert.equal(meNew.status, 401);
  const meLegacy = await requestJson(running.url, 'GET', '/api/me', {
    headers: { Cookie: `fixerboard_session=${tokenA}` },
  });
  assert.equal(meLegacy.status, 401);
});
