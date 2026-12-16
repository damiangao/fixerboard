import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FixerboardApp } from '../src/app.ts';
import { BoardService, adminActor } from '../src/board.ts';
import type { Actor } from '../src/board.ts';
import { ensureAdminToken } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import type { BoardConfig } from '../src/config.ts';
import { BoardStore } from '../src/store.ts';

export const TEST_ADMIN_TOKEN = 'test-admin-token-1234567890';
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function makeTempDir(prefix = 'fixerboard-test-'): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function buildTestConfig(options: {
  dataDir: string;
  workspaceRoot?: string;
  adminToken?: string | null;
  contextMaxBytes?: number;
  defaultLeaseSeconds?: number;
}): BoardConfig {
  const env: NodeJS.ProcessEnv = {
    FIXERBOARD_DATA_DIR: options.dataDir,
    FIXERBOARD_HOST: '127.0.0.1',
    FIXERBOARD_PORT: '0',
  };
  if (options.adminToken !== null) env.FIXERBOARD_ADMIN_TOKEN = options.adminToken ?? TEST_ADMIN_TOKEN;
  if (options.workspaceRoot) env.FIXERBOARD_WORKSPACE_ROOT = options.workspaceRoot;
  if (options.contextMaxBytes !== undefined) env.FIXERBOARD_CONTEXT_MAX_BYTES = String(options.contextMaxBytes);
  if (options.defaultLeaseSeconds !== undefined) env.FIXERBOARD_LEASE_SECONDS_DEFAULT = String(options.defaultLeaseSeconds);
  return loadConfig(env);
}

export interface RunningApp {
  app: FixerboardApp;
  url: string;
  port: number;
}

export async function startTestApp(config: BoardConfig): Promise<RunningApp> {
  const app = new FixerboardApp({ config, logError: () => undefined });
  const { url, port } = await app.listen();
  return { app, url, port };
}

export interface HttpResponse<T = unknown> {
  status: number;
  data: T;
  headers: Headers;
  text: string;
}

export async function requestJson<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  apiPath: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<HttpResponse<T>> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${apiPath}`, init);
  const text = await response.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: response.status, data: data as T, headers: response.headers, text };
}

export async function registerAgentHttp(baseUrl: string, adminToken: string, name: string, role = 'worker'): Promise<{ id: string; name: string; token: string }> {
  const response = await requestJson<{ agent: { id: string; name: string; role: string }; token: string }>(
    baseUrl,
    'POST',
    '/api/agents/register',
    { token: adminToken, body: { name, role } },
  );
  if (response.status !== 201) throw new Error(`registerAgentHttp failed: ${response.status} ${response.text}`);
  return { id: response.data.agent.id, name: response.data.agent.name, token: response.data.token };
}

export interface DomainFixture {
  dataDir: string;
  store: BoardStore;
  service: BoardService;
  admin: Actor;
  advance(ms: number): void;
  now(): number;
  register(name: string, role?: string): { actor: Actor; token: string; agentId: string };
  cleanup(): void;
}

export function makeDomain(options: { now?: number; defaultLeaseSeconds?: number } = {}): DomainFixture {
  const dataDir = makeTempDir('fixerboard-domain-');
  const store = new BoardStore(dataDir);
  ensureAdminToken(store, dataDir, TEST_ADMIN_TOKEN);
  let clock = options.now ?? 1_700_000_000_000;
  const nowFn = () => clock;
  const service = new BoardService(store, {
    now: nowFn,
    defaultLeaseSeconds: options.defaultLeaseSeconds ?? 900,
  });
  const admin = adminActor();
  return {
    dataDir,
    store,
    service,
    admin,
    advance(ms: number) {
      clock += ms;
    },
    now() {
      return clock;
    },
    register(name: string, role = 'worker') {
      const result = service.registerAgent(admin, { name, role });
      const actor = service.authenticate(result.token);
      if (!actor || actor.kind !== 'agent') throw new Error('Registered agent did not authenticate');
      return { actor, token: result.token, agentId: result.agent.id };
    },
    cleanup() {
      try {
        store.close();
      } catch {
        // Ignore double close.
      }
      cleanupDir(dataDir);
    },
  };
}
