import { existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- V2 Step A board-workspace catalog. The default (V1) workspace row is
-- inserted idempotently by BoardStore so an existing V1 database keeps
-- working with no data move; each additional workspace also records its
-- own row in its own database. OffclockApp reads the global catalog
-- from the default workspace's database only.
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  role TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  token_rotated_at TEXT NOT NULL,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'pending', 'disabled')),
  actor_agent_id TEXT UNIQUE REFERENCES agents(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  password_updated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_users_actor_agent ON users(actor_agent_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  remember INTEGER NOT NULL DEFAULT 1 CHECK (remember IN (0, 1)),
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS member_invites (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_member_invites_user ON member_invites(user_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('goal', 'task')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'blocked', 'review', 'done', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  parent_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('admin', 'agent')),
  created_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  assignee_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  claimed_at TEXT,
  lease_expires_at INTEGER,
  lease_seconds INTEGER,
  lease_token TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  submitted_at TEXT,
  completed_at TEXT,
  completed_by_name TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_agent_id);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);

CREATE INDEX IF NOT EXISTS idx_task_dependencies_dep ON task_dependencies(depends_on_task_id);

CREATE TABLE IF NOT EXISTS task_progress (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('admin', 'agent')),
  actor_agent_id TEXT,
  actor_name TEXT NOT NULL,
  message TEXT NOT NULL,
  progress INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_progress_task ON task_progress(task_id, id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  reply_to_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  sender_kind TEXT NOT NULL CHECK (sender_kind IN ('admin', 'agent')),
  sender_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  sender_name TEXT NOT NULL,
  recipient_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  acked_at TEXT,
  acked_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient_agent_id, acked_at, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'board' CHECK (visibility IN ('board', 'private')),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('admin', 'agent', 'system')),
  actor_agent_id TEXT,
  actor_name TEXT NOT NULL,
  task_id TEXT,
  message_id TEXT,
  related_agent_id TEXT,
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_visibility ON events(visibility, related_agent_id);

CREATE TABLE IF NOT EXISTS context_states (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  acknowledged_version INTEGER NOT NULL,
  acknowledged_hash TEXT,
  acknowledged_snapshot_id INTEGER,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  acknowledged_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, path)
);

CREATE TABLE IF NOT EXISTS context_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  hash TEXT,
  content TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (agent_id, path, version)
);

CREATE INDEX IF NOT EXISTS idx_context_snapshots_path ON context_snapshots(agent_id, path, version);

CREATE TABLE IF NOT EXISTS context_pending (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('content', 'deleted')),
  hash TEXT,
  content TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  base_version INTEGER NOT NULL,
  forced INTEGER NOT NULL DEFAULT 0 CHECK (forced IN (0, 1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, path)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, actor_key, key)
);

CREATE TABLE IF NOT EXISTS chat_conversations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
  name TEXT,
  created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('admin', 'agent')),
  created_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_members (
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  member_key TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('admin', 'agent')),
  actor_agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  actor_name TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, member_key)
);

CREATE INDEX IF NOT EXISTS idx_chat_members_conversation ON chat_members(conversation_id);
CREATE INDEX IF NOT EXISTS idx_chat_members_key ON chat_members(member_key, conversation_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  sender_kind TEXT NOT NULL CHECK (sender_kind IN ('admin', 'agent')),
  sender_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  sender_name TEXT NOT NULL,
  body TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation ON chat_messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_chat_messages_task ON chat_messages(task_id);

CREATE TABLE IF NOT EXISTS chat_mentions (
  message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  member_key TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('admin', 'agent')),
  actor_agent_id TEXT,
  actor_name TEXT NOT NULL,
  PRIMARY KEY (message_id, member_key)
);

CREATE INDEX IF NOT EXISTS idx_chat_mentions_member ON chat_mentions(member_key, conversation_id);

CREATE TABLE IF NOT EXISTS chat_reads (
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  member_key TEXT NOT NULL,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, member_key)
);

CREATE TABLE IF NOT EXISTS weixin_bridge (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  bot_token TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  api_base_url TEXT NOT NULL,
  context_token TEXT,
  updates_cursor TEXT NOT NULL DEFAULT '',
  outbound_cursor INTEGER NOT NULL DEFAULT 0,
  connected_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weixin_seen_messages (
  message_key TEXT PRIMARY KEY,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_weixin_seen_direction ON weixin_seen_messages(direction, created_at);
`;

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export const DEFAULT_WORKSPACE_ID = 'default';
export const DEFAULT_WORKSPACE_NAME = 'Default';
/** Explicit REST/MCP targeting header. Absent = default (legacy) workspace. */
export const WORKSPACE_HEADER_NAME = 'x-offclock-workspace';
// Legacy header name from before the rename; accepted as a fallback.
export const LEGACY_WORKSPACE_HEADER_NAME = 'x-fixerboard-workspace';
export const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface WorkspaceMeta {
  id: string;
  name: string;
  createdAt: string;
  isDefault: boolean;
}

export interface WorkspaceInit {
  id: string;
  name: string;
  createdAt?: string;
  isDefault?: boolean;
}

export const DEFAULT_DB_FILE_NAME = 'offclock.sqlite';
export const LEGACY_DB_FILE_NAME = 'fixerboard.sqlite';

/**
 * Move a pre-rename database (and its SQLite sidecars) to the new
 * file name so an upgrade keeps its data instead of starting an
 * empty board. Best effort: when a rename fails the legacy file is
 * opened under its old name instead, so data is preserved either way.
 */
export function migrateLegacyDbFile(dataDir: string, dbFileName: string): void {
  if (dataDir === ':memory:' || dbFileName !== DEFAULT_DB_FILE_NAME) return;
  const nextPath = path.join(dataDir, dbFileName);
  const legacyPath = path.join(dataDir, LEGACY_DB_FILE_NAME);
  if (existsSync(nextPath) || !existsSync(legacyPath)) return;
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const from = `${legacyPath}${suffix}`;
    if (!existsSync(from)) continue;
    try {
      renameSync(from, `${nextPath}${suffix}`);
    } catch {
      // Keep using the legacy file under its old name.
      return;
    }
  }
}

/** Resolve the database path on disk, preferring the new name. */
export function resolveDbPath(dataDir: string, dbFileName: string = DEFAULT_DB_FILE_NAME): string {
  if (dataDir === ':memory:') return ':memory:';
  const nextPath = path.join(dataDir, dbFileName);
  if (dbFileName !== DEFAULT_DB_FILE_NAME) return nextPath;
  if (existsSync(nextPath)) return nextPath;
  const legacyPath = path.join(dataDir, LEGACY_DB_FILE_NAME);
  return existsSync(legacyPath) ? legacyPath : nextPath;
}

export class BoardStore {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly dbPath: string;
  private txDepth = 0;
  private closed = false;

  constructor(dataDir: string, dbFileName: string = DEFAULT_DB_FILE_NAME, workspace?: WorkspaceInit) {
    this.dataDir = dataDir;
    if (dataDir !== ':memory:') {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      migrateLegacyDbFile(dataDir, dbFileName);
    }
    this.dbPath = resolveDbPath(dataDir, dbFileName);
    if (dataDir !== ':memory:') {
      // Non-default workspaces live in a workspaces/ subdirectory of the
      // data directory; make sure its parent exists before opening SQLite.
      mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.db.prepare('PRAGMA journal_mode = WAL').get();
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
      this.db.exec(SCHEMA_SQL);
      this.migrateUsersPendingStatus();
      this.ensureWorkspaceRow(workspace);
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // Preserve the initialization failure.
      }
      this.closed = true;
      throw error;
    }
  }

  /**
   * Idempotent V2 catalog row for this database. Reopening a V1 database
   * (or a V2 second-workspace database) never duplicates or rewrites it:
   * INSERT OR IGNORE keeps the original name/created_at.
   */
  private ensureWorkspaceRow(workspace?: WorkspaceInit): void {
    const id = workspace?.id ?? DEFAULT_WORKSPACE_ID;
    const name = workspace?.name ?? DEFAULT_WORKSPACE_NAME;
    const isDefault = workspace?.isDefault ?? (id === DEFAULT_WORKSPACE_ID);
    const createdAt = workspace?.createdAt ?? new Date().toISOString();
    this.run(
      'INSERT OR IGNORE INTO workspaces (id, name, created_at, is_default) VALUES (?, ?, ?, ?)',
      id,
      name,
      createdAt,
      isDefault ? 1 : 0,
    );
  }

  listWorkspaces(): WorkspaceMeta[] {
    const rows = this.all<{ id: string; name: string; created_at: string; is_default: number }>(
      'SELECT id, name, created_at, is_default FROM workspaces ORDER BY is_default DESC, created_at ASC, id ASC',
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      isDefault: row.is_default === 1,
    }));
  }

  addWorkspace(meta: WorkspaceMeta): void {
    this.run(
      'INSERT INTO workspaces (id, name, created_at, is_default) VALUES (?, ?, ?, ?)',
      meta.id,
      meta.name,
      meta.createdAt,
      meta.isDefault ? 1 : 0,
    );
  }

  /**
   * Legacy databases created before self-registration have a CHECK constraint
   * that rejects the `pending` user status. Rebuild that table in place while
   * preserving rows and child references; fresh databases already allow it.
   */
  private migrateUsersPendingStatus(): void {
    const table = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'")
      .get() as { sql?: string } | undefined;
    if (!table?.sql || table.sql.includes("'pending'")) return;
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`
          CREATE TABLE users_pending_migration (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL COLLATE NOCASE UNIQUE,
            display_name TEXT NOT NULL,
            password_hash TEXT,
            role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'pending', 'disabled')),
            actor_agent_id TEXT UNIQUE REFERENCES agents(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            password_updated_at TEXT
          );
          INSERT INTO users_pending_migration (
            id, username, display_name, password_hash, role, status, actor_agent_id,
            created_at, updated_at, password_updated_at
          )
          SELECT id, username, display_name, password_hash, role, status, actor_agent_id,
                 created_at, updated_at, password_updated_at
          FROM users;
          DROP TABLE users;
          ALTER TABLE users_pending_migration RENAME TO users;
          CREATE INDEX IF NOT EXISTS idx_users_actor_agent ON users(actor_agent_id);
        `);
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Preserve the original migration failure.
        }
        throw error;
      }
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...params);
    return row as unknown as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  run(sql: string, ...params: SQLInputValue[]): RunResult {
    const result = this.db.prepare(sql).run(...params);
    return {
      changes: Number(result.changes),
      lastInsertRowid: Number(result.lastInsertRowid),
    };
  }

  getSetting(key: string): string | undefined {
    const row = this.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
    return row?.value;
  }

  /** Linked human/member identity for an internal actor row (agents table). */
  getUserByActorAgentId(actorAgentId: string): { id: string; username: string; role: 'admin' | 'member' } | undefined {
    const row = this.get<{ id: string; username: string; role: 'admin' | 'member' }>(
      'SELECT id, username, role FROM users WHERE actor_agent_id = ?',
      actorAgentId,
    );
    return row;
  }

  setSetting(key: string, value: string): void {
    this.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value,
    );
  }

  deleteSetting(key: string): void {
    this.run('DELETE FROM settings WHERE key = ?', key);
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
