import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ensureAdminToken, ADMIN_TOKEN_FILE } from '../src/auth.ts';
import { BoardStore } from '../src/store.ts';
import { REPO_ROOT, TEST_ADMIN_TOKEN, cleanupDir, makeTempDir } from './helpers.ts';

function runNode(args: string[], env: NodeJS.ProcessEnv = process.env): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('skill installer is a safe dry run by default, copies only to an explicit target, and refuses silent overwrite', (t) => {
  const tempDir = makeTempDir('fixerboard-skill-install-');
  t.after(() => cleanupDir(tempDir));
  const script = path.join(REPO_ROOT, 'scripts', 'install-skill.mjs');
  const sourceSkill = path.join(REPO_ROOT, 'skills', 'fixerboard', 'SKILL.md');

  const noArgs = runNode([script]);
  assert.equal(noArgs.status, 0);
  assert.match(noArgs.stdout, /Dry run only: no files were copied/);
  assert.match(noArgs.stdout, /FIXERBOARD_AGENT_TOKEN/);
  assert.match(noArgs.stdout, /never edits global/);

  const target = path.join(tempDir, 'harness', 'skills', 'fixerboard');
  const dryRun = runNode([script, '--dry-run', '--target', target]);
  assert.equal(dryRun.status, 0);
  assert.match(dryRun.stdout, /No files were written/);
  assert.equal(existsSync(target), false);

  const install = runNode([script, '--target', target]);
  assert.equal(install.status, 0);
  assert.match(install.stdout, /Installed Fixerboard skill/);
  assert.equal(readFileSync(path.join(target, 'SKILL.md'), 'utf8'), readFileSync(sourceSkill, 'utf8'));

  // Existing SKILL.md is protected unless --force is explicit.
  writeFileSync(path.join(target, 'SKILL.md'), 'local customization');
  const refused = runNode([script, '--target', target]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Refusing to overwrite/);
  assert.equal(readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'local customization');
  const forced = runNode([script, '--force', '--target', target]);
  assert.equal(forced.status, 0);
  assert.equal(readFileSync(path.join(target, 'SKILL.md'), 'utf8'), readFileSync(sourceSkill, 'utf8'));

  // Copying onto itself is refused to keep the repo source intact.
  const selfCopy = runNode([script, '--target', path.join(REPO_ROOT, 'skills', 'fixerboard')]);
  assert.notEqual(selfCopy.status, 0);
  assert.match(selfCopy.stderr, /Refusing to copy the skill onto itself/);
});

test('show-admin-token CLI retrieves the local generated token (or env override) without printing it to server logs', (t) => {
  const dataDir = makeTempDir('fixerboard-token-cli-');
  t.after(() => cleanupDir(dataDir));
  const script = path.join(REPO_ROOT, 'scripts', 'show-admin-token.mjs');
  const store = new BoardStore(dataDir);
  const info = ensureAdminToken(store, dataDir, undefined);
  store.close();
  assert.equal(info.source, 'generated');
  const tokenFile = path.join(dataDir, ADMIN_TOKEN_FILE);
  const token = readFileSync(tokenFile, 'utf8').trim();
  assert.ok(token.startsWith('fb_admin_'));

  const env: NodeJS.ProcessEnv = { ...process.env, FIXERBOARD_DATA_DIR: dataDir };
  delete env.FIXERBOARD_ADMIN_TOKEN;
  const shown = runNode([script], env);
  assert.equal(shown.status, 0);
  assert.equal(shown.stdout.trim(), token);
  assert.equal(shown.stderr.includes(token), false);
  assert.equal(shown.stderr.includes('fb_admin_'), false);

  // Env override wins and requires no local file.
  const envOverride: NodeJS.ProcessEnv = { ...process.env, FIXERBOARD_DATA_DIR: path.join(dataDir, 'unused'), FIXERBOARD_ADMIN_TOKEN: TEST_ADMIN_TOKEN };
  const shownEnv = runNode([script], envOverride);
  assert.equal(shownEnv.status, 0);
  assert.equal(shownEnv.stdout.trim(), TEST_ADMIN_TOKEN);

  // Out-of-sync token file is refused without leaking its content.
  writeFileSync(tokenFile, 'fb_admin_stale_value_that_does_not_match\n');
  const mismatch = runNode([script], env);
  assert.notEqual(mismatch.status, 0);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /does not match the database hash/);
  assert.equal(mismatch.stderr.includes('fb_admin_stale_value_that_does_not_match'), false);

  // Missing token file prints instructions only.
  const missingEnv: NodeJS.ProcessEnv = { ...process.env, FIXERBOARD_DATA_DIR: path.join(dataDir, 'empty') };
  delete missingEnv.FIXERBOARD_ADMIN_TOKEN;
  const missing = runNode([script], missingEnv);
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /No generated admin token file was found/);
});
