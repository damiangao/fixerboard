import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTestConfig, cleanupDir, makeTempDir, requestJson, startTestApp } from './helpers.ts';

function sessionToken(setCookie: string[]): string {
  const entry = setCookie.find((c) => c.startsWith('offclock_session='));
  assert.ok(entry, 'expected an offclock_session cookie');
  return entry.split(';')[0].slice('offclock_session='.length);
}

test('logout with the real browser session header succeeds; a mismatched header keeps the session', async (t) => {
  const dir = makeTempDir('offclock-session-cookie-');
  t.after(() => cleanupDir(dir));
  const running = await startTestApp(buildTestConfig({ dataDir: dir }));
  t.after(async () => running.app.close());

  const bootstrap = await requestJson<{ session: { id: string } }>(running.url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'admin', password: 'AdminPassw0rd!' },
    headers: { Origin: running.url },
  });
  assert.equal(bootstrap.status, 201);
  const tokenA = sessionToken(bootstrap.headers.getSetCookie());
  const sessionA = bootstrap.data.session.id;

  const login = await requestJson<{ session: { id: string } }>(running.url, 'POST', '/api/auth/login', {
    body: { username: 'admin', password: 'AdminPassw0rd!' },
    // A stale cookie from an older install must not affect a new login.
    headers: { Origin: running.url, Cookie: 'fixerboard_session=stale-value-ignored' },
  });
  assert.equal(login.status, 200);
  const tokenB = sessionToken(login.headers.getSetCookie());
  const sessionB = login.data.session.id;
  assert.notEqual(tokenA, tokenB);

  // Stale-tab protection: a mismatched session header refuses logout and
  // leaves the session alive.
  const stale = await requestJson<{ error: { code: string } }>(running.url, 'POST', '/api/auth/logout', {
    headers: {
      Origin: running.url,
      Cookie: `offclock_session=${tokenB}`,
      'X-Offclock-Session': sessionA,
    },
  });
  assert.equal(stale.status, 401);
  assert.equal(stale.data.error.code, 'session_changed');
  const stillAlive = await requestJson(running.url, 'GET', '/api/me', {
    headers: { Cookie: `offclock_session=${tokenB}`, 'X-Offclock-Session': sessionB },
  });
  assert.equal(stillAlive.status, 200);

  // Real browser shape: current session id in the header, both session
  // cookies present. Logout succeeds and revokes both sessions.
  const logout = await requestJson<{ ok: boolean; revoked: boolean }>(running.url, 'POST', '/api/auth/logout', {
    headers: {
      Origin: running.url,
      Cookie: `offclock_session=${tokenB}; fixerboard_session=${tokenA}`,
      'X-Offclock-Session': sessionB,
    },
  });
  assert.equal(logout.status, 200);
  assert.equal(logout.data.revoked, true);
  const meB = await requestJson(running.url, 'GET', '/api/me', {
    headers: { Cookie: `offclock_session=${tokenB}` },
  });
  assert.equal(meB.status, 401);
  // The old cookie name is ignored entirely, so the stale session token
  // carried under it cannot be used either.
  const meA = await requestJson(running.url, 'GET', '/api/me', {
    headers: { Cookie: `fixerboard_session=${tokenA}` },
  });
  assert.equal(meA.status, 401);
});
