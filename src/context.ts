import { constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { createTwoFilesPatch } from 'diff';
import type { Actor, AgentActor } from './board.ts';
import type { BoardStore } from './store.ts';
import { HttpError, conflict, forbidden, notFound, validationError } from './errors.ts';
import { DEFAULT_CONTEXT_MAX_BYTES } from './config.ts';
import { iso, isRecord, sha256Hex } from './util.ts';

const BLOCKED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.offclock',
  '.fixerboard', // legacy data directory name from before the rename
  '.ssh',
  '.aws',
  '.gnupg',
  '.secrets',
  'secrets',
  '.docker',
  '.kube',
]);

const BLOCKED_NAMES = new Set([
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.htpasswd',
  '.envrc',
  'credentials.json',
  'secrets.json',
  'secret.json',
  'service-account.json',
  'service_account.json',
  'kubeconfig',
]);

const BLOCKED_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.p8',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ppk',
]);

const BLOCKED_KEY_PREFIXES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'];
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function isBlockedRelativePath(relativePath: string): boolean {
  const segments = relativePath.toLowerCase().split('/').filter(Boolean);
  for (const segment of segments) {
    if (BLOCKED_SEGMENTS.has(segment)) return true;
    if (BLOCKED_NAMES.has(segment)) return true;
    if (segment === '.env' || segment.startsWith('.env.') || segment.endsWith('.env')) return true;
    if (BLOCKED_KEY_PREFIXES.some((prefix) => segment === prefix || segment.startsWith(`${prefix}.`))) return true;
    const ext = path.posix.extname(segment);
    if (ext && BLOCKED_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

export interface ContextServiceOptions {
  workspaceRoot?: string;
  dataDir?: string;
  maxBytes?: number;
  now?: () => number;
  /** Test seam run after fstat and before reading; never configured by the server. */
  afterStat?: (realPath: string) => void | Promise<void>;
}

export interface ContextStateRow {
  agent_id: string;
  path: string;
  acknowledged_version: number;
  acknowledged_hash: string | null;
  acknowledged_snapshot_id: number | null;
  is_deleted: number;
  acknowledged_at: string;
  updated_at: string;
}

interface PendingRow {
  agent_id: string;
  path: string;
  kind: 'content' | 'deleted';
  hash: string | null;
  content: string | null;
  size: number;
  base_version: number;
  forced: number;
  created_at: string;
}

interface SnapshotRow {
  id: number;
  agent_id: string;
  path: string;
  version: number;
  hash: string | null;
  content: string | null;
  size: number;
  is_deleted: number;
  created_at: string;
}

export interface ContextStatePublic {
  path: string;
  acknowledgedVersion: number;
  acknowledgedHash: string | null;
  deleted: boolean;
  acknowledgedAt: string;
  updatedAt: string;
  snapshotCount: number;
}

export type ContextAcknowledgement =
  | { kind: 'content'; path: string; hash: string }
  | { kind: 'deleted'; path: string; baseVersion: number };

export interface ContextReadResult {
  status: 'full' | 'unchanged' | 'changed' | 'deleted';
  path: string;
  hash: string | null;
  size: number;
  baseVersion: number;
  acknowledgedVersion: number | null;
  baseHash: string | null;
  acknowledged: boolean;
  needsAck: boolean;
  forced: boolean;
  acknowledgement: ContextAcknowledgement | null;
  message: string;
  content?: string;
  diff?: string;
  deleted?: boolean;
}

export interface ContextAckResult {
  acked: true;
  alreadyAcked: boolean;
  path: string;
  hash: string | null;
  version: number;
  deleted: boolean;
  acknowledgedAt: string;
}

type FileInspection =
  | { exists: false }
  | { exists: true; content: string; hash: string; size: number };

export class ContextService {
  readonly store: BoardStore;
  readonly workspaceRoot: string | null;
  readonly maxBytes: number;
  private readonly now: () => number;
  private readonly afterStat?: (realPath: string) => void | Promise<void>;
  private readonly deniedPrefixes: string[];
  private readonly deniedRelativePrefixes: string[];

  constructor(store: BoardStore, options: ContextServiceOptions = {}) {
    this.store = store;
    this.maxBytes = options.maxBytes ?? DEFAULT_CONTEXT_MAX_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.afterStat = options.afterStat;
    this.deniedPrefixes = [];
    this.deniedRelativePrefixes = [];
    if (options.workspaceRoot) {
      const rootReal = realpathSync(options.workspaceRoot);
      if (!statSync(rootReal).isDirectory()) {
        throw new Error(`Workspace root is not a directory: ${options.workspaceRoot}`);
      }
      this.workspaceRoot = rootReal;
      if (options.dataDir) {
        const resolvedData = path.resolve(options.dataDir);
        let realData: string | null = null;
        try {
          realData = realpathSync(resolvedData);
        } catch {
          realData = null;
        }
        const dataCandidates = [resolvedData, ...(realData ? [realData] : [])];
        for (const candidate of dataCandidates) {
          if (candidate === rootReal) {
            throw new Error('OFFCLOCK_DATA_DIR must not be the same directory as OFFCLOCK_WORKSPACE_ROOT');
          }
          if (candidate.startsWith(`${rootReal}${path.sep}`)) {
            this.deniedPrefixes.push(candidate);
            const relative = path.relative(rootReal, candidate).split(path.sep).join('/');
            if (relative && !this.deniedRelativePrefixes.includes(relative)) {
              this.deniedRelativePrefixes.push(relative);
            }
          }
        }
      }
    } else {
      this.workspaceRoot = null;
    }
  }

  get enabled(): boolean {
    return this.workspaceRoot !== null;
  }

  private requireEnabled(): asserts this is this & { workspaceRoot: string } {
    if (!this.workspaceRoot) {
      throw new HttpError(
        503,
        'context_disabled',
        'Context sync is disabled. Set OFFCLOCK_WORKSPACE_ROOT on the server to enable it.',
      );
    }
  }

  private requireAgent(actor: Actor): asserts actor is AgentActor {
    if (actor.kind !== 'agent') throw forbidden('Context read and acknowledgement require an agent token');
  }

  private pathNotAllowed(message: string): HttpError {
    return new HttpError(403, 'path_not_allowed', message);
  }

  private normalizeRelativePath(raw: unknown): string {
    if (typeof raw !== 'string') throw validationError('path must be a string');
    if (raw.trim().length === 0) throw validationError('path must not be empty');
    if (raw.length > 1024) throw validationError('path must be at most 1024 characters');
    if (raw.includes('\0')) throw this.pathNotAllowed('Path contains a NUL byte');
    const slashNormalized = raw.replaceAll('\\', '/');
    if (slashNormalized.startsWith('/') || /^[A-Za-z]:\//.test(slashNormalized)) {
      throw this.pathNotAllowed('Absolute paths are not allowed');
    }
    const segments = slashNormalized.split('/').filter((segment) => segment !== '' && segment !== '.');
    if (segments.length === 0) throw validationError('path must identify a file');
    if (segments.some((segment) => segment === '..')) {
      throw this.pathNotAllowed('Path traversal outside the workspace root is not allowed');
    }
    return segments.join('/');
  }

  private isDeniedRealPath(realPath: string): boolean {
    for (const prefix of this.deniedPrefixes) {
      if (realPath === prefix || realPath.startsWith(`${prefix}${path.sep}`)) return true;
    }
    return false;
  }

  private isDeniedRelativePath(relativePath: string): boolean {
    return this.deniedRelativePrefixes.some(
      (prefix) => relativePath === prefix || relativePath.startsWith(`${prefix}/`),
    );
  }

  private async inspectFile(relativePath: string): Promise<FileInspection> {
    const root = this.workspaceRoot as string;
    const lexical = path.resolve(root, ...relativePath.split('/'));
    if (lexical !== root && !lexical.startsWith(`${root}${path.sep}`)) {
      throw this.pathNotAllowed('Path escapes the workspace root');
    }
    let real: string;
    try {
      real = await realpath(lexical);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false };
      if (code === 'ELOOP') throw this.pathNotAllowed('Symlink loop is not allowed');
      throw error;
    }
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
      throw this.pathNotAllowed('Symlink resolves outside the workspace root');
    }
    const realRelative = path.relative(root, real).split(path.sep).join('/');
    if (isBlockedRelativePath(realRelative)) {
      throw this.pathNotAllowed('Path resolves to a blocked or secret location');
    }
    if (this.isDeniedRealPath(real)) {
      throw this.pathNotAllowed('Path resolves into the board data directory');
    }

    let handle;
    try {
      handle = await open(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false };
      if (code === 'ELOOP') throw this.pathNotAllowed('Symlink is not allowed');
      if (code === 'EISDIR') throw new HttpError(400, 'not_a_file', 'Path is not a regular file');
      throw error;
    }
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) throw new HttpError(400, 'not_a_file', 'Path is not a regular file');
      if (stats.size > this.maxBytes) {
        throw new HttpError(413, 'file_too_large', `File exceeds the ${this.maxBytes}-byte context limit`, {
          size: stats.size,
          maxBytes: this.maxBytes,
        });
      }
      if (this.afterStat) await this.afterStat(real);
      // Always read through EOF with a fixed maxBytes+1 buffer. Sizing from the
      // earlier fstat would treat "buffer full" as EOF and could deliver a
      // truncated snapshot if the file grew between stat and read.
      const buffer = Buffer.alloc(this.maxBytes + 1);
      let total = 0;
      while (total <= this.maxBytes) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > this.maxBytes) {
        throw new HttpError(413, 'file_too_large', `File exceeds the ${this.maxBytes}-byte context limit`, {
          size: total,
          maxBytes: this.maxBytes,
        });
      }
      const rawBytes = buffer.subarray(0, total);
      if (rawBytes.includes(0)) {
        throw new HttpError(415, 'unsupported_file_type', 'Only UTF-8 text files are supported');
      }
      let content: string;
      try {
        content = TEXT_DECODER.decode(rawBytes);
      } catch {
        throw new HttpError(415, 'unsupported_file_type', 'Only UTF-8 text files are supported');
      }
      return { exists: true, content, hash: sha256Hex(content), size: rawBytes.length };
    } finally {
      await handle.close();
    }
  }

  private getStateRow(agentId: string, relativePath: string): ContextStateRow | undefined {
    return this.store.get<ContextStateRow>(
      'SELECT * FROM context_states WHERE agent_id = ? AND path = ?',
      agentId,
      relativePath,
    );
  }

  private getPendingRow(agentId: string, relativePath: string): PendingRow | undefined {
    return this.store.get<PendingRow>(
      'SELECT * FROM context_pending WHERE agent_id = ? AND path = ?',
      agentId,
      relativePath,
    );
  }

  private clearPending(agentId: string, relativePath: string): void {
    this.store.run('DELETE FROM context_pending WHERE agent_id = ? AND path = ?', agentId, relativePath);
  }

  private upsertPending(input: {
    agentId: string;
    path: string;
    kind: 'content' | 'deleted';
    hash: string | null;
    content: string | null;
    size: number;
    baseVersion: number;
    forced: boolean;
    nowText: string;
  }): void {
    this.store.run(
      `INSERT INTO context_pending (agent_id, path, kind, hash, content, size, base_version, forced, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, path) DO UPDATE SET
         kind = excluded.kind, hash = excluded.hash, content = excluded.content, size = excluded.size,
         base_version = excluded.base_version, forced = excluded.forced, created_at = excluded.created_at`,
      input.agentId,
      input.path,
      input.kind,
      input.hash,
      input.content,
      input.size,
      input.baseVersion,
      input.forced ? 1 : 0,
      input.nowText,
    );
  }

  private getBaselineSnapshot(state: ContextStateRow): SnapshotRow | undefined {
    if (state.acknowledged_snapshot_id !== null) {
      const byId = this.store.get<SnapshotRow>(
        'SELECT * FROM context_snapshots WHERE id = ? AND agent_id = ? AND path = ?',
        state.acknowledged_snapshot_id,
        state.agent_id,
        state.path,
      );
      if (byId) return byId;
    }
    return this.store.get<SnapshotRow>(
      'SELECT * FROM context_snapshots WHERE agent_id = ? AND path = ? AND version = ?',
      state.agent_id,
      state.path,
      state.acknowledged_version,
    );
  }

  private insertSnapshot(input: {
    agentId: string;
    path: string;
    version: number;
    hash: string | null;
    content: string | null;
    size: number;
    deleted: boolean;
    nowText: string;
  }): number {
    const result = this.store.run(
      `INSERT INTO context_snapshots (agent_id, path, version, hash, content, size, is_deleted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.agentId,
      input.path,
      input.version,
      input.hash,
      input.content,
      input.size,
      input.deleted ? 1 : 0,
      input.nowText,
    );
    return result.lastInsertRowid;
  }

  private upsertState(input: {
    agentId: string;
    path: string;
    version: number;
    hash: string | null;
    snapshotId: number;
    deleted: boolean;
    nowText: string;
  }): void {
    this.store.run(
      `INSERT INTO context_states (
         agent_id, path, acknowledged_version, acknowledged_hash, acknowledged_snapshot_id,
         is_deleted, acknowledged_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, path) DO UPDATE SET
         acknowledged_version = excluded.acknowledged_version,
         acknowledged_hash = excluded.acknowledged_hash,
         acknowledged_snapshot_id = excluded.acknowledged_snapshot_id,
         is_deleted = excluded.is_deleted,
         acknowledged_at = excluded.acknowledged_at,
         updated_at = excluded.updated_at`,
      input.agentId,
      input.path,
      input.version,
      input.hash,
      input.snapshotId,
      input.deleted ? 1 : 0,
      input.nowText,
      input.nowText,
    );
  }

  private recordAckEvent(actor: AgentActor, before: ContextStateRow | undefined, path: string, version: number, hash: string | null, deleted: boolean, nowText: string): void {
    this.store.run(
      `INSERT INTO events (type, visibility, actor_kind, actor_agent_id, actor_name, task_id, message_id, related_agent_id, data_json, created_at)
       VALUES ('context.acked', 'private', 'agent', ?, ?, NULL, NULL, ?, ?, ?)`,
      actor.id,
      actor.name,
      actor.id,
      JSON.stringify({ path, version, hash, deleted, previousVersion: before?.acknowledged_version ?? null }),
      nowText,
    );
  }

  async read(actor: Actor, rawInput: unknown): Promise<ContextReadResult> {
    this.requireEnabled();
    this.requireAgent(actor);
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const unknown = Object.keys(rawInput).filter(
      (key) => rawInput[key] !== undefined && !['path', 'forceFull'].includes(key),
    );
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    const relativePath = this.normalizeRelativePath(rawInput.path);
    if (isBlockedRelativePath(relativePath) || this.isDeniedRelativePath(relativePath)) {
      throw this.pathNotAllowed('Path is blocked because it may contain secrets, board data, or generated dependencies');
    }
    let forceFull = false;
    if (rawInput.forceFull !== undefined) {
      if (typeof rawInput.forceFull !== 'boolean') throw validationError('forceFull must be a boolean');
      forceFull = rawInput.forceFull;
    }
    const file = await this.inspectFile(relativePath);
    if (!file.exists && !this.getStateRow(actor.id, relativePath)) {
      // Persist the invalidation of any prior pending delivery before returning 404.
      this.store.transaction(() => this.clearPending(actor.id, relativePath));
      throw notFound('file_not_found', 'File not found in workspace');
    }
    return this.store.transaction(() => this.applyRead(actor, relativePath, file, forceFull));
  }

  private applyRead(
    actor: AgentActor,
    relativePath: string,
    file: FileInspection,
    forceFull: boolean,
  ): ContextReadResult {
    const now = this.now();
    const nowText = iso(now);
    const state = this.getStateRow(actor.id, relativePath);
    // Any read supersedes previously delivered but unacknowledged content.
    this.clearPending(actor.id, relativePath);

    if (!file.exists) {
      if (!state) throw notFound('file_not_found', 'File not found in workspace');
      if (state.is_deleted === 1) {
        return {
          status: 'deleted',
          deleted: true,
          path: relativePath,
          hash: null,
          size: 0,
          baseVersion: state.acknowledged_version,
          acknowledgedVersion: state.acknowledged_version,
          baseHash: null,
          acknowledged: true,
          needsAck: false,
          forced: false,
          acknowledgement: null,
          message: 'File is deleted (already acknowledged).',
        };
      }
      this.upsertPending({
        agentId: actor.id,
        path: relativePath,
        kind: 'deleted',
        hash: null,
        content: null,
        size: 0,
        baseVersion: state.acknowledged_version,
        forced: false,
        nowText,
      });
      return {
        status: 'deleted',
        deleted: true,
        path: relativePath,
        hash: null,
        size: 0,
        baseVersion: state.acknowledged_version,
        acknowledgedVersion: state.acknowledged_version,
        baseHash: state.acknowledged_hash,
        acknowledged: false,
        needsAck: true,
        forced: false,
        acknowledgement: { kind: 'deleted', path: relativePath, baseVersion: state.acknowledged_version },
        message: 'File was deleted since the acknowledged baseline; acknowledge deletion with baseVersion.',
      };
    }

    const stateIsActive = state !== undefined && state.is_deleted === 0 && state.acknowledged_hash !== null;
    if (state && stateIsActive && state.acknowledged_hash === file.hash && !forceFull) {
      return {
        status: 'unchanged',
        path: relativePath,
        hash: file.hash,
        size: file.size,
        baseVersion: state.acknowledged_version,
        acknowledgedVersion: state.acknowledged_version,
        baseHash: state.acknowledged_hash,
        acknowledged: true,
        needsAck: false,
        forced: false,
        acknowledgement: null,
        message: 'File unchanged since the acknowledged baseline; no content returned.',
      };
    }

    const baseVersion = state ? state.acknowledged_version : 0;
    const baselineSnapshot = state && stateIsActive ? this.getBaselineSnapshot(state) : undefined;
    const canDiff =
      !forceFull &&
      state !== undefined &&
      stateIsActive &&
      baselineSnapshot !== undefined &&
      baselineSnapshot.is_deleted === 0 &&
      baselineSnapshot.content !== null &&
      baselineSnapshot.hash !== null;

    if (canDiff && baselineSnapshot && baselineSnapshot.content !== null) {
      const diff = createTwoFilesPatch(
        relativePath,
        relativePath,
        baselineSnapshot.content,
        file.content,
        `acknowledged v${state.acknowledged_version}`,
        'current',
        { context: 3 },
      );
      this.upsertPending({
        agentId: actor.id,
        path: relativePath,
        kind: 'content',
        hash: file.hash,
        content: file.content,
        size: file.size,
        baseVersion,
        forced: false,
        nowText,
      });
      return {
        status: 'changed',
        path: relativePath,
        hash: file.hash,
        size: file.size,
        diff,
        baseVersion,
        acknowledgedVersion: state.acknowledged_version,
        baseHash: state.acknowledged_hash,
        acknowledged: false,
        needsAck: true,
        forced: false,
        acknowledgement: { kind: 'content', path: relativePath, hash: file.hash },
        message: 'Unified diff against the acknowledged baseline; acknowledge the exact new hash to advance the baseline.',
      };
    }

    // Full delivery: first read, forceFull, restore after deletion, or missing baseline snapshot recovery.
    this.upsertPending({
      agentId: actor.id,
      path: relativePath,
      kind: 'content',
      hash: file.hash,
      content: file.content,
      size: file.size,
      baseVersion,
      forced: forceFull,
      nowText,
    });
    return {
      status: 'full',
      path: relativePath,
      hash: file.hash,
      size: file.size,
      content: file.content,
      baseVersion,
      acknowledgedVersion: state ? state.acknowledged_version : null,
      baseHash: state && state.is_deleted === 0 ? state.acknowledged_hash : null,
      acknowledged: false,
      needsAck: true,
      forced: forceFull,
      acknowledgement: { kind: 'content', path: relativePath, hash: file.hash },
      message: forceFull
        ? 'Forced full content delivered as a fresh baseline candidate; acknowledge the exact hash to update the baseline.'
        : 'Full content delivered; acknowledge the exact hash to set the baseline.',
    };
  }

  private requireSha256(value: unknown): string {
    if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
      throw validationError('hash must be a 64-character lowercase SHA-256 hex digest');
    }
    return value;
  }

  ack(actor: Actor, rawInput: unknown): ContextAckResult {
    this.requireEnabled();
    this.requireAgent(actor);
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const unknown = Object.keys(rawInput).filter(
      (key) => rawInput[key] !== undefined && !['path', 'hash', 'deleted', 'baseVersion'].includes(key),
    );
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    const relativePath = this.normalizeRelativePath(rawInput.path);
    if (isBlockedRelativePath(relativePath) || this.isDeniedRelativePath(relativePath)) {
      throw this.pathNotAllowed('Path is blocked because it may contain secrets, board data, or generated dependencies');
    }
    let deleted = false;
    if (rawInput.deleted !== undefined) {
      if (typeof rawInput.deleted !== 'boolean') throw validationError('deleted must be a boolean');
      deleted = rawInput.deleted;
    }

    if (deleted) {
      if (rawInput.hash !== undefined) throw validationError('Do not supply hash when acknowledging deletion');
      if (typeof rawInput.baseVersion !== 'number' || !Number.isInteger(rawInput.baseVersion) || rawInput.baseVersion < 1) {
        throw validationError('baseVersion (a positive integer) is required to acknowledge deletion');
      }
      const baseVersion = rawInput.baseVersion;
      return this.store.transaction(() => this.applyDeleteAck(actor, relativePath, baseVersion));
    }

    if (rawInput.baseVersion !== undefined) {
      throw validationError('baseVersion is only used for deletion acknowledgements');
    }
    const hash = this.requireSha256(rawInput.hash);
    return this.store.transaction(() => this.applyContentAck(actor, relativePath, hash));
  }

  private applyContentAck(actor: AgentActor, relativePath: string, hash: string): ContextAckResult {
    const now = this.now();
    const nowText = iso(now);
    const state = this.getStateRow(actor.id, relativePath);
    const pending = this.getPendingRow(actor.id, relativePath);
    const currentVersion = state?.acknowledged_version ?? 0;

    if (!pending) {
      if (state && state.is_deleted === 0 && state.acknowledged_hash === hash) {
        return {
          acked: true,
          alreadyAcked: true,
          path: relativePath,
          hash,
          version: state.acknowledged_version,
          deleted: false,
          acknowledgedAt: state.acknowledged_at,
        };
      }
      if (!state) {
        throw conflict('delivery_not_found', 'No pending delivery was found for this path; read the file before acknowledging');
      }
      throw conflict('stale_delivery', 'No pending delivery matches this hash; it may be stale or out of order. Read the file again.', {
        acknowledgedVersion: state.acknowledged_version,
        acknowledgedHash: state.acknowledged_hash,
        deleted: state.is_deleted === 1,
      });
    }

    if (pending.kind !== 'content' || pending.hash !== hash) {
      throw conflict('stale_delivery', 'Hash does not match the latest delivered content; acknowledge the exact delivered hash or read again.', {
        acknowledgedVersion: state?.acknowledged_version ?? null,
        acknowledgedHash: state?.acknowledged_hash ?? null,
        pendingKind: pending.kind,
        pendingHash: pending.hash,
        pendingBaseVersion: pending.base_version,
      });
    }
    if (pending.base_version !== currentVersion) {
      throw conflict('stale_delivery', 'This pending delivery is stale because the acknowledged baseline advanced; read the file again.', {
        acknowledgedVersion: state?.acknowledged_version ?? null,
        acknowledgedHash: state?.acknowledged_hash ?? null,
        pendingBaseVersion: pending.base_version,
      });
    }
    if (pending.content === null) {
      throw conflict('stale_delivery', 'Pending delivery has no content; read the file again.');
    }

    const nextVersion = currentVersion + 1;
    const snapshotId = this.insertSnapshot({
      agentId: actor.id,
      path: relativePath,
      version: nextVersion,
      hash,
      content: pending.content,
      size: pending.size,
      deleted: false,
      nowText,
    });
    this.upsertState({
      agentId: actor.id,
      path: relativePath,
      version: nextVersion,
      hash,
      snapshotId,
      deleted: false,
      nowText,
    });
    this.clearPending(actor.id, relativePath);
    this.recordAckEvent(actor, state, relativePath, nextVersion, hash, false, nowText);
    return {
      acked: true,
      alreadyAcked: false,
      path: relativePath,
      hash,
      version: nextVersion,
      deleted: false,
      acknowledgedAt: nowText,
    };
  }

  private applyDeleteAck(actor: AgentActor, relativePath: string, baseVersion: number): ContextAckResult {
    const now = this.now();
    const nowText = iso(now);
    const state = this.getStateRow(actor.id, relativePath);
    const pending = this.getPendingRow(actor.id, relativePath);
    if (!state) {
      throw conflict('no_baseline', 'No acknowledged baseline exists for this path; read the file before acknowledging deletion');
    }
    if (state.is_deleted === 1) {
      if (baseVersion !== state.acknowledged_version) {
        throw conflict('stale_delivery', 'Deletion acknowledgement is stale; read the file again.', {
          acknowledgedVersion: state.acknowledged_version,
          acknowledgedHash: state.acknowledged_hash,
          deleted: true,
        });
      }
      return {
        acked: true,
        alreadyAcked: true,
        path: relativePath,
        hash: null,
        version: state.acknowledged_version,
        deleted: true,
        acknowledgedAt: state.acknowledged_at,
      };
    }
    if (baseVersion !== state.acknowledged_version) {
      throw conflict('stale_delivery', 'Deletion acknowledgement is stale because the baseline advanced; read the file again.', {
        acknowledgedVersion: state.acknowledged_version,
        acknowledgedHash: state.acknowledged_hash,
        deleted: false,
      });
    }
    if (!pending || pending.kind !== 'deleted' || pending.base_version !== state.acknowledged_version) {
      throw conflict('stale_delivery', 'No matching pending deletion was found; the latest delivery is different. Read the file again.', {
        acknowledgedVersion: state.acknowledged_version,
        acknowledgedHash: state.acknowledged_hash,
        deleted: false,
        pendingKind: pending?.kind ?? null,
      });
    }

    const nextVersion = state.acknowledged_version + 1;
    const snapshotId = this.insertSnapshot({
      agentId: actor.id,
      path: relativePath,
      version: nextVersion,
      hash: null,
      content: null,
      size: 0,
      deleted: true,
      nowText,
    });
    this.upsertState({
      agentId: actor.id,
      path: relativePath,
      version: nextVersion,
      hash: null,
      snapshotId,
      deleted: true,
      nowText,
    });
    this.clearPending(actor.id, relativePath);
    this.recordAckEvent(actor, state, relativePath, nextVersion, null, true, nowText);
    return {
      acked: true,
      alreadyAcked: false,
      path: relativePath,
      hash: null,
      version: nextVersion,
      deleted: true,
      acknowledgedAt: nowText,
    };
  }

  getState(actor: Actor, requestedAgentId?: string): { agentId: string; states: ContextStatePublic[] } {
    let targetAgentId: string;
    if (actor.kind === 'agent') {
      if (requestedAgentId && requestedAgentId !== actor.id) {
        throw forbidden('Agents can only inspect their own context state');
      }
      targetAgentId = actor.id;
    } else if (actor.kind === 'admin') {
      const candidate = requestedAgentId?.trim();
      if (!candidate) throw validationError('agentId query parameter is required for admin context state');
      const agent = this.store.get<{ id: string }>(
        `SELECT id FROM agents
         WHERE id = ? AND NOT EXISTS (SELECT 1 FROM users u WHERE u.actor_agent_id = agents.id)`,
        candidate,
      );
      if (!agent) throw notFound('agent_not_found', 'Agent not found');
      targetAgentId = candidate;
    } else {
      throw forbidden('Context state requires an agent or admin');
    }
    const rows = this.store.all<ContextStateRow & { snapshot_count: number }>(
      `SELECT cs.*,
              (SELECT COUNT(*) FROM context_snapshots s WHERE s.agent_id = cs.agent_id AND s.path = cs.path) AS snapshot_count
       FROM context_states cs
       WHERE cs.agent_id = ?
       ORDER BY cs.path ASC`,
      targetAgentId,
    );
    return {
      agentId: targetAgentId,
      states: rows.map((row) => ({
        path: row.path,
        acknowledgedVersion: row.acknowledged_version,
        acknowledgedHash: row.acknowledged_hash,
        deleted: row.is_deleted === 1,
        acknowledgedAt: row.acknowledged_at,
        updatedAt: row.updated_at,
        snapshotCount: Number(row.snapshot_count ?? 0),
      })),
    };
  }
}

