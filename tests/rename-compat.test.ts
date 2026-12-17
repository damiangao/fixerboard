import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { defaultDataDir, envValue, loadConfig } from '../src/config.ts';
import { BoardStore } from '../src/store.ts';
import { REPO_ROOT, cleanupDir, makeTempDir } from './helpers.ts';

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

test('default data directory keeps an existing legacy directory', (t) => {
  const dir = makeTempDir('offclock-datadir-');
  t.after(() => cleanupDir(dir));
  const legacyDir = path.join(dir, '.fixerboard');
  mkdirSync(legacyDir);
  assert.equal(defaultDataDir(dir), legacyDir);
  mkdirSync(path.join(dir, '.offclock'));
  assert.equal(defaultDataDir(dir), path.join(dir, '.offclock'));
});

test('pre-rename database file is migrated, not replaced by an empty board', (t) => {
  const dir = makeTempDir('offclock-db-migrate-');
  t.after(() => cleanupDir(dir));

  // Create a database under the legacy file name with a known row.
  const legacy = new BoardStore(dir, 'fixerboard.sqlite');
  legacy.setSetting('rename_probe', 'legacy-data');
  legacy.close();
  assert.equal(existsSync(path.join(dir, 'fixerboard.sqlite')), true);
  assert.equal(existsSync(path.join(dir, 'offclock.sqlite')), false);

  // Opening with the default (new) name migrates the file and keeps data.
  const migrated = new BoardStore(dir);
  assert.equal(migrated.getSetting('rename_probe'), 'legacy-data');
  migrated.close();
  assert.equal(existsSync(path.join(dir, 'offclock.sqlite')), true);
  assert.equal(existsSync(path.join(dir, 'fixerboard.sqlite')), false);

  // Reopening still sees the same data.
  const reopened = new BoardStore(dir);
  assert.equal(reopened.getSetting('rename_probe'), 'legacy-data');
  reopened.close();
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
