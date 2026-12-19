import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { BoardStore } from '../src/store.ts';
import {
  TEST_ADMIN_TOKEN,
  buildTestConfig,
  cleanupDir,
  makeTempDir,
  requestJson,
  startTestApp,
} from './helpers.ts';

test('manual away recording endpoints are gone: authenticated old routes return 404 not_found', async (t) => {
  const baseDir = makeTempDir('offclock-manual-away-removal-');
  const dataDir = path.join(baseDir, 'data');
  const running = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });

  const cases: Array<[string, string]> = [
    ['GET', '/api/offclock'],
    ['POST', '/api/offclock/start'],
    ['POST', '/api/offclock/end'],
    ['DELETE', '/api/offclock'],
    ['GET', '/api/offclock/start'],
    ['GET', '/api/offclock/end'],
    ['PUT', '/api/offclock'],
    ['PATCH', '/api/offclock/start'],
  ];
  for (const [method, apiPath] of cases) {
    const response = await requestJson<{ error: { code: string } }>(running.url, method, apiPath, {
      token: TEST_ADMIN_TOKEN,
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }),
    });
    assert.equal(response.status, 404, `${method} ${apiPath} must be 404, got ${response.status}: ${response.text}`);
    assert.equal(response.data.error.code, 'not_found', `${method} ${apiPath}`);
  }

  // Unauthenticated requests keep the existing 401 (no special 404 for them).
  const unauthenticated = await requestJson(running.url, 'GET', '/api/offclock');
  assert.equal(unauthenticated.status, 401);
});

test('a corrupt legacy offclock_active setting does not break startup or get cleaned', async (t) => {
  const baseDir = makeTempDir('offclock-manual-away-legacy-');
  const dataDir = path.join(baseDir, 'data');
  t.after(() => cleanupDir(baseDir));

  const first = await startTestApp(buildTestConfig({ dataDir }));
  await first.app.close();

  const store = new BoardStore(dataDir);
  store.setSetting('offclock_active', '{not-json');
  store.close();

  const second = await startTestApp(buildTestConfig({ dataDir }));
  const health = await requestJson<{ ok: boolean; service: string }>(second.url, 'GET', '/api/health');
  assert.equal(health.status, 200, health.text);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.service, 'offclock');
  await second.app.close();

  const check = new BoardStore(dataDir);
  assert.equal(check.getSetting('offclock_active'), '{not-json', 'the legacy setting is preserved untouched');
  check.close();
});
