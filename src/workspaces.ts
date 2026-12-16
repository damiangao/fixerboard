import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { AccountService, ADMIN_TOKEN_HASH_KEY } from './auth.ts';
import { BoardService } from './board.ts';
import { ChatService } from './chat.ts';
import { ContextService } from './context.ts';
import { conflict } from './errors.ts';
import { OffclockService } from './offclock.ts';
import {
  BoardStore,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_NAME,
  WORKSPACE_ID_PATTERN,
} from './store.ts';
import type { WorkspaceMeta } from './store.ts';
import { WeixinBridgeService } from './weixin.ts';
import type { WeixinBridgeOptions } from './weixin.ts';

// V2 Step A: one isolated SQLite database (and therefore one full set of
// dedicated stores/services) per board workspace. The default workspace is
// the original V1 database at <dataDir>/fixerboard.sqlite, opened exactly
// as before, so legacy calls without a workspace header keep working with no
// data move. Every other workspace gets its own database at
// <dataDir>/workspaces/<id>.sqlite with its own users/agents/tasks/mail/chat
// /events/context/weixin rows; nothing is shared between the databases
// except the deployment admin bearer token hash, which is cloned into each
// new workspace at creation so the single FIXERBOARD_ADMIN_TOKEN (or the
// generated token file) keeps authenticating as admin in every workspace.
// Agent tokens and human sessions are per workspace by construction: they
// are hashes/rows in that workspace's own database only.

export interface WorkspaceRuntime {
  meta: WorkspaceMeta;
  store: BoardStore;
  board: BoardService;
  chat: ChatService;
  accounts: AccountService;
  offclock: OffclockService;
  context: ContextService;
  weixin: WeixinBridgeService;
}

export interface WorkspaceRuntimeParams {
  dataDir: string;
  version: string;
  workspaceRoot?: string;
  contextMaxBytes: number;
  defaultLeaseSeconds: number;
  now?: () => number;
  weixin?: WeixinBridgeOptions;
}

/** Database file name (relative to the data directory) for one workspace. */
export function workspaceDbFileName(workspaceId: string): string {
  if (workspaceId === DEFAULT_WORKSPACE_ID) return 'fixerboard.sqlite';
  return `workspaces/${workspaceId}.sqlite`;
}

export interface WorkspaceDbFileIdentity {
  dev: number;
  ino: number;
}

function workspaceDbFilePaths(dataDir: string, workspaceId: string): string[] {
  const base = path.join(dataDir, workspaceDbFileName(workspaceId));
  return [base, `${base}-wal`, `${base}-shm`, `${base}-journal`];
}

/**
 * Record the exact inodes of a newly created workspace database and its
 * SQLite sidecars. Cleanup only unlinks paths whose current inode still
 * matches this snapshot, so a later replacement by another process is never
 * deleted.
 */
export function snapshotWorkspaceDbFiles(dataDir: string, workspaceId: string): Map<string, WorkspaceDbFileIdentity> {
  const snapshot = new Map<string, WorkspaceDbFileIdentity>();
  if (dataDir === ':memory:') return snapshot;
  for (const filePath of workspaceDbFilePaths(dataDir, workspaceId)) {
    try {
      const info = lstatSync(filePath);
      if (info.isFile()) snapshot.set(filePath, { dev: info.dev, ino: info.ino });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return snapshot;
}

/** Remove only identity-verified files captured by snapshotWorkspaceDbFiles. */
export function removeWorkspaceDbFiles(
  dataDir: string,
  workspaceId: string,
  identities: Map<string, WorkspaceDbFileIdentity>,
): void {
  if (dataDir === ':memory:') return;
  const allowedPaths = new Set(workspaceDbFilePaths(dataDir, workspaceId));
  for (const [filePath, identity] of identities) {
    if (!allowedPaths.has(filePath)) continue;
    try {
      const current = lstatSync(filePath);
      if (!current.isFile()) continue;
      if (current.dev !== identity.dev || current.ino !== identity.ino) continue;
      unlinkSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function matchingWorkspaceDbEntries(dataDir: string, workspaceId: string): { expectedName: string; matches: string[] } {
  const fullPath = path.join(dataDir, workspaceDbFileName(workspaceId));
  const directory = path.dirname(fullPath);
  const expectedName = path.basename(fullPath);
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { expectedName, matches: [] };
    throw error;
  }
  // Only the database itself and SQLite's real sidecars participate in
  // conflict detection. Ordinary backups such as `fixerboard.sqlite-backup`
  // or `second.sqlite.bak` are unrelated files and must not block opening.
  const lowerBase = expectedName.toLowerCase();
  const realNames = new Set([
    lowerBase,
    `${lowerBase}-wal`,
    `${lowerBase}-shm`,
    `${lowerBase}-journal`,
  ]);
  const matches = entries.filter((entry) => realNames.has(entry.toLowerCase()));
  return { expectedName, matches };
}

/**
 * Reject creating a workspace when any database file (or sidecar) that is
 * case-insensitively equivalent already exists on disk. Existing files are
 * never renamed, reused, or deleted: adopting an orphan database would
 * silently mix its data into the new workspace.
 */
export function assertWorkspaceDbFileAbsent(dataDir: string, workspaceId: string): void {
  if (dataDir === ':memory:') return;
  const { expectedName, matches } = matchingWorkspaceDbEntries(dataDir, workspaceId);
  if (matches.length > 0) {
    throw conflict(
      'workspace_db_conflict',
      `Workspace database file already exists for ${workspaceId}: ${matches.join(', ')} (expected ${expectedName})`,
    );
  }
}

/**
 * Existing workspaces keep their original exact-cased file names (including
 * pre-existing mixed-case ids). A file whose case differs from the expected
 * name is a directory conflict, not an invitation to open a shared database
 * on case-insensitive filesystems.
 */
function assertWorkspaceDbFileUsable(dataDir: string, workspaceId: string): void {
  if (dataDir === ':memory:') return;
  const { expectedName, matches } = matchingWorkspaceDbEntries(dataDir, workspaceId);
  if (matches.length === 0) return;
  const allowed = new Set([
    expectedName,
    `${expectedName}-wal`,
    `${expectedName}-shm`,
    `${expectedName}-journal`,
  ]);
  const unexpected = matches.filter((entry) => !allowed.has(entry));
  if (unexpected.length > 0) {
    throw conflict(
      'workspace_db_conflict',
      `Workspace database file name conflicts with ${workspaceId}: expected ${expectedName}, found ${unexpected.join(', ')}`,
    );
  }
}

export function isValidWorkspaceId(value: string): boolean {
  return value.length >= 1 && value.length <= 64 && WORKSPACE_ID_PATTERN.test(value);
}

/** Generate a random workspace id for clients that only supply a name. */
export function generateWorkspaceId(): string {
  return `ws-${randomBytes(4).toString('hex')}`;
}

export function defaultWorkspaceMeta(): WorkspaceMeta {
  return { id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME, createdAt: new Date().toISOString(), isDefault: true };
}

/**
 * Open (creating if needed) the dedicated store set for one workspace.
 * `defaultStore` is only read for the admin-token-hash clone; it is never
 * written by this function. Opening is idempotent: BoardStore inserts the
 * workspace's own catalog row with INSERT OR IGNORE.
 */
export function createWorkspaceRuntime(
  meta: WorkspaceMeta,
  params: WorkspaceRuntimeParams,
  defaultStore: BoardStore | null,
): WorkspaceRuntime {
  const now = params.now ?? (() => Date.now());
  assertWorkspaceDbFileUsable(params.dataDir, meta.id);
  const store = new BoardStore(params.dataDir, workspaceDbFileName(meta.id), {
    id: meta.id,
    name: meta.name,
    createdAt: meta.createdAt,
    isDefault: meta.isDefault,
  });
  try {
    if (meta.id !== DEFAULT_WORKSPACE_ID) {
      // The admin bearer token is a deployment credential, not per-space
      // data: clone its hash (never the raw token) so the same token works
      // as admin in the new workspace. Human accounts, sessions, and agent
      // tokens are NOT cloned and remain isolated per workspace.
      const adminHash = defaultStore?.getSetting(ADMIN_TOKEN_HASH_KEY);
      if (adminHash) store.setSetting(ADMIN_TOKEN_HASH_KEY, adminHash);
    }
    const accounts = new AccountService(store, { now });
    const board = new BoardService(store, {
      now,
      defaultLeaseSeconds: params.defaultLeaseSeconds,
    });
    const chat = new ChatService(store, { now });
    board.setChatSummaryProvider((agentId, nowMs) => chat.getChatSummary(agentId, nowMs));
    const offclock = new OffclockService(store, board, { now });
    const context = new ContextService(store, {
      workspaceRoot: params.workspaceRoot,
      dataDir: params.dataDir,
      maxBytes: params.contextMaxBytes,
      now,
    });
    const weixin = new WeixinBridgeService(store, chat, params.version, {
      now,
      ...(params.weixin ?? {}),
    });
    return { meta, store, board, chat, accounts, offclock, context, weixin };
  } catch (error) {
    store.close();
    throw error;
  }
}
