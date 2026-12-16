import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { FixerboardApp } from '../src/app.ts';
import { BoardService, adminActor } from '../src/board.ts';
import { BoardStore, WORKSPACE_HEADER_NAME } from '../src/store.ts';
import {
  REPO_ROOT,
  TEST_ADMIN_TOKEN,
  buildTestConfig,
  cleanupDir,
  makeTempDir,
  registerAgentHttp,
  requestJson,
  startTestApp,
} from './helpers.ts';

function ws(id: string): Record<string, string> {
  return { [WORKSPACE_HEADER_NAME]: id };
}

function cookieFrom(response: { headers: Headers }): string {
  const setCookie = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()[0]
    : response.headers.get('set-cookie');
  assert.ok(setCookie, 'expected a Set-Cookie header');
  return (setCookie as string).split(';')[0] as string;
}

function spawnWorkspaceCreationWorker(params: {
  dataDir: string;
  workspaceId: string;
  readyFile: string;
  goFile: string;
  requestFile: string;
  resultFile: string;
}): { child: ReturnType<typeof spawn>; stderr: () => string } {
  const appUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'app.ts')).href;
  const configUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'config.ts')).href;
  const workerScript = [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import { setTimeout as sleep } from 'node:timers/promises';",
    `import { FixerboardApp } from ${JSON.stringify(appUrl)};`,
    `import { loadConfig } from ${JSON.stringify(configUrl)};`,
    "const id = process.env.TEST_WORKSPACE_ID;",
    "const app = new FixerboardApp({ config: loadConfig(process.env), logError: (error) => process.stderr.write(String(error instanceof Error ? error.stack : error) + '\\n') });",
    "const { url } = await app.listen();",
    "writeFileSync(process.env.TEST_READY_FILE, 'ready');",
    "while (!existsSync(process.env.TEST_GO_FILE)) await sleep(5);",
    "writeFileSync(process.env.TEST_REQUEST_FILE, 'requesting');",
    "const response = await fetch(url + '/api/workspaces', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.FIXERBOARD_ADMIN_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, name: id }) });",
    "const body = await response.json();",
    "writeFileSync(process.env.TEST_RESULT_FILE, JSON.stringify({ status: response.status, body }));",
    "await app.close();",
  ].join('\n');
  let stderr = '';
  const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      FIXERBOARD_DATA_DIR: params.dataDir,
      FIXERBOARD_HOST: '127.0.0.1',
      FIXERBOARD_PORT: '0',
      FIXERBOARD_ADMIN_TOKEN: TEST_ADMIN_TOKEN,
      TEST_WORKSPACE_ID: params.workspaceId,
      TEST_READY_FILE: params.readyFile,
      TEST_GO_FILE: params.goFile,
      TEST_REQUEST_FILE: params.requestFile,
      TEST_RESULT_FILE: params.resultFile,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  return { child, stderr: () => stderr };
}

function createForeignDatabase(filePath: string): void {
  const db = new DatabaseSync(filePath);
  try {
    db.exec("CREATE TABLE foreign_marker (id TEXT PRIMARY KEY); INSERT INTO foreign_marker VALUES ('kept');");
  } finally {
    db.close();
  }
}

function assertForeignDatabaseIntact(filePath: string): void {
  const db = new DatabaseSync(filePath);
  try {
    const marker = db.prepare('SELECT count(*) AS count FROM foreign_marker').get() as { count: number };
    assert.equal(marker.count, 1, `${filePath} marker row must remain intact`);
    const catalogTable = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'",
    ).all();
    assert.equal(catalogTable.length, 0, `${filePath} must not be initialized as a workspace database`);
  } finally {
    db.close();
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  label: string,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(5);
  }
}

test('BoardStore workspace row is idempotent across reopen (migration twice)', () => {
  const dataDir = makeTempDir('fixerboard-ws-store-');
  try {
    const first = new BoardStore(dataDir);
    assert.deepEqual(first.listWorkspaces().map((item) => item.id), ['default']);
    const createdAt = first.listWorkspaces()[0]?.createdAt;
    first.close();
    // Reopen the same V1 database: no duplicate, original row preserved.
    const second = new BoardStore(dataDir);
    assert.equal(second.listWorkspaces().length, 1);
    assert.equal(second.listWorkspaces()[0]?.createdAt, createdAt);
    assert.equal(second.listWorkspaces()[0]?.isDefault, true);
    second.close();
    // A second-workspace database records its own row independently.
    const other = new BoardStore(dataDir, 'workspaces/second.sqlite', {
      id: 'second',
      name: 'Second',
      createdAt: '2026-01-01T00:00:00.000Z',
      isDefault: false,
    });
    assert.deepEqual(other.listWorkspaces().map((item) => item.id), ['second']);
    assert.equal(other.listWorkspaces()[0]?.isDefault, false);
    other.close();
    const otherAgain = new BoardStore(dataDir, 'workspaces/second.sqlite', {
      id: 'second',
      name: 'Renamed should be ignored',
      isDefault: false,
    });
    assert.equal(otherAgain.listWorkspaces()[0]?.name, 'Second');
    assert.equal(otherAgain.listWorkspaces()[0]?.createdAt, '2026-01-01T00:00:00.000Z');
    otherAgain.close();
  } finally {
    cleanupDir(dataDir);
  }
});

test('opening a legacy V1 database without workspaces adds only the default catalog row and preserves every old table', () => {
  const dataDir = makeTempDir('fixerboard-ws-legacy-');
  try {
    const seed = new BoardStore(dataDir);
    const board = new BoardService(seed);
    const admin = adminActor();
    const agent = board.registerAgent(admin, { name: 'legacy-agent', role: 'worker' });
    const goal = board.createTask(admin, { kind: 'goal', title: 'Legacy goal' }).task;
    const child = board.createTask(admin, { kind: 'task', title: 'Legacy child', parentId: goal.id }).task;
    board.sendMessage(admin, {
      toAgentId: agent.agent.id,
      subject: 'Legacy mail',
      body: 'Preserved across migration',
      taskId: child.id,
    });
    seed.setSetting('legacy_marker', 'kept');
    seed.close();

    // Simulate the real V1 database layout: all pre-existing tables and rows,
    // but no V2 workspaces catalog yet.
    const raw = new DatabaseSync(path.join(dataDir, 'fixerboard.sqlite'));
    raw.exec('DROP TABLE workspaces');
    const oldTables = (raw.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all() as Array<{ name: string }>).map((row) => row.name);
    assert.ok(oldTables.length > 0);
    const before = new Map<string, string>();
    for (const table of oldTables) {
      before.set(table, JSON.stringify(raw.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()));
    }
    raw.close();

    let defaultCreatedAt: string | undefined;
    for (const open of [1, 2, 3]) {
      const store = new BoardStore(dataDir);
      try {
        const catalog = store.listWorkspaces();
        assert.equal(catalog.length, 1, `open ${open}: only the default catalog row is added`);
        assert.equal(catalog[0]?.id, 'default');
        assert.equal(catalog[0]?.isDefault, true);
        if (defaultCreatedAt === undefined) defaultCreatedAt = catalog[0]?.createdAt;
        assert.equal(catalog[0]?.createdAt, defaultCreatedAt, `open ${open}: catalog createdAt stays stable`);

        const integrity = store.get<{ integrity_check: string }>('PRAGMA integrity_check');
        assert.equal(integrity?.integrity_check, 'ok');
        assert.deepEqual(store.all<Record<string, unknown>>('PRAGMA foreign_key_check'), []);

        const tablesAfter = store.all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        ).map((row) => row.name);
        assert.deepEqual(tablesAfter, [...oldTables, 'workspaces'].sort());
        for (const table of oldTables) {
          assert.equal(
            JSON.stringify(store.all<Record<string, unknown>>(`SELECT * FROM "${table}" ORDER BY rowid`)),
            before.get(table),
            `open ${open}: table ${table} content must be preserved`,
          );
        }
      } finally {
        store.close();
      }
    }
  } finally {
    cleanupDir(dataDir);
  }
});

test('workspace ids are case-insensitively unique including default and existing mixed-case workspaces keep working', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-case-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  let running = await startTestApp(config);
  t.after(async () => {
    await running.app.close().catch(() => undefined);
    cleanupDir(baseDir);
  });
  let url = running.url;

  const created = await requestJson<{ workspace: { id: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'MixedCase', name: 'Mixed case space' },
  });
  assert.equal(created.status, 201, created.text);
  const mixedTask = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('MixedCase'),
    body: { kind: 'goal', title: 'Mixed case goal' },
  });
  assert.equal(mixedTask.status, 201, mixedTask.text);
  assert.equal(existsSync(path.join(dataDir, 'workspaces', 'MixedCase.sqlite')), true);

  for (const id of ['mixedcase', 'MIXEDCASE', 'Mixedcase']) {
    const duplicate = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
      token: TEST_ADMIN_TOKEN,
      body: { id, name: 'Duplicate' },
    });
    assert.equal(duplicate.status, 409, `id ${id} must be rejected as a case-insensitive duplicate`);
    assert.equal(duplicate.data.error.code, 'workspace_exists');
  }
  for (const id of ['default', 'Default', 'DEFAULT']) {
    const reserved = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
      token: TEST_ADMIN_TOKEN,
      body: { id, name: 'Reserved' },
    });
    assert.equal(reserved.status, 400, `id ${id} must be reserved`);
    assert.equal(reserved.data.error.code, 'validation_error');
  }

  // The existing mixed-case workspace stays usable under its exact id only.
  const exact = await requestJson<{ count: number }>(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('MixedCase'),
  });
  assert.equal(exact.status, 200);
  assert.equal(exact.data.count, 1);
  assert.equal(
    (await requestJson(url, 'GET', '/api/tasks', { token: TEST_ADMIN_TOKEN, headers: ws('mixedcase') })).status,
    404,
  );

  await running.app.close();
  running = await startTestApp(config);
  url = running.url;
  const afterRestart = await requestJson<{ count: number }>(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('MixedCase'),
  });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.data.count, 1);
  assert.equal(
    (await requestJson(url, 'GET', '/api/tasks', { token: TEST_ADMIN_TOKEN, headers: ws('mixedcase') })).status,
    404,
  );
});

test('conflicting workspace database filenames are rejected without opening or rewriting existing files', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-file-conflict-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const url = running.url;
  const workspacesDir = path.join(dataDir, 'workspaces');
  mkdirSync(workspacesDir, { recursive: true });

  // A case-variant valid database for a new workspace must not be silently
  // adopted (opening it would initialize/mix its data into the workspace).
  const strayPath = path.join(workspacesDir, 'Stray.sqlite');
  createForeignDatabase(strayPath);
  const strayCreate = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'stray', name: 'Stray collision' },
  });
  assert.equal(strayCreate.status, 409);
  assert.equal(strayCreate.data.error.code, 'workspace_db_conflict');
  assertForeignDatabaseIntact(strayPath);
  assert.deepEqual(readdirSync(workspacesDir).sort(), ['Stray.sqlite']);

  // Exact-cased orphan databases are also conflicts for creation.
  const orphanPath = path.join(workspacesDir, 'orphan.sqlite');
  createForeignDatabase(orphanPath);
  const orphanCreate = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'orphan', name: 'Orphan collision' },
  });
  assert.equal(orphanCreate.status, 409);
  assert.equal(orphanCreate.data.error.code, 'workspace_db_conflict');
  assertForeignDatabaseIntact(orphanPath);
  assert.deepEqual(readdirSync(workspacesDir).sort(), ['Stray.sqlite', 'orphan.sqlite']);

  // An existing catalog id whose on-disk filename differs only by case must
  // fail instead of opening the same file on a case-insensitive filesystem.
  running.app.store.addWorkspace({
    id: 'ghost',
    name: 'Ghost',
    createdAt: new Date().toISOString(),
    isDefault: false,
  });
  const ghostPath = path.join(workspacesDir, 'Ghost.sqlite');
  createForeignDatabase(ghostPath);
  const ghost = await requestJson<{ error: { code: string } }>(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('ghost'),
  });
  assert.equal(ghost.status, 409);
  assert.equal(ghost.data.error.code, 'workspace_db_conflict');
  assertForeignDatabaseIntact(ghostPath);
  assert.deepEqual(readdirSync(workspacesDir).sort(), ['Ghost.sqlite', 'Stray.sqlite', 'orphan.sqlite']);
});

test('FixerboardApp migrates a real V1 data directory containing an ordinary fixerboard.sqlite-backup file', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-v1-backup-');
  const dataDir = path.join(baseDir, 'data');
  const seed = new BoardStore(dataDir);
  const board = new BoardService(seed);
  board.createTask(adminActor(), { kind: 'goal', title: 'V1 goal before backup file' });
  seed.close();
  const dbPath = path.join(dataDir, 'fixerboard.sqlite');
  const backupPath = path.join(dataDir, 'fixerboard.sqlite-backup');
  // Drop the V2 catalog table to recreate a pre-workspace V1 database, then
  // take an ordinary backup before starting the app (migration + backup coexist).
  const raw = new DatabaseSync(dbPath);
  raw.exec('DROP TABLE workspaces');
  raw.close();
  copyFileSync(dbPath, backupPath);
  const backupBytes = readFileSync(backupPath);
  const backupDb = new DatabaseSync(backupPath);
  const backupCatalog = backupDb.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'",
  ).all();
  backupDb.close();
  assert.equal(backupCatalog.length, 0, 'backup should be a pre-workspace V1 database');

  const running = await startTestApp(buildTestConfig({ dataDir }));
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });

  const health = await requestJson<{ workspace: { id: string } }>(running.url, 'GET', '/api/health');
  assert.equal(health.status, 200, health.text);
  assert.equal(health.data.workspace.id, 'default');
  const tasks = await requestJson<{ count: number }>(running.url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(tasks.status, 200, tasks.text);
  assert.equal(tasks.data.count, 1);
  assert.deepEqual(running.app.listWorkspaces().map((item) => item.id), ['default']);
  assert.deepEqual(readFileSync(backupPath), backupBytes, 'ordinary backup file must be left untouched');
});

test('two independent child processes concurrently creating case-variant workspace ids allow exactly one winner', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-case-proc-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const init = await startTestApp(config);
  await init.app.close();

  const files = {
    readyUpper: path.join(baseDir, 'ready-worker-1'),
    readyLower: path.join(baseDir, 'ready-worker-2'),
    goUpper: path.join(baseDir, 'go-worker-1'),
    goLower: path.join(baseDir, 'go-worker-2'),
    requestUpper: path.join(baseDir, 'request-worker-1'),
    requestLower: path.join(baseDir, 'request-worker-2'),
    resultUpper: path.join(baseDir, 'result-worker-1'),
    resultLower: path.join(baseDir, 'result-worker-2'),
  };
  const workerUpper = spawnWorkspaceCreationWorker({
    dataDir,
    workspaceId: 'Team',
    readyFile: files.readyUpper,
    goFile: files.goUpper,
    requestFile: files.requestUpper,
    resultFile: files.resultUpper,
  });
  let workerLower: ReturnType<typeof spawnWorkspaceCreationWorker> | null = null;
  let verifier: Awaited<ReturnType<typeof startTestApp>> | null = null;
  t.after(async () => {
    if (verifier) await verifier.app.close().catch(() => undefined);
    for (const worker of [workerUpper, workerLower]) {
      if (worker && worker.child.exitCode === null) worker.child.kill('SIGKILL');
    }
    cleanupDir(baseDir);
  });

  // Bring the two independent server processes up sequentially (each opens
  // the shared default DB once), then synchronize their create requests with
  // the go/request files and a held BEGIN IMMEDIATE lock below.
  await waitFor(
    () => {
      if (workerUpper.child.exitCode !== null) {
        throw new Error(`Team worker exited before ready (code ${workerUpper.child.exitCode}): ${workerUpper.stderr()}`);
      }
      return existsSync(files.readyUpper);
    },
    'first child app server ready',
    10_000,
  );
  workerLower = spawnWorkspaceCreationWorker({
    dataDir,
    workspaceId: 'team',
    readyFile: files.readyLower,
    goFile: files.goLower,
    requestFile: files.requestLower,
    resultFile: files.resultLower,
  });
  await waitFor(
    () => {
      if (workerLower?.child.exitCode !== null) {
        throw new Error(`team worker exited before ready (code ${workerLower?.child.exitCode}): ${workerLower?.stderr()}`);
      }
      return existsSync(files.readyLower);
    },
    'second child app server ready',
    10_000,
  );
  // Hold the default database write lock so both independent child requests
  // reach workspace creation and then actually contend on BEGIN IMMEDIATE.
  const blocker = new DatabaseSync(path.join(dataDir, 'fixerboard.sqlite'));
  blocker.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
  try {
    writeFileSync(files.goUpper, 'go');
    writeFileSync(files.goLower, 'go');
    await waitFor(
      () => existsSync(files.requestUpper) && existsSync(files.requestLower),
      'both child processes started their create request',
    );
    await sleep(150);
  } finally {
    blocker.exec('COMMIT');
    blocker.close();
  }

  await waitFor(
    () => existsSync(files.resultUpper) && existsSync(files.resultLower),
    'both child processes wrote results',
    10_000,
  );
  assert.ok(workerLower);
  const secondWorker = workerLower;
  await waitFor(
    () => workerUpper.child.exitCode !== null && secondWorker.child.exitCode !== null,
    'both child processes exited',
    10_000,
  );
  assert.equal(workerUpper.child.exitCode, 0, `Team worker failed: ${workerUpper.stderr()}`);
  assert.equal(secondWorker.child.exitCode, 0, `team worker failed: ${secondWorker.stderr()}`);
  const responses = [files.resultUpper, files.resultLower].map((file) => JSON.parse(
    readFileSync(file, 'utf8'),
  ) as { status: number; body: { workspace?: { id: string }; error?: { code: string } } });
  assert.deepEqual(
    responses.map((response) => response.status).sort(),
    [201, 409],
    `unexpected worker responses: ${JSON.stringify(responses)}`,
  );
  const winner = responses.find((response) => response.status === 201);
  const loser = responses.find((response) => response.status === 409);
  assert.ok(winner?.body.workspace);
  assert.equal(loser?.body.error?.code, 'workspace_exists');
  const winnerId = winner.body.workspace.id;
  assert.ok(winnerId === 'Team' || winnerId === 'team');

  verifier = await startTestApp(config);
  const catalog = await requestJson<{ workspaces: Array<{ id: string }> }>(verifier.url, 'GET', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.data.workspaces.map((item) => item.id).sort(), ['default', winnerId].sort());
  const dbFiles = readdirSync(path.join(dataDir, 'workspaces'))
    .filter((name) => name.toLowerCase().endsWith('.sqlite'))
    .sort();
  assert.deepEqual(dbFiles, [`${winnerId}.sqlite`]);
  const created = await requestJson<{ task: { id: string } }>(verifier.url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws(winnerId),
    body: { kind: 'goal', title: 'Winner workspace task' },
  });
  assert.equal(created.status, 201, created.text);
  const losingCaseId = winnerId === 'Team' ? 'team' : 'Team';
  assert.equal(
    (await requestJson(verifier.url, 'GET', '/api/tasks', { token: TEST_ADMIN_TOKEN, headers: ws(losingCaseId) })).status,
    404,
  );
});

test('workspace creation failures clean only uncommitted files, close runtimes, preserve existing data, and allow same-id retry', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-creation-failures-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const url = running.url;
  const workspacesDir = path.join(dataDir, 'workspaces');

  const keepCreate = await requestJson<{ workspace: { id: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'Keep', name: 'Keep existing' },
  });
  assert.equal(keepCreate.status, 201, keepCreate.text);
  const keepTask = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('Keep'),
    body: { kind: 'goal', title: 'Existing keep goal' },
  });
  assert.equal(keepTask.status, 201, keepTask.text);
  const keepPath = path.join(workspacesDir, 'Keep.sqlite');
  assert.equal(existsSync(keepPath), true);

  const filesFor = (workspaceId: string): string[] => {
    const lowerBase = `${workspaceId.toLowerCase()}.sqlite`;
    return readdirSync(workspacesDir).filter((name) => {
      const lower = name.toLowerCase();
      return lower === lowerBase || lower.startsWith(`${lowerBase}-`);
    });
  };

  const assertExistingDataIntact = async (): Promise<void> => {
    assert.equal(existsSync(keepPath), true);
    const keepTasks = await requestJson<{ count: number }>(url, 'GET', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      headers: ws('Keep'),
    });
    assert.equal(keepTasks.status, 200);
    assert.equal(keepTasks.data.count, 1);
  };

  const assertFailedCreationClean = async (workspaceId: string): Promise<void> => {
    assert.equal(running.app.workspaceRuntimes.has(workspaceId), false, `${workspaceId} must not remain cached`);
    const catalog = await requestJson<{ workspaces: Array<{ id: string }> }>(url, 'GET', '/api/workspaces', {
      token: TEST_ADMIN_TOKEN,
    });
    assert.equal(catalog.data.workspaces.some((item) => item.id === workspaceId), false, `${workspaceId} must not be registered`);
    assert.deepEqual(filesFor(workspaceId), [], `${workspaceId} main DB and sidecars must be cleaned`);
    await assertExistingDataIntact();
  };

  const retrySameIdAndUse = async (workspaceId: string): Promise<void> => {
    const retried = await requestJson<{ workspace: { id: string } }>(url, 'POST', '/api/workspaces', {
      token: TEST_ADMIN_TOKEN,
      body: { id: workspaceId, name: `Retry ${workspaceId}` },
    });
    assert.equal(retried.status, 201, retried.text);
    assert.equal(retried.data.workspace.id, workspaceId);
    assert.equal(running.app.workspaceRuntimes.has(workspaceId), true);
    assert.equal(existsSync(path.join(workspacesDir, `${workspaceId}.sqlite`)), true);
    const task = await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      headers: ws(workspaceId),
      body: { kind: 'goal', title: `Retried ${workspaceId} task` },
    });
    assert.equal(task.status, 201, task.text);
    await assertExistingDataIntact();
  };

  // 1. Catalog registration failure after the new DB was initialized.
  running.app.store.db.exec(`
    CREATE TRIGGER inject_registration_failure
    BEFORE INSERT ON workspaces
    WHEN NEW.id = 'regfail'
    BEGIN
      SELECT RAISE(ABORT, 'injected registration failure');
    END;
  `);
  const registrationFailure = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'regfail', name: 'Registration failure' },
  });
  assert.equal(registrationFailure.status, 500);
  assert.equal(registrationFailure.data.error.code, 'internal_error');
  await assertFailedCreationClean('regfail');
  running.app.store.db.exec('DROP TRIGGER inject_registration_failure;');
  await retrySameIdAndUse('regfail');

  // 2. AFTER INSERT trigger raises FAIL: the uncommitted catalog row is
  // visible inside the original transaction until ROLLBACK. Registration
  // cleanup must wait for rollback before removing the newly created files.
  running.app.store.db.exec(`
    CREATE TRIGGER inject_after_insert_fail
    AFTER INSERT ON workspaces
    WHEN NEW.id = 'afterfail'
    BEGIN
      SELECT RAISE(FAIL, 'injected after-insert registration failure');
    END;
  `);
  const afterInsertFailure = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'afterfail', name: 'After-insert failure' },
  });
  assert.equal(afterInsertFailure.status, 500);
  assert.equal(afterInsertFailure.data.error.code, 'internal_error');
  await assertFailedCreationClean('afterfail');
  running.app.store.db.exec('DROP TRIGGER inject_after_insert_fail;');
  await retrySameIdAndUse('afterfail');

  // 3. Final COMMIT failure via a deferred foreign-key violation raised by the
  // catalog insert trigger; the transaction wrapper rolls back after COMMIT throws.
  running.app.store.db.exec(`
    CREATE TABLE commit_probe (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER inject_commit_failure
    AFTER INSERT ON workspaces
    WHEN NEW.id = 'commitfail'
    BEGIN
      INSERT INTO commit_probe (workspace_id) VALUES ('missing-parent');
    END;
  `);
  const commitFailure = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'commitfail', name: 'Commit failure' },
  });
  assert.equal(commitFailure.status, 500);
  assert.equal(commitFailure.data.error.code, 'internal_error');
  await assertFailedCreationClean('commitfail');
  running.app.store.db.exec('DROP TRIGGER inject_commit_failure; DROP TABLE commit_probe;');
  await retrySameIdAndUse('commitfail');

  // 3. Initialization failure inside BoardStore's constructor after the DB
  // file was opened/created (constructor must close its connection).
  const databasePrototype = Object.getPrototypeOf(running.app.store.db) as {
    exec: (this: unknown, sql: string) => void;
  };
  const originalExec = databasePrototype.exec;
  let injectSchemaFailure = true;
  databasePrototype.exec = function (this: unknown, sql: string): void {
    if (injectSchemaFailure && sql.includes('CREATE TABLE IF NOT EXISTS workspaces')) {
      injectSchemaFailure = false;
      throw new Error('injected schema initialization failure');
    }
    originalExec.call(this, sql);
  };
  let schemaFailure: { status: number; data: { error: { code: string } } };
  try {
    schemaFailure = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
      token: TEST_ADMIN_TOKEN,
      body: { id: 'initfail', name: 'Schema initialization failure' },
    });
  } finally {
    databasePrototype.exec = originalExec;
  }
  assert.equal(schemaFailure.status, 500);
  assert.equal(schemaFailure.data.error.code, 'internal_error');
  await assertFailedCreationClean('initfail');
  await retrySameIdAndUse('initfail');

  // 4. Service initialization failure after the new store opened; the
  // createWorkspaceRuntime catch must close the store and app cleanup removes files.
  const storePrototype = BoardStore.prototype;
  const originalSetSetting = storePrototype.setSetting;
  let injectServiceFailure = true;
  storePrototype.setSetting = function (this: BoardStore, key: string, value: string): void {
    if (injectServiceFailure && this.dbPath.endsWith('initsvc.sqlite')) {
      injectServiceFailure = false;
      throw new Error('injected service initialization failure');
    }
    return originalSetSetting.call(this, key, value);
  };
  let serviceFailure: { status: number; data: { error: { code: string } } };
  try {
    serviceFailure = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
      token: TEST_ADMIN_TOKEN,
      body: { id: 'initsvc', name: 'Service initialization failure' },
    });
  } finally {
    storePrototype.setSetting = originalSetSetting;
  }
  assert.equal(serviceFailure.status, 500);
  assert.equal(serviceFailure.data.error.code, 'internal_error');
  await assertFailedCreationClean('initsvc');
  await retrySameIdAndUse('initsvc');
});

test('workspace catalog, creation validation, and per-space data/access isolation (REST)', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-rest-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const url = running.url;

  // Default-only legacy data first.
  const defaultAlice = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'alice');
  const defaultTask = (
    await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      body: { kind: 'goal', title: 'Default-only goal' },
    })
  ).data.task;
  await requestJson(url, 'POST', '/api/messages', {
    token: TEST_ADMIN_TOKEN,
    body: { toAgentId: defaultAlice.id, subject: 'Default mail', body: 'Only in default' },
  });

  // Catalog listing requires authentication.
  assert.equal((await requestJson(url, 'GET', '/api/workspaces')).status, 401);
  const catalog = await requestJson<{ workspaces: Array<{ id: string; isDefault: boolean; createdAt: string }>; count: number }>(
    url,
    'GET',
    '/api/workspaces',
    { token: TEST_ADMIN_TOKEN },
  );
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.data.workspaces.map((item) => item.id), ['default']);
  assert.equal(catalog.data.workspaces[0]?.isDefault, true);
  const defaultCreatedAt = catalog.data.workspaces[0]?.createdAt as string;
  assert.ok(defaultCreatedAt.length > 0);

  // Creation validation.
  const agentCreate = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
    token: defaultAlice.token,
    body: { name: 'Nope' },
  });
  assert.equal(agentCreate.status, 403);
  for (const badBody of [{}, { name: '' }, { name: 'x'.repeat(81) }, { name: 'ok', id: 'bad id!' }, { name: 'ok', id: 'default' }, { name: 'ok', extra: 1 }]) {
    const bad = await requestJson(url, 'POST', '/api/workspaces', { token: TEST_ADMIN_TOKEN, body: badBody });
    assert.equal(bad.status, 400, `body ${JSON.stringify(badBody)} should be 400, got ${bad.status}`);
  }
  const created = await requestJson<{ workspace: { id: string; name: string; isDefault: boolean } }>(
    url,
    'POST',
    '/api/workspaces',
    { token: TEST_ADMIN_TOKEN, body: { id: 'second', name: 'Second space' } },
  );
  assert.equal(created.status, 201);
  assert.equal(created.data.workspace.id, 'second');
  assert.equal(created.data.workspace.name, 'Second space');
  assert.equal(created.data.workspace.isDefault, false);
  const duplicate = await requestJson<{ error: { code: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'second', name: 'Again' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.error.code, 'workspace_exists');
  const generated = await requestJson<{ workspace: { id: string } }>(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { name: 'Auto id space' },
  });
  assert.equal(generated.status, 201);
  assert.match(generated.data.workspace.id, /^ws-[0-9a-f]{8}$/);
  const generatedId = generated.data.workspace.id;

  const afterCatalog = await requestJson<{ workspaces: Array<{ id: string }> }>(url, 'GET', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.deepEqual(afterCatalog.data.workspaces.map((item) => item.id).sort(), ['default', generatedId, 'second'].sort());

  // Header validation: unknown workspace 404, invalid header 400.
  const unknown = await requestJson<{ error: { code: string } }>(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('nope'),
  });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.error.code, 'workspace_not_found');
  const invalid = await requestJson(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: { [WORKSPACE_HEADER_NAME]: 'bad id!' },
  });
  assert.equal(invalid.status, 400);

  // Health/me report the target workspace; no header stays default (V1).
  const defaultHealth = await requestJson<{ workspace: { id: string; createdAt: string } }>(url, 'GET', '/api/health');
  assert.equal(defaultHealth.data.workspace.id, 'default');
  assert.equal(defaultHealth.data.workspace.createdAt, defaultCreatedAt);
  const secondHealth = await requestJson<{ workspace: { id: string; name: string } }>(url, 'GET', '/api/health', {
    headers: ws('second'),
  });
  assert.equal(secondHealth.data.workspace.id, 'second');
  assert.equal(secondHealth.data.workspace.name, 'Second space');
  const secondMe = await requestJson<{ workspace: { id: string } }>(url, 'GET', '/api/me', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
  });
  assert.equal(secondMe.data.workspace.id, 'second');

  // The second workspace starts empty even though default has data.
  const secondTasks = await requestJson<{ tasks: unknown[]; count: number }>(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
  });
  assert.equal(secondTasks.data.count, 0);
  const secondAgents = await requestJson<{ agents: unknown[]; count: number }>(url, 'GET', '/api/agents', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
  });
  assert.equal(secondAgents.data.count, 0);
  const crossTask = await requestJson(url, 'GET', `/api/tasks/${encodeURIComponent(defaultTask.id)}`, {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
  });
  assert.equal(crossTask.status, 404);

  // Create data in the second workspace with the same admin bearer token.
  const secondTask = (
    await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      headers: ws('second'),
      body: { kind: 'goal', title: 'Second-only goal' },
    })
  ).data.task;
  const defaultTasks = await requestJson<{ tasks: Array<{ id: string }>; count: number }>(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(defaultTasks.data.count, 1);
  assert.equal(defaultTasks.data.tasks[0]?.id, defaultTask.id);

  // Agent tokens are per workspace: default alice is unknown in second and
  // vice versa; the same agent name can be registered independently.
  assert.equal(
    (await requestJson(url, 'GET', '/api/me', { token: defaultAlice.token, headers: ws('second') })).status,
    401,
  );
  const secondAlice = await registerAgentHttpWithWorkspace(url, TEST_ADMIN_TOKEN, 'alice', 'second');
  assert.notEqual(secondAlice.token, defaultAlice.token);
  assert.equal((await requestJson(url, 'GET', '/api/me', { token: secondAlice.token })).status, 401, 'second agent must not authenticate in default');
  assert.equal((await requestJson(url, 'GET', '/api/me', { token: secondAlice.token, headers: ws('second') })).status, 200);

  // Mail isolation.
  const secondInboxBefore = await requestJson<{ inbox: { pendingCount: number } }>(url, 'GET', '/api/me', {
    token: secondAlice.token,
    headers: ws('second'),
  });
  assert.equal(secondInboxBefore.data.inbox.pendingCount, 0);
  await requestJson(url, 'POST', '/api/messages', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
    body: { toAgentId: secondAlice.id, subject: 'Second mail', body: 'Only in second' },
  });
  const secondInboxAfter = await requestJson<{ inbox: { pendingCount: number } }>(url, 'GET', '/api/me', {
    token: secondAlice.token,
    headers: ws('second'),
  });
  assert.equal(secondInboxAfter.data.inbox.pendingCount, 1);
  const defaultInbox = await requestJson<{ inbox: { pendingCount: number } }>(url, 'GET', '/api/me', {
    token: defaultAlice.token,
  });
  assert.equal(defaultInbox.data.inbox.pendingCount, 1, 'default inbox must not gain second-space mail');

  // Events are per workspace.
  const secondEvents = await requestJson<{ events: Array<{ type: string; taskId: string | null }> }>(
    url,
    'GET',
    '/api/events?limit=200',
    { token: TEST_ADMIN_TOKEN, headers: ws('second') },
  );
  assert.ok(secondEvents.data.events.some((event) => event.taskId === secondTask.id));
  assert.equal(secondEvents.data.events.some((event) => event.taskId === defaultTask.id), false);
  const defaultEvents = await requestJson<{ events: Array<{ taskId: string | null }> }>(url, 'GET', '/api/events?limit=200', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.ok(defaultEvents.data.events.some((event) => event.taskId === defaultTask.id));
  assert.equal(defaultEvents.data.events.some((event) => event.taskId === secondTask.id), false);

  // Chat is per workspace.
  const defaultChat = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'group', name: 'Default chat', members: [{ kind: 'agent', agentId: defaultAlice.id }] },
  });
  assert.equal(defaultChat.status, 201);
  const crossChat = await requestJson(url, 'GET', `/api/chat/conversations/${encodeURIComponent(defaultChat.data.conversation.id)}`, {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
  });
  assert.equal(crossChat.status, 404);
  const secondChat = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
    body: { kind: 'group', name: 'Second chat', members: [{ kind: 'agent', agentId: secondAlice.id }] },
  });
  assert.equal(secondChat.status, 201);
  const defaultChatList = await requestJson<{ conversations: Array<{ id: string }> }>(url, 'GET', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(defaultChatList.data.conversations.some((item) => item.id === secondChat.data.conversation.id), false);

  // check_in reports per-space tasks.
  const secondCheckIn = await requestJson<{ tasks: { available: Array<{ id: string }> } }>(url, 'POST', '/api/check-in', {
    token: secondAlice.token,
    headers: ws('second'),
    body: { cursor: 0, waitSeconds: 0 },
  });
  assert.ok(secondCheckIn.data.tasks.available.some((task) => task.id === secondTask.id));
  assert.equal(secondCheckIn.data.tasks.available.some((task) => task.id === defaultTask.id), false);

  // Dedicated database files exist and restart preserves both spaces.
  assert.equal(existsSync(path.join(dataDir, 'fixerboard.sqlite')), true);
  assert.equal(existsSync(path.join(dataDir, 'workspaces', 'second.sqlite')), true);
  await running.app.close();
  const restarted = await startTestApp(config);
  try {
    const catalogAfterRestart = await requestJson<{ workspaces: Array<{ id: string }> }>(restarted.url, 'GET', '/api/workspaces', {
      token: TEST_ADMIN_TOKEN,
    });
    assert.ok(catalogAfterRestart.data.workspaces.some((item) => item.id === 'second'));
    const secondTasksAfter = await requestJson<{ count: number }>(restarted.url, 'GET', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      headers: ws('second'),
    });
    assert.equal(secondTasksAfter.data.count, 1);
    const defaultTasksAfter = await requestJson<{ count: number }>(restarted.url, 'GET', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
    });
    assert.equal(defaultTasksAfter.data.count, 1);
    assert.equal((await requestJson(restarted.url, 'GET', '/api/me', { token: secondAlice.token, headers: ws('second') })).status, 200);
    const restartedHealth = await requestJson<{ workspace: { id: string; createdAt: string } }>(
      restarted.url,
      'GET',
      '/api/health',
    );
    assert.equal(restartedHealth.data.workspace.createdAt, defaultCreatedAt, 'default workspace meta is read from the persisted catalog row');
    const restartedCatalog = await requestJson<{ workspaces: Array<{ id: string; createdAt: string }> }>(
      restarted.url,
      'GET',
      '/api/workspaces',
      { token: TEST_ADMIN_TOKEN },
    );
    assert.equal(restartedCatalog.data.workspaces.find((item) => item.id === 'default')?.createdAt, defaultCreatedAt);
  } finally {
    await restarted.app.close();
  }
});

async function registerAgentHttpWithWorkspace(
  baseUrl: string,
  adminToken: string,
  name: string,
  workspaceId: string,
): Promise<{ id: string; name: string; token: string }> {
  const response = await requestJson<{ agent: { id: string; name: string }; token: string }>(
    baseUrl,
    'POST',
    '/api/agents/register',
    { token: adminToken, headers: ws(workspaceId), body: { name, role: 'worker' } },
  );
  if (response.status !== 201) throw new Error(`register agent in ${workspaceId} failed: ${response.status} ${response.text}`);
  return { id: response.data.agent.id, name: response.data.agent.name, token: response.data.token };
}

test('per-workspace human access: web bootstrap/login sessions do not cross spaces', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-web-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const url = running.url;

  const bootstrapDefault = await requestJson(url, 'POST', '/api/auth/bootstrap', {
    body: { username: 'owner', password: 'default-pass-1' },
  });
  assert.equal(bootstrapDefault.status, 201);
  const defaultCookie = cookieFrom(bootstrapDefault);

  const created = await requestJson(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'second', name: 'Second space' },
  });
  assert.equal(created.status, 201);

  // The fresh second workspace has no admin account yet: bootstrap creates
  // its own local admin with the same username but a different password.
  const bootstrapSecond = await requestJson(url, 'POST', '/api/auth/bootstrap', {
    headers: ws('second'),
    body: { username: 'owner', password: 'second-pass-1' },
  });
  assert.equal(bootstrapSecond.status, 201);
  const secondCookie = cookieFrom(bootstrapSecond);

  // Passwords are per space.
  assert.equal((await requestJson(url, 'POST', '/api/auth/login', { body: { username: 'owner', password: 'default-pass-1' } })).status, 200);
  assert.equal((await requestJson(url, 'POST', '/api/auth/login', { body: { username: 'owner', password: 'second-pass-1' } })).status, 401);
  assert.equal((await requestJson(url, 'POST', '/api/auth/login', { headers: ws('second'), body: { username: 'owner', password: 'second-pass-1' } })).status, 200);
  assert.equal((await requestJson(url, 'POST', '/api/auth/login', { headers: ws('second'), body: { username: 'owner', password: 'default-pass-1' } })).status, 401);

  // Session cookies are per space: a default session is invalid in second
  // and a second session is invalid in default.
  const meDefault = await requestJson<{ actor: { kind: string } }>(url, 'GET', '/api/me', { headers: { Cookie: defaultCookie } });
  assert.equal(meDefault.status, 200);
  assert.equal(meDefault.data.actor.kind, 'admin');
  assert.equal((await requestJson(url, 'GET', '/api/me', { headers: { Cookie: defaultCookie, ...ws('second') } })).status, 401);
  assert.equal((await requestJson(url, 'GET', '/api/me', { headers: { Cookie: secondCookie, ...ws('second') } })).status, 200);
  assert.equal((await requestJson(url, 'GET', '/api/me', { headers: { Cookie: secondCookie } })).status, 401);

  // Onboarding state is per workspace.
  const sessionSecond = await requestJson<{ hasAdmin: boolean }>(url, 'GET', '/api/auth/session', {
    headers: ws('second'),
  });
  assert.equal(sessionSecond.data.hasAdmin, true);
});

test('MCP bridge targets an isolated workspace via FIXERBOARD_WORKSPACE', { timeout: 30_000 }, async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-mcp-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const running = await startTestApp(config);
  let client: Client | null = null;
  t.after(async () => {
    try {
      if (client) await client.close();
    } catch {
      // Best effort.
    }
    await running.app.close();
    cleanupDir(baseDir);
  });
  const url = running.url;

  await requestJson(url, 'POST', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'goal', title: 'Default MCP task' },
  });
  const created = await requestJson(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'second', name: 'Second space' },
  });
  assert.equal(created.status, 201);
  const secondAgent = await registerAgentHttpWithWorkspace(url, TEST_ADMIN_TOKEN, 'mcp-second', 'second');
  const secondTask = (
    await requestJson<{ task: { id: string } }>(url, 'POST', '/api/tasks', {
      token: TEST_ADMIN_TOKEN,
      headers: ws('second'),
      body: { kind: 'goal', title: 'Second MCP task' },
    })
  ).data.task;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'src', 'mcp-server.ts')],
    cwd: REPO_ROOT,
    env: {
      ...getDefaultEnvironment(),
      FIXERBOARD_BOARD_URL: url,
      FIXERBOARD_AGENT_TOKEN: secondAgent.token,
      FIXERBOARD_WORKSPACE: 'second',
    },
    stderr: 'pipe',
  });
  client = new Client({ name: 'fixerboard-ws-mcp-test', version: '0.1.0' });
  await client.connect(transport);

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    assert.ok(client);
    const raw = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const textPart = raw.content?.find((part) => part.type === 'text');
    assert.ok(textPart && textPart.type === 'text', `${name} must return text content`);
    return JSON.parse(textPart.text) as Record<string, unknown>;
  }

  const health = await callTool('board_health');
  assert.equal((health.workspace as { id: string }).id, 'second');

  const listed = await callTool('list_workspaces');
  const workspaceIds = (listed.workspaces as Array<{ id: string }>).map((item) => item.id).sort();
  assert.deepEqual(workspaceIds, ['default', 'second']);

  const tasks = await callTool('list_tasks');
  const taskIds = (tasks.tasks as Array<{ id: string }>).map((item) => item.id);
  assert.deepEqual(taskIds, [secondTask.id]);

  const createdTask = await callTool('create_task', { title: 'Created via MCP in second' });
  const createdId = (createdTask.task as { id: string }).id;
  const secondList = await requestJson<{ tasks: Array<{ id: string }> }>(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
  });
  assert.ok(secondList.data.tasks.some((task) => task.id === createdId));
  const defaultList = await requestJson<{ tasks: Array<{ id: string }> }>(url, 'GET', '/api/tasks', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(defaultList.data.tasks.some((task) => task.id === createdId), false);
  assert.equal(defaultList.data.tasks.length, 1);
});

test('WeChat bridge state and conversations are isolated per workspace', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-weixin-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const fetchImpl = (async (input: unknown) => {
    const urlText = String(input);
    let body: unknown = { ret: 0, msgs: [], get_updates_buf: '' };
    if (urlText.includes('/get_bot_qrcode')) {
      body = { qrcode: 'qr-ws-test', qrcode_img_content: 'https://example.invalid/qr-content' };
    } else if (urlText.includes('/get_qrcode_status')) {
      body = { status: 'wait' };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const app = new FixerboardApp({
    config,
    logError: () => undefined,
    weixin: { fetchImpl, qrPollIntervalMs: 20, pollIntervalMs: 20, setupTimeoutMs: 10_000 },
  });
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    cleanupDir(baseDir);
  });

  const defaultAgent = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'wx-agent');
  const defaultChat = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'group', name: 'Default wx chat', members: [{ kind: 'agent', agentId: defaultAgent.id }] },
  });
  assert.equal(defaultChat.status, 201);
  const connected = await requestJson<{ state: string; conversationId: string | null }>(url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId: defaultChat.data.conversation.id },
  });
  assert.equal(connected.status, 200);
  assert.equal(connected.data.state, 'awaiting_scan');
  assert.equal(connected.data.conversationId, defaultChat.data.conversation.id);

  await requestJson(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'second', name: 'Second space' },
  });
  const secondStatus = await requestJson<{ connected: boolean; state: string; conversationId: string | null }>(
    url,
    'GET',
    '/api/weixin/status',
    { token: TEST_ADMIN_TOKEN, headers: ws('second') },
  );
  assert.equal(secondStatus.status, 200);
  assert.equal(secondStatus.data.connected, false);
  assert.equal(secondStatus.data.state, 'disconnected');
  assert.equal(secondStatus.data.conversationId, null);

  const crossConnect = await requestJson(url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
    body: { conversationId: defaultChat.data.conversation.id },
  });
  assert.equal(crossConnect.status, 404);

  // The second workspace can bridge its own conversation independently.
  const secondAgent = await registerAgentHttpWithWorkspace(url, TEST_ADMIN_TOKEN, 'wx-agent', 'second');
  const secondChat = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
    body: { kind: 'group', name: 'Second wx chat', members: [{ kind: 'agent', agentId: secondAgent.id }] },
  });
  assert.equal(secondChat.status, 201);
  const secondConnected = await requestJson<{ state: string; conversationId: string | null }>(url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
    body: { conversationId: secondChat.data.conversation.id },
  });
  assert.equal(secondConnected.status, 200);
  assert.equal(secondConnected.data.state, 'awaiting_scan');
  assert.equal(secondConnected.data.conversationId, secondChat.data.conversation.id);
  const defaultStatus = await requestJson<{ conversationId: string | null }>(url, 'GET', '/api/weixin/status', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(defaultStatus.data.conversationId, defaultChat.data.conversation.id);
});

test('startup resumes persisted WeChat bridges in all workspaces once without an API request to the non-default space', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-weixin-startup-');
  const dataDir = path.join(baseDir, 'data');
  const config = buildTestConfig({ dataDir });
  const polledCursors: string[] = [];
  let sentCount = 0;
  const fetchImpl = (async (input: unknown, init?: { body?: unknown }) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : (input as { url: string }).url;
    const url = new URL(rawUrl);
    let body: Record<string, unknown> = {};
    if (init?.body !== undefined && init?.body !== null) {
      try {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    if (url.pathname === '/ilink/bot/getupdates') {
      const cursor = typeof body.get_updates_buf === 'string' ? body.get_updates_buf : '';
      polledCursors.push(cursor);
      return new Response(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: cursor }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/ilink/bot/sendmessage') {
      sentCount += 1;
      return new Response(JSON.stringify({ ret: 0, errmsg: '' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ status: 'wait' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const weixin = {
    fetchImpl,
    pollIntervalMs: 10_000,
    longPollTimeoutMs: 100,
    timeoutMs: 500,
    retryDelayMs: 10_000,
    backoffDelayMs: 10_000,
  };
  let app = new FixerboardApp({ config, logError: () => undefined, weixin });
  let url = (await app.listen()).url;
  t.after(async () => {
    await app.close().catch(() => undefined);
    cleanupDir(baseDir);
  });

  const defaultAgent = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'wx-default');
  const defaultConversation = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'group', name: 'Default bridge room', members: [{ kind: 'agent', agentId: defaultAgent.id }] },
  });
  assert.equal(defaultConversation.status, 201, defaultConversation.text);
  const created = await requestJson(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'second', name: 'Second space' },
  });
  assert.equal(created.status, 201, created.text);
  const secondAgent = await registerAgentHttpWithWorkspace(url, TEST_ADMIN_TOKEN, 'wx-second', 'second');
  const secondConversation = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
    headers: ws('second'),
    body: { kind: 'group', name: 'Second bridge room', members: [{ kind: 'agent', agentId: secondAgent.id }] },
  });
  assert.equal(secondConversation.status, 201, secondConversation.text);

  const rowNow = Date.now();
  const insertBridge = (store: BoardStore, conversationId: string, botId: string, cursor: string): void => {
    store.run(
      `INSERT INTO weixin_bridge
        (id, conversation_id, bot_id, bot_token, owner_user_id, api_base_url, context_token, updates_cursor, outbound_cursor, connected_at_ms, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`,
      conversationId,
      botId,
      `mock-bot-token-${botId}`,
      'mock-owner',
      'https://ilinkai.weixin.qq.com',
      cursor,
      rowNow,
      new Date(rowNow).toISOString(),
    );
  };
  insertBridge(app.store, defaultConversation.data.conversation.id, 'bot-default', 'cursor-default');
  insertBridge(app.workspaceRuntime('second').store, secondConversation.data.conversation.id, 'bot-second', 'cursor-second');

  await app.close();
  polledCursors.length = 0;
  sentCount = 0;
  app = new FixerboardApp({ config, logError: () => undefined, weixin });
  url = (await app.listen()).url;

  // No request has been made to the second workspace yet: startup itself must
  // open and resume its persisted bridge along with the default workspace.
  await waitFor(
    () => polledCursors.includes('cursor-default') && polledCursors.includes('cursor-second'),
    'startup resumes both workspace bridges',
  );
  assert.equal(sentCount, 0, 'local mock must not send messages');

  // Re-calling resume on an already running bridge must not add a second poll loop.
  app.workspaceRuntime('second').weixin.resume();
  await sleep(100);
  assert.equal(polledCursors.filter((cursor) => cursor === 'cursor-default').length, 1);
  assert.equal(polledCursors.filter((cursor) => cursor === 'cursor-second').length, 1);
  assert.equal(sentCount, 0);

  const defaultStatus = await requestJson<{ connected: boolean; conversationId: string | null }>(
    url,
    'GET',
    '/api/weixin/status',
    { token: TEST_ADMIN_TOKEN },
  );
  assert.equal(defaultStatus.data.connected, true);
  assert.equal(defaultStatus.data.conversationId, defaultConversation.data.conversation.id);
  const secondStatus = await requestJson<{ connected: boolean; conversationId: string | null }>(
    url,
    'GET',
    '/api/weixin/status',
    { token: TEST_ADMIN_TOKEN, headers: ws('second') },
  );
  assert.equal(secondStatus.data.connected, true);
  assert.equal(secondStatus.data.conversationId, secondConversation.data.conversation.id);
});

test('context baselines are per workspace', async (t) => {
  const baseDir = makeTempDir('fixerboard-ws-context-');
  const workspaceRoot = path.join(baseDir, 'workspace');
  const dataDir = path.join(baseDir, 'data');
  mkdirSync(workspaceRoot, { recursive: true });
  const notesPath = path.join(workspaceRoot, 'notes.txt');
  writeFileSync(notesPath, 'shared file v1\n');
  const config = buildTestConfig({ dataDir, workspaceRoot });
  const running = await startTestApp(config);
  t.after(async () => {
    await running.app.close();
    cleanupDir(baseDir);
  });
  const url = running.url;
  const defaultAgent = await registerAgentHttp(url, TEST_ADMIN_TOKEN, 'ctx-agent');
  await requestJson(url, 'POST', '/api/workspaces', {
    token: TEST_ADMIN_TOKEN,
    body: { id: 'second', name: 'Second space' },
  });
  const secondAgent = await registerAgentHttpWithWorkspace(url, TEST_ADMIN_TOKEN, 'ctx-agent', 'second');

  const defaultRead = await requestJson<{ status: string; hash: string }>(url, 'POST', '/api/context/read', {
    token: defaultAgent.token,
    body: { path: 'notes.txt' },
  });
  assert.equal(defaultRead.data.status, 'full');
  await requestJson(url, 'POST', '/api/context/ack', {
    token: defaultAgent.token,
    body: { path: 'notes.txt', hash: defaultRead.data.hash },
  });
  const defaultUnchanged = await requestJson<{ status: string }>(url, 'POST', '/api/context/read', {
    token: defaultAgent.token,
    body: { path: 'notes.txt' },
  });
  assert.equal(defaultUnchanged.data.status, 'unchanged');

  // The second workspace's agent has no baseline yet: full content again,
  // not "unchanged", even though the file and default baseline match.
  const secondRead = await requestJson<{ status: string; content: string; hash: string }>(url, 'POST', '/api/context/read', {
    token: secondAgent.token,
    headers: ws('second'),
    body: { path: 'notes.txt' },
  });
  assert.equal(secondRead.data.status, 'full');
  assert.equal(secondRead.data.content, 'shared file v1\n');
  const secondAck = await requestJson<{ version: number }>(url, 'POST', '/api/context/ack', {
    token: secondAgent.token,
    headers: ws('second'),
    body: { path: 'notes.txt', hash: secondRead.data.hash },
  });
  assert.equal(secondAck.data.version, 1);
  const secondState = await requestJson<{ states: Array<{ acknowledgedVersion: number }> }>(url, 'GET', '/api/context/state', {
    token: secondAgent.token,
    headers: ws('second'),
  });
  assert.equal(secondState.data.states[0]?.acknowledgedVersion, 1);
});
