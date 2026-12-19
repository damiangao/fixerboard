import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  AccountService,
  ensureAdminToken,
  readCookie,
  serializeClearSessionCookie,
  serializeSessionCookie,
  SESSION_COOKIE_NAME,
  SESSION_HEADER_NAME,
} from './auth.ts';
import type { AdminTokenInfo, PublicSession } from './auth.ts';
import { BoardService } from './board.ts';
import type { Actor } from './board.ts';
import { ChatService } from './chat.ts';
import type { BoardConfig } from './config.ts';
import {
  DEFAULT_LEASE_SECONDS,
  LONG_POLL_MAX_SECONDS,
  MAX_LEASE_SECONDS,
  MIN_LEASE_SECONDS,
  localWebBootstrapAllowed,
} from './config.ts';
import { ContextService } from './context.ts';
import { HttpError, conflict, forbidden, isHttpError, unauthorized, validationError } from './errors.ts';
import { BoardStore, DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER_NAME } from './store.ts';
import type { WorkspaceMeta } from './store.ts';
import {
  assertWorkspaceDbFileAbsent,
  createWorkspaceRuntime,
  defaultWorkspaceMeta,
  generateWorkspaceId,
  isValidWorkspaceId,
  removeWorkspaceDbFiles,
  snapshotWorkspaceDbFiles,
} from './workspaces.ts';
import type { WorkspaceDbFileIdentity, WorkspaceRuntime, WorkspaceRuntimeParams } from './workspaces.ts';
import { isRecord, iso } from './util.ts';
import { WeixinBridgeService } from './weixin.ts';
import type { WeixinBridgeOptions } from './weixin.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const REAPER_INTERVAL_MS = 30_000;
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const STATIC_FILES: Record<string, { file: string; contentType: string }> = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
  '/i18n.js': { file: 'i18n.js', contentType: 'text/javascript; charset=utf-8' },
  '/task-pagination.js': { file: 'task-pagination.js', contentType: 'text/javascript; charset=utf-8' },
  '/chat-state.js': { file: 'chat-state.js', contentType: 'text/javascript; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', contentType: 'image/svg+xml; charset=utf-8' },
};

export interface OffclockAppOptions {
  config: BoardConfig;
  now?: () => number;
  logError?: (error: unknown) => void;
  weixin?: WeixinBridgeOptions;
}

export interface ListenResult {
  url: string;
  port: number;
}

function publicActor(actor: Actor): { kind: 'admin' | 'agent' | 'member'; id: string; name: string; role: string; userId?: string } {
  return {
    kind: actor.kind,
    id: actor.id,
    name: actor.name,
    role: actor.role,
    ...(actor.kind === 'member' ? { userId: actor.userId } : {}),
    ...(actor.kind === 'admin' && actor.userId ? { userId: actor.userId } : {}),
  };
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export class OffclockApp {
  readonly config: BoardConfig;
  readonly store: BoardStore;
  readonly board: BoardService;
  readonly chat: ChatService;
  readonly context: ContextService;
  readonly accounts: AccountService;
  readonly weixin: WeixinBridgeService;
  readonly adminTokenInfo: AdminTokenInfo;
  readonly server: Server;
  /** The default (V1) workspace runtime; the fields above alias it. */
  readonly defaultRuntime: WorkspaceRuntime;
  /** Lazily opened non-default workspace runtimes, keyed by workspace id. */
  readonly workspaceRuntimes: Map<string, WorkspaceRuntime>;
  private readonly runtimeParams: WorkspaceRuntimeParams;
  private readonly nowFn: () => number;
  private listening = false;
  private readonly logError: (error: unknown) => void;
  private baseUrl = '';
  private port = 0;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private reaperTimer: NodeJS.Timeout | null = null;
  private activeHandlers = 0;
  private drainWaiters: Array<() => void> = [];

  constructor(options: OffclockAppOptions) {
    this.config = options.config;
    this.logError = options.logError ?? ((error) => console.error('[offclock] Unexpected error:', error));
    this.nowFn = options.now ?? (() => Date.now());
    this.runtimeParams = {
      dataDir: this.config.dataDir,
      version: this.config.version,
      workspaceRoot: this.config.workspaceRoot,
      contextMaxBytes: this.config.contextMaxBytes,
      defaultLeaseSeconds: this.config.defaultLeaseSeconds,
      now: this.nowFn,
      ...(options.weixin ? { weixin: options.weixin } : {}),
    };
    this.workspaceRuntimes = new Map();
    const defaultMeta: WorkspaceMeta = {
      ...defaultWorkspaceMeta(),
      createdAt: iso(this.nowFn()),
    };
    this.defaultRuntime = createWorkspaceRuntime(defaultMeta, this.runtimeParams, null);
    this.workspaceRuntimes.set(DEFAULT_WORKSPACE_ID, this.defaultRuntime);
    this.store = this.defaultRuntime.store;
    // The catalog row is INSERT OR IGNORE, so on reopen its name/createdAt
    // are the durable values; report those rather than this startup's
    // placeholder timestamp.
    const storedDefault = this.store.listWorkspaces().find((item) => item.id === DEFAULT_WORKSPACE_ID);
    if (storedDefault) this.defaultRuntime.meta = storedDefault;
    this.board = this.defaultRuntime.board;
    this.chat = this.defaultRuntime.chat;
    this.context = this.defaultRuntime.context;
    this.accounts = this.defaultRuntime.accounts;
    this.weixin = this.defaultRuntime.weixin;
    try {
      this.adminTokenInfo = ensureAdminToken(this.store, this.config.dataDir, this.config.adminTokenEnv);
    } catch (error) {
      this.store.close();
      throw error;
    }
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
  }

  // -----------------------------------------------------------------------
  // Multi-workspace (V2 Step A) routing
  // -----------------------------------------------------------------------

  /** Global workspace catalog, read from the default workspace's database. */
  listWorkspaces(): WorkspaceMeta[] {
    return this.store.listWorkspaces();
  }

  /**
   * Return the dedicated runtime for one workspace, opening it lazily on
   * first use. Unknown ids are 404; the catalog in the default database is
   * the source of truth, so a stray database file with no catalog row is
   * never opened.
   */
  workspaceRuntime(workspaceId: string): WorkspaceRuntime {
    const cached = this.workspaceRuntimes.get(workspaceId);
    if (cached) return cached;
    const meta = this.store.listWorkspaces().find((item) => item.id === workspaceId);
    if (!meta) throw new HttpError(404, 'workspace_not_found', `Workspace not found: ${workspaceId}`);
    const runtime = createWorkspaceRuntime(meta, this.runtimeParams, this.store);
    this.workspaceRuntimes.set(workspaceId, runtime);
    if (this.listening) runtime.weixin.resume();
    return runtime;
  }

  /**
   * Create a new isolated workspace: a fresh dedicated database plus a
   * catalog row in the default database. Creation is a default-workspace
   * admin operation; the new workspace starts empty (its own users, agents,
   * tasks, mail, chat, events, context baselines, and WeChat bridge state).
   */
  createWorkspace(actor: Actor, rawInput: unknown): WorkspaceMeta {
    if (actor.kind !== 'admin') throw forbidden('Workspace creation requires the board admin');
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && !['id', 'name'].includes(key));
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    if (typeof rawInput.name !== 'string') throw validationError('name must be a string');
    const name = rawInput.name.trim();
    if (name.length === 0 || name.length > 80) throw validationError('name must be 1-80 characters');
    let workspaceId: string;
    if (rawInput.id !== undefined && rawInput.id !== null && rawInput.id !== '') {
      if (typeof rawInput.id !== 'string') throw validationError('id must be a string');
      workspaceId = rawInput.id.trim();
      if (!isValidWorkspaceId(workspaceId)) {
        throw validationError('id must be 1-64 characters of [A-Za-z0-9_-]');
      }
      if (workspaceId.toLowerCase() === DEFAULT_WORKSPACE_ID) {
        throw validationError('The default workspace id is reserved (case-insensitive)');
      }
    } else {
      workspaceId = generateWorkspaceId();
    }
    const meta: WorkspaceMeta = {
      id: workspaceId,
      name,
      createdAt: iso(this.nowFn()),
      isDefault: false,
    };
    // Serialize case-insensitive catalog dedupe, disk conflict checks, the
    // new workspace database initialization, and catalog registration in one
    // BEGIN IMMEDIATE transaction on the default database. Other app
    // instances wait on this lock and then see the committed catalog row, so
    // they can never observe a half-registered or half-initialized workspace.
    // createWorkspaceRuntime only reads the admin hash setting from the
    // default store (no default-store transaction helper is re-entered); its
    // BoardStore instance targets the new workspace database file.
    let pendingRuntime: WorkspaceRuntime | null = null;
    let pendingFiles: Map<string, WorkspaceDbFileIdentity> = new Map();
    try {
      const runtime = this.store.transaction(() => {
        const catalog = this.store.listWorkspaces();
        const loweredId = workspaceId.toLowerCase();
        if (catalog.some((item) => item.id.toLowerCase() === loweredId)) {
          throw conflict('workspace_exists', `Workspace already exists (ids are case-insensitive): ${workspaceId}`);
        }
        // Never adopt an orphan/conflicting database file: creating a workspace
        // must fail before opening the file so existing data is neither mixed in
        // nor renamed/deleted.
        assertWorkspaceDbFileAbsent(this.runtimeParams.dataDir, workspaceId);
        let created: WorkspaceRuntime;
        try {
          created = createWorkspaceRuntime(meta, this.runtimeParams, this.store);
        } catch (error) {
          // BoardStore closes its own connection on constructor failure and
          // createWorkspaceRuntime closes it on later initialization errors;
          // snapshot any database/sidecar files created before failing and
          // clean them while the creation lock is still held. A path conflict
          // detected before opening means the existing file belongs to someone
          // else and must never be cleaned.
          if (!(isHttpError(error) && error.code === 'workspace_db_conflict')) {
            this.cleanupFailedWorkspaceCreation(
              workspaceId,
              null,
              snapshotWorkspaceDbFiles(this.runtimeParams.dataDir, workspaceId),
            );
          }
          throw error;
        }
        pendingRuntime = created;
        pendingFiles = snapshotWorkspaceDbFiles(this.runtimeParams.dataDir, workspaceId);
        // Let registration errors propagate to the outer catch: the transaction
        // wrapper must ROLLBACK first, because a trigger (e.g. AFTER INSERT
        // RAISE(FAIL)) can leave an uncommitted catalog row visible inside the
        // original transaction. Cleanup then reuses the COMMIT-failure path.
        this.store.addWorkspace(meta);
        return created;
      });
      // The catalog row committed; ownership of the runtime/files moves to the cache.
      pendingRuntime = null;
      pendingFiles = new Map();
      this.workspaceRuntimes.set(workspaceId, runtime);
      if (this.listening) runtime.weixin.resume();
      return meta;
    } catch (error) {
      // Initialization cleanup already ran under the original lock. For a
      // registration or final COMMIT failure the wrapper has rolled back and
      // released the lock; cleanup reacquires BEGIN IMMEDIATE, rechecks the
      // catalog after rollback, and unlinks only identity-verified files.
      if (pendingRuntime || pendingFiles.size > 0) {
        this.cleanupFailedWorkspaceCreation(workspaceId, pendingRuntime, pendingFiles);
        pendingRuntime = null;
        pendingFiles = new Map();
      }
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) {
        throw conflict('workspace_exists', `Workspace already exists: ${workspaceId}`);
      }
      throw error;
    }
  }

  /**
   * Close a failed creation runtime and remove only the uncommitted database
   * files this operation exclusively created. The catalog check and unlink
   * happen inside a default-store BEGIN IMMEDIATE transaction (re-entrant
   * during initialization cleanup while the creation transaction holds the
   * lock, or a fresh lock after registration/COMMIT rollback), and unlink
   * additionally requires the captured inode identity to still match.
   */
  private cleanupFailedWorkspaceCreation(
    workspaceId: string,
    runtime: WorkspaceRuntime | null,
    files: Map<string, WorkspaceDbFileIdentity>,
  ): void {
    if (runtime) {
      runtime.weixin.close().catch(() => undefined);
      try {
        runtime.store.close();
      } catch {
        // Keep the original creation failure.
      }
    }
    if (files.size === 0) return;
    try {
      this.store.transaction(() => {
        const loweredId = workspaceId.toLowerCase();
        if (this.store.listWorkspaces().some((item) => item.id.toLowerCase() === loweredId)) return;
        removeWorkspaceDbFiles(this.runtimeParams.dataDir, workspaceId, files);
      });
    } catch {
      // Cleanup is best effort; preserve the original creation failure so the
      // caller can retry the same id after the cause is fixed.
    }
  }

  /**
   * Authenticate for a workspace-catalog read: the request's target
   * workspace first, then the default (catalog-owning) workspace. This lets
   * a signed-in user of any one workspace list the catalog to switch.
   */
  private authenticateForWorkspaceCatalog(
    runtime: WorkspaceRuntime,
    req: IncomingMessage,
  ): { actor: Actor; session: PublicSession | null; viaCookie: boolean } {
    try {
      return this.authenticateRequest(runtime, req, { required: true }) as {
        actor: Actor;
        session: PublicSession | null;
        viaCookie: boolean;
      };
    } catch (error) {
      if (runtime !== this.defaultRuntime) {
        return this.authenticateRequest(this.defaultRuntime, req, { required: true }) as {
          actor: Actor;
          session: PublicSession | null;
          viaCookie: boolean;
        };
      }
      throw error;
    }
  }

  private workspaceIdFromRequest(req: IncomingMessage): string {
    const raw = this.headerValue(req, WORKSPACE_HEADER_NAME);
    if (raw === undefined) return DEFAULT_WORKSPACE_ID;
    const workspaceId = raw.trim();
    if (!isValidWorkspaceId(workspaceId)) {
      throw validationError('Workspace header must be 1-64 characters of [A-Za-z0-9_-]');
    }
    return workspaceId;
  }

  private runtimeForRequest(req: IncomingMessage): WorkspaceRuntime {
    return this.workspaceRuntime(this.workspaceIdFromRequest(req));
  }

  async listen(): Promise<ListenResult> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.config.port, this.config.host);
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Unexpected server address');
    }
    this.port = address.port;
    const hostPart = this.config.host.includes(':') && !this.config.host.startsWith('[')
      ? `[${this.config.host}]`
      : this.config.host;
    this.baseUrl = `http://${hostPart}:${this.port}`;
    // Open every catalog workspace before the server starts serving (listening
    // remains false so workspaceRuntime does not resume early), so persisted
    // WeChat bridges in non-default workspaces reconnect without waiting for
    // a first request to that space. A broken conflict is logged and skipped
    // here; direct requests to it still fail with workspace_db_conflict.
    for (const meta of this.store.listWorkspaces()) {
      if (this.workspaceRuntimes.has(meta.id)) continue;
      try {
        this.workspaceRuntime(meta.id);
      } catch (error) {
        this.logError(error);
      }
    }
    this.listening = true;
    this.reaperTimer = setInterval(() => {
      if (this.closing) return;
      for (const runtime of this.workspaceRuntimes.values()) {
        try {
          runtime.board.reapExpiredLeases();
        } catch (error) {
          if (!runtime.store.isClosed()) this.logError(error);
        }
      }
    }, REAPER_INTERVAL_MS);
    this.reaperTimer.unref();
    for (const runtime of this.workspaceRuntimes.values()) runtime.weixin.resume();
    return { url: this.baseUrl, port: this.port };
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.closing = true;
      this.listening = false;
      if (this.reaperTimer) {
        clearInterval(this.reaperTimer);
        this.reaperTimer = null;
      }
      await Promise.all([...this.workspaceRuntimes.values()].map((runtime) => runtime.weixin.close()));
      if (this.server.listening) {
        await new Promise<void>((resolve) => {
          this.server.close(() => resolve());
          this.server.closeIdleConnections?.();
        });
      }
      if (this.activeHandlers > 0) {
        await new Promise<void>((resolve) => {
          this.drainWaiters.push(resolve);
        });
      }
      for (const runtime of [...this.workspaceRuntimes.values()].reverse()) {
        try {
          runtime.store.close();
        } catch {
          // Already closed; shutdown continues.
        }
      }
      this.workspaceRuntimes.clear();
    })();
    return this.closePromise;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.activeHandlers += 1;
    let actor: Actor | null = null;
    let session: PublicSession | null = null;
    const setActor = (value: Actor) => {
      actor = value;
    };
    const setSession = (value: PublicSession | null) => {
      session = value;
    };
    // Resolve the target workspace before routing. No header means the
    // default (V1) workspace, exactly as legacy clients expect; an explicit
    // x-offclock-workspace header selects that workspace's dedicated
    // store set. Unknown ids fail here with 404 workspace_not_found.
    let runtime: WorkspaceRuntime | null = null;
    try {
      this.applySecurityHeaders(res);
      let pathname = '';
      try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        pathname = '';
      }
      runtime = pathname.startsWith('/api/') ? this.runtimeForRequest(req) : this.defaultRuntime;
      await this.route(req, res, setActor, setSession, runtime);
    } catch (error) {
      this.sendError(res, error, actor, runtime ?? this.defaultRuntime);
    } finally {
      this.activeHandlers -= 1;
      if (this.activeHandlers === 0) {
        const waiters = this.drainWaiters.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  }

  private applySecurityHeaders(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  }

  private extractToken(req: IncomingMessage): string | null {
    const header = req.headers.authorization;
    if (!header) return null;
    const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
    return match ? match[1] : null;
  }

  private authenticateRequest(
    runtime: WorkspaceRuntime,
    req: IncomingMessage,
    options: { required: boolean },
  ): { actor: Actor; session: PublicSession | null; viaCookie: boolean } | null {
    const header = req.headers.authorization;
    if (header) {
      const token = this.extractToken(req);
      if (!token) throw unauthorized('Malformed Authorization header');
      const actor = runtime.board.authenticate(token);
      if (!actor) throw unauthorized();
      return { actor, session: null, viaCookie: false };
    }
    const cookieToken = readCookie(req.headers.cookie, SESSION_COOKIE_NAME);
    if (!cookieToken) {
      if (options.required) throw unauthorized('Missing session cookie or bearer token');
      return null;
    }
    const result = runtime.accounts.authenticateSession(cookieToken);
    if (!result) throw unauthorized('Invalid or expired session');
    const rawHeader = req.headers[SESSION_HEADER_NAME];
    const headerSessionId = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (headerSessionId !== undefined && headerSessionId !== '' && headerSessionId !== result.session.id) {
      throw new HttpError(401, 'session_changed', 'Session changed in another tab; reload to continue');
    }
    return { actor: result.actor, session: result.session, viaCookie: true };
  }

  private expectedOrigin(req: IncomingMessage): string {
    const forwardedProtoRaw = req.headers['x-forwarded-proto'];
    const forwardedProto = Array.isArray(forwardedProtoRaw) ? forwardedProtoRaw[0] : forwardedProtoRaw;
    const socketProto = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http';
    const proto = (forwardedProto?.split(',')[0]?.trim() || socketProto).toLowerCase();
    const host = req.headers.host || `${this.config.host}:${this.port || this.config.port}`;
    try {
      return new URL(`${proto}://${host}`).origin;
    } catch {
      return `${proto}://${host}`;
    }
  }

  private requestIsSecure(req: IncomingMessage): boolean {
    const forwardedProtoRaw = req.headers['x-forwarded-proto'];
    const forwardedProto = Array.isArray(forwardedProtoRaw) ? forwardedProtoRaw[0] : forwardedProtoRaw;
    if (forwardedProto?.split(',')[0]?.trim().toLowerCase() === 'https') return true;
    return Boolean((req.socket as { encrypted?: boolean }).encrypted);
  }

  private assertSameOrigin(req: IncomingMessage): void {
    const expected = this.expectedOrigin(req);
    const originRaw = req.headers.origin;
    const origin = Array.isArray(originRaw) ? originRaw[0] : originRaw;
    if (origin !== undefined) {
      let normalized: string;
      try {
        normalized = new URL(origin).origin;
      } catch {
        throw new HttpError(403, 'forbidden', 'Cross-origin request rejected');
      }
      if (normalized === 'null' || normalized !== expected) {
        throw new HttpError(403, 'forbidden', 'Cross-origin request rejected');
      }
    } else {
      const refererRaw = req.headers.referer;
      const referer = Array.isArray(refererRaw) ? refererRaw[0] : refererRaw;
      if (referer !== undefined) {
        let normalized: string;
        try {
          normalized = new URL(referer).origin;
        } catch {
          throw new HttpError(403, 'forbidden', 'Cross-origin request rejected');
        }
        if (normalized !== expected) {
          throw new HttpError(403, 'forbidden', 'Cross-origin request rejected');
        }
      }
    }
    const siteRaw = req.headers['sec-fetch-site'];
    const site = Array.isArray(siteRaw) ? siteRaw[0] : siteRaw;
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      throw new HttpError(403, 'forbidden', 'Cross-origin request rejected');
    }
  }

  private assertSafeCookieRequest(req: IncomingMessage): void {
    const method = req.method ?? 'GET';
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    this.assertSameOrigin(req);
  }

  private headerValue(req: IncomingMessage, name: string): string | undefined {
    const raw = req.headers[name];
    return Array.isArray(raw) ? raw[0] : raw;
  }

  private webBootstrapAllowed(req: IncomingMessage): boolean {
    return localWebBootstrapAllowed({
      listenHost: this.config.host,
      remoteAddress: req.socket.remoteAddress,
      hostHeader: this.headerValue(req, 'host'),
      forwardedFor: this.headerValue(req, 'x-forwarded-for'),
      forwardedHost: this.headerValue(req, 'x-forwarded-host'),
    });
  }

  private unauthenticatedAuthState(runtime: WorkspaceRuntime, req: IncomingMessage): {
    authenticated: false;
    hasAdmin: boolean;
    canBootstrapAdmin: boolean;
    registrationOpen: boolean;
  } {
    const hasAdmin = runtime.accounts.hasAdminAccount();
    return {
      authenticated: false,
      hasAdmin,
      canBootstrapAdmin: !hasAdmin && this.webBootstrapAllowed(req),
      registrationOpen: hasAdmin,
    };
  }

  private capabilitiesFor(runtime: WorkspaceRuntime, actor: Actor): { admin: boolean; agent: boolean; member: boolean; contextEnabled: boolean } {
    return {
      admin: actor.kind === 'admin',
      agent: actor.kind === 'agent',
      member: actor.kind === 'member',
      contextEnabled: runtime.context.enabled,
    };
  }

  private withInbox(runtime: WorkspaceRuntime, actor: Actor | null, body: unknown): unknown {
    if (actor?.kind === 'agent' && isRecord(body) && !('inbox' in body)) {
      try {
        return { ...body, inbox: runtime.board.getInboxSummary(actor.id) };
      } catch {
        return body;
      }
    }
    return body;
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    actor: Actor | null = null,
    headers: Record<string, string> = {},
    runtime: WorkspaceRuntime = this.defaultRuntime,
  ): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(this.withInbox(runtime, actor, body));
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', Buffer.byteLength(payload));
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    res.end(payload);
  }

  private sendError(res: ServerResponse, error: unknown, actor: Actor | null, runtime: WorkspaceRuntime = this.defaultRuntime): void {
    if (res.writableEnded || res.destroyed) return;
    let status = 500;
    let code = 'internal_error';
    let message = 'Internal server error';
    let details: unknown;
    if (isHttpError(error)) {
      status = error.status;
      code = error.code;
      message = error.message;
      details = error.details;
    } else {
      this.logError(error);
    }
    const errorBody: Record<string, unknown> = { code, message };
    if (details !== undefined) errorBody.details = details;
    const payload = JSON.stringify(this.withInbox(runtime, actor, { error: errorBody }));
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', Buffer.byteLength(payload));
    res.end(payload);
  }

  private methodNotAllowed(res: ServerResponse, allowed: string[]): never {
    res.setHeader('Allow', allowed.join(', '));
    throw new HttpError(405, 'method_not_allowed', `Method not allowed; use ${allowed.join(' or ')}`);
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        continue;
      }
      chunks.push(buffer);
    }
    if (tooLarge) {
      throw new HttpError(413, 'payload_too_large', `Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    if (total === 0) return {};
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON');
    }
  }

  private decodeSegment(segment: string): string {
    try {
      return decodeURIComponent(segment);
    } catch {
      throw validationError('Malformed URL path segment');
    }
  }

  private idempotencyKeyFrom(req: IncomingMessage): string | undefined {
    const raw = req.headers['idempotency-key'];
    if (raw === undefined) return undefined;
    return Array.isArray(raw) ? raw[0] : raw;
  }

  private async serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const entry = STATIC_FILES[pathname];
    if (!entry) {
      if (pathname.startsWith('/api/')) {
        throw new HttpError(404, 'not_found', 'API route not found');
      }
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end('Not found');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      this.methodNotAllowed(res, ['GET', 'HEAD']);
    }
    let file: Buffer;
    try {
      file = await readFile(path.join(this.config.publicDir, entry.file));
    } catch {
      throw new HttpError(404, 'not_found', 'Static asset not found');
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', entry.contentType);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Length', file.length);
    if (req.method === 'HEAD') res.end();
    else res.end(file);
  }

  private async route(
    req: IncomingMessage,
    res: ServerResponse,
    setActor: (actor: Actor) => void,
    setSession: (session: PublicSession | null) => void,
    runtime: WorkspaceRuntime,
  ): Promise<void> {
    // Every domain call below goes through `rt`, this request's dedicated
    // workspace runtime, so concurrent requests to different workspaces
    // never share a store. `sendJson` binds the same runtime for inbox
    // injection.
    const rt = runtime;
    const sendJson = (
      status: number,
      body: unknown,
      actor: Actor | null = null,
      headers: Record<string, string> = {},
    ): void => this.sendJson(res, status, body, actor, headers, rt);
    const rawUrl = req.url ?? '/';
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://localhost');
    } catch {
      throw validationError('Malformed request URL');
    }
    const method = req.method ?? 'GET';
    const pathname = url.pathname;

    if (!pathname.startsWith('/api/')) {
      if (pathname === '/api') throw new HttpError(404, 'not_found', 'API route not found');
      await this.serveStatic(req, res, pathname);
      return;
    }

    // ---------------------------------------------------------------------
    // Human onboarding, login/logout/register/invite (cookie sessions)
    // ---------------------------------------------------------------------
    if (pathname === '/api/auth/bootstrap') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      if (!this.webBootstrapAllowed(req)) {
        throw new HttpError(
          403,
          'bootstrap_local_only',
          'The first admin can only be created from the browser on a local loopback deployment; use bootstrap-admin on the server',
        );
      }
      this.assertSameOrigin(req);
      const body = await this.readJsonBody(req);
      const result = await rt.accounts.bootstrapAdmin(body, { rememberMe: true });
      const cookie = serializeSessionCookie(result.token, {
        remember: result.rememberMe,
        expiresAt: result.expiresAt,
        secure: this.requestIsSecure(req),
      });
      sendJson(
        201,
        {
          actor: publicActor(result.actor),
          capabilities: this.capabilitiesFor(rt, result.actor),
          session: result.session,
          member: result.member,
        },
        null,
        { 'Set-Cookie': cookie },
      );
      return;
    }

    if (pathname === '/api/auth/register') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.assertSameOrigin(req);
      const body = await this.readJsonBody(req);
      const result = await rt.accounts.registerMember(body);
      sendJson(201, result);
      return;
    }

    if (pathname === '/api/auth/login') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.assertSameOrigin(req);
      const body = await this.readJsonBody(req);
      const result = await rt.accounts.login(body);
      const secure = this.requestIsSecure(req);
      const cookie = serializeSessionCookie(result.token, {
        remember: result.rememberMe,
        expiresAt: result.expiresAt,
        secure,
      });
      sendJson(
        200,
        {
          actor: publicActor(result.actor),
          capabilities: this.capabilitiesFor(rt, result.actor),
          session: result.session,
        },
        null,
        { 'Set-Cookie': cookie },
      );
      return;
    }

    if (pathname === '/api/auth/logout') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.assertSameOrigin(req);
      // The browser sends the current session id in the session header;
      // check it once against the cookie session before revoking, so a
      // stale tab cannot log out (or act as) a newer sign-in.
      const cookieToken = readCookie(req.headers.cookie, SESSION_COOKIE_NAME);
      let revoked = false;
      if (cookieToken) {
        const current = rt.accounts.authenticateSession(cookieToken);
        if (current) {
          const rawHeader = req.headers[SESSION_HEADER_NAME];
          const headerSessionId = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
          if (headerSessionId !== undefined && headerSessionId !== '' && headerSessionId !== current.session.id) {
            throw new HttpError(401, 'session_changed', 'Session changed in another tab; reload to continue');
          }
          revoked = rt.accounts.logout(cookieToken);
        }
      }
      sendJson(
        200,
        { ok: true, revoked },
        null,
        { 'Set-Cookie': serializeClearSessionCookie(this.requestIsSecure(req)) },
      );
      return;
    }

    if (pathname === '/api/auth/session') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const hasAuth =
        Boolean(req.headers.authorization) || readCookie(req.headers.cookie, SESSION_COOKIE_NAME) !== null;
      if (!hasAuth) {
        sendJson(200, this.unauthenticatedAuthState(rt, req));
        return;
      }
      const auth = this.authenticateRequest(rt, req, { required: true }) as {
        actor: Actor;
        session: PublicSession | null;
        viaCookie: boolean;
      };
      sendJson(200, {
        authenticated: true,
        actor: publicActor(auth.actor),
        capabilities: this.capabilitiesFor(rt, auth.actor),
        ...(auth.session ? { session: auth.session } : {}),
      });
      return;
    }

    if (pathname === '/api/auth/accept-invite') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.assertSameOrigin(req);
      const body = await this.readJsonBody(req);
      const result = await rt.accounts.acceptInvite(body);
      sendJson(200, result);
      return;
    }

    if (pathname === '/api/health') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const auth = this.authenticateRequest(rt, req, { required: false });
      const actor = auth?.actor ?? null;
      if (actor) setActor(actor);
      if (auth?.session) setSession(auth.session);
      sendJson(
        200,
        {
          ok: true,
          service: 'offclock',
          version: this.config.version,
          time: iso(rt.board.nowMs()),
          contextEnabled: rt.context.enabled,
          workspace: rt.meta,
          ...(actor ? { actor: publicActor(actor) } : {}),
        },
        actor,
      );
      return;
    }

    // ---------------------------------------------------------------------
    // Workspaces (V2 Step A): global catalog in the default database,
    // one isolated dedicated store set per workspace. No header = default.
    // ---------------------------------------------------------------------
    if (pathname === '/api/workspaces') {
      if (method === 'GET') {
        const catalogAuth = this.authenticateForWorkspaceCatalog(rt, req);
        setActor(catalogAuth.actor);
        if (catalogAuth.session) setSession(catalogAuth.session);
        const workspaces = this.listWorkspaces();
        sendJson(200, { workspaces, count: workspaces.length }, catalogAuth.actor);
        return;
      }
      if (method === 'POST') {
        // Creation is a default-workspace admin operation (the catalog
        // owner), regardless of any workspace header on the request.
        const createAuth = this.authenticateRequest(this.defaultRuntime, req, { required: true }) as {
          actor: Actor;
          session: PublicSession | null;
          viaCookie: boolean;
        };
        setActor(createAuth.actor);
        if (createAuth.session) setSession(createAuth.session);
        if (createAuth.viaCookie) this.assertSafeCookieRequest(req);
        const body = await this.readJsonBody(req);
        const workspace = this.createWorkspace(createAuth.actor, body);
        sendJson(201, { workspace }, createAuth.actor);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }

    const workspaceDetailMatch = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
    if (workspaceDetailMatch) {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const catalogAuth = this.authenticateForWorkspaceCatalog(rt, req);
      setActor(catalogAuth.actor);
      if (catalogAuth.session) setSession(catalogAuth.session);
      const workspaceId = this.decodeSegment(workspaceDetailMatch[1] as string);
      const workspace = this.listWorkspaces().find((item) => item.id === workspaceId);
      if (!workspace) throw new HttpError(404, 'workspace_not_found', `Workspace not found: ${workspaceId}`);
      sendJson(200, { workspace }, catalogAuth.actor);
      return;
    }

    const auth = this.authenticateRequest(rt, req, { required: true }) as {
      actor: Actor;
      session: PublicSession | null;
      viaCookie: boolean;
    };
    const actor = auth.actor;
    setActor(actor);
    if (auth.session) setSession(auth.session);
    if (auth.viaCookie) this.assertSafeCookieRequest(req);
    const query = url.searchParams;

    if (pathname === '/api/me') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      sendJson(
        200,
        {
          actor: publicActor(actor),
          capabilities: this.capabilitiesFor(rt, actor),
          workspace: rt.meta,
          ...(auth.session ? { session: auth.session } : {}),
        },
        actor,
      );
      return;
    }

    // ---------------------------------------------------------------------
    // Human members (admin-only creation/invites/registration decisions)
    // ---------------------------------------------------------------------
    const memberDecisionMatch = /^\/api\/members\/([^/]+)\/(approve|reject)$/.exec(pathname);
    if (memberDecisionMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const userId = this.decodeSegment(memberDecisionMatch[1] as string);
      const action = memberDecisionMatch[2] as string;
      const member = action === 'approve'
        ? rt.accounts.approveMember(actor, userId)
        : rt.accounts.rejectMember(actor, userId);
      sendJson(200, { member }, actor);
      return;
    }

    const memberDisableMatch = /^\/api\/members\/([^/]+)\/disable$/.exec(pathname);
    if (memberDisableMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const member = rt.accounts.disableMember(actor, this.decodeSegment(memberDisableMatch[1] as string));
      sendJson(200, { member }, actor);
      return;
    }

    if (pathname === '/api/members') {
      if (method === 'GET') {
        const members = rt.accounts.listMembers(actor);
        sendJson(200, { members, count: members.length }, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = await rt.accounts.createMember(actor, body);
        sendJson(201, result, actor);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }

    if (pathname === '/api/setup') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      if (actor.kind !== 'admin') {
        throw new HttpError(403, 'forbidden', 'Setup information requires the board admin token');
      }
      const installerPath = path.join(this.config.repoRoot, 'scripts', 'install-skill.mjs');
      sendJson(
        200,
        {
          boardUrl: this.baseUrl,
          version: this.config.version,
          contextEnabled: rt.context.enabled,
          workspaceRoot: this.config.workspaceRoot ?? null,
          mcpServerPath: this.config.mcpServerPath,
          skillDir: this.config.skillDir,
          installerPath,
          installDryRunCommand: `node ${shellQuote(installerPath)} --dry-run`,
          installTargetCommandTemplate: `node ${shellQuote(installerPath)} --target <your-harness-skills-dir>/offclock`,
          limits: {
            maxBodyBytes: MAX_BODY_BYTES,
            contextMaxBytes: this.config.contextMaxBytes,
            leaseSeconds: {
              min: MIN_LEASE_SECONDS,
              max: MAX_LEASE_SECONDS,
              default: this.config.defaultLeaseSeconds ?? DEFAULT_LEASE_SECONDS,
            },
            longPollMaxSeconds: LONG_POLL_MAX_SECONDS,
          },
        },
        actor,
      );
      return;
    }

    // ---------------------------------------------------------------------
    // Agents
    // ---------------------------------------------------------------------
    if (pathname === '/api/agents/register') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = rt.board.registerAgent(actor, body);
      sendJson(201, result, actor);
      return;
    }
    if (pathname === '/api/agents') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const agents = rt.board.listAgents(actor);
      sendJson(200, { agents, count: agents.length }, actor);
      return;
    }
    const rotateMatch = /^\/api\/agents\/([^/]+)\/rotate-token$/.exec(pathname);
    if (rotateMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const result = rt.board.rotateAgentToken(actor, this.decodeSegment(rotateMatch[1] as string));
      sendJson(200, result, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Tasks
    // ---------------------------------------------------------------------
    if (pathname === '/api/tasks') {
      if (method === 'GET') {
        const tasks = rt.board.listTasks(actor, {
          status: query.get('status') ?? undefined,
          kind: query.get('kind') ?? undefined,
          parentId: query.get('parentId') ?? undefined,
          assignee: query.get('assignee') ?? undefined,
          authorizationLevel: query.get('authorizationLevel') ?? undefined,
          responsibleGroupId: query.get('responsibleGroupId') ?? undefined,
          limit: query.get('limit') ?? undefined,
          offset: query.get('offset') ?? undefined,
        });
        sendJson(200, { tasks, count: tasks.length }, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = rt.board.createTask(actor, body, { idempotencyKey: this.idempotencyKeyFrom(req) });
        const headers: Record<string, string> = {};
        if (result.replayed) headers['Idempotency-Replayed'] = 'true';
        sendJson(result.replayed ? 200 : 201, result, actor, headers);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }

    const depsRemoveMatch = /^\/api\/tasks\/([^/]+)\/dependencies\/([^/]+)$/.exec(pathname);
    if (depsRemoveMatch) {
      if (method !== 'DELETE') this.methodNotAllowed(res, ['DELETE']);
      const taskId = this.decodeSegment(depsRemoveMatch[1] as string);
      const dependencyId = this.decodeSegment(depsRemoveMatch[2] as string);
      const task = rt.board.removeDependency(actor, taskId, dependencyId);
      sendJson(200, { task }, actor);
      return;
    }

    const transferMatch = /^\/api\/tasks\/([^/]+)\/transfer$/.exec(pathname);
    if (transferMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const task = rt.board.transferTask(actor, this.decodeSegment(transferMatch[1] as string), body);
      sendJson(200, { task }, actor);
      return;
    }

    const decisionMatch = /^\/api\/tasks\/([^/]+)\/decision$/.exec(pathname);
    if (decisionMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const task = rt.board.decideTask(actor, this.decodeSegment(decisionMatch[1] as string), body);
      sendJson(200, { task }, actor);
      return;
    }

    const takeoverMatch = /^\/api\/tasks\/([^/]+)\/takeover$/.exec(pathname);
    if (takeoverMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      // Human takeover is a session-only operation: bearer credentials
      // (admin or agent) never open this route, and the taker comes from
      // the authenticated session actor, never from the request body.
      if (!auth.viaCookie) throw forbidden('Human takeover requires a signed-in session');
      const body = await this.readJsonBody(req);
      const task = rt.board.takeoverTask(actor, this.decodeSegment(takeoverMatch[1] as string), body);
      sendJson(200, { task }, actor);
      return;
    }

    const taskActionMatch = /^\/api\/tasks\/([^/]+)\/(claim|renew|release|progress|dependencies)$/.exec(pathname);
    if (taskActionMatch) {
      const taskId = this.decodeSegment(taskActionMatch[1] as string);
      const action = taskActionMatch[2] as string;
      if (action === 'claim') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const result = rt.board.claimTask(actor, taskId, body);
        sendJson(200, result, actor);
        return;
      }
      if (action === 'renew') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const result = rt.board.renewLease(actor, taskId, body);
        sendJson(200, result, actor);
        return;
      }
      if (action === 'release') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const task = rt.board.releaseTask(actor, taskId, body);
        sendJson(200, { task }, actor);
        return;
      }
      if (action === 'progress') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const task = rt.board.postProgress(actor, taskId, body);
        sendJson(200, { task }, actor);
        return;
      }
      if (action === 'dependencies') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const task = rt.board.addDependencies(actor, taskId, body);
        sendJson(200, { task }, actor);
        return;
      }
    }

    const taskDetailMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (taskDetailMatch) {
      const taskId = this.decodeSegment(taskDetailMatch[1] as string);
      if (method === 'GET') {
        const task = rt.board.getTaskDetail(actor, taskId);
        sendJson(200, { task }, actor);
        return;
      }
      if (method === 'PATCH') {
        const body = await this.readJsonBody(req);
        const task = rt.board.updateTask(actor, taskId, body);
        sendJson(200, { task }, actor);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'PATCH']);
    }

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------
    if (pathname === '/api/events') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const page = rt.board.listEvents(actor, {
        after: query.get('after') ?? undefined,
        limit: query.get('limit') ?? undefined,
        taskId: query.get('taskId') ?? undefined,
      });
      sendJson(200, page, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Messages
    // ---------------------------------------------------------------------
    if (pathname === '/api/messages') {
      if (method === 'GET') {
        const messages = rt.board.listMessages(actor, {
          box: query.get('box') ?? undefined,
          unacknowledged: query.get('unacknowledged') ?? undefined,
          taskId: query.get('taskId') ?? undefined,
          threadId: query.get('threadId') ?? undefined,
          limit: query.get('limit') ?? undefined,
          offset: query.get('offset') ?? undefined,
        });
        sendJson(200, { messages, count: messages.length }, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = rt.board.sendMessage(actor, body, { idempotencyKey: this.idempotencyKeyFrom(req) });
        const headers: Record<string, string> = {};
        if (result.replayed) headers['Idempotency-Replayed'] = 'true';
        sendJson(result.replayed ? 200 : 201, result, actor, headers);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }
    if (pathname === '/api/messages/ack') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = rt.board.ackMessages(actor, body);
      sendJson(200, result, actor);
      return;
    }
    const messageAckMatch = /^\/api\/messages\/([^/]+)\/ack$/.exec(pathname);
    if (messageAckMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const result = rt.board.ackMessage(actor, this.decodeSegment(messageAckMatch[1] as string));
      sendJson(200, result, actor);
      return;
    }
    const messageDetailMatch = /^\/api\/messages\/([^/]+)$/.exec(pathname);
    if (messageDetailMatch) {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const message = rt.board.getMessage(actor, this.decodeSegment(messageDetailMatch[1] as string));
      sendJson(200, { message }, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Group governance (capacity, representatives, membership, freeze)
    // ---------------------------------------------------------------------
    if (pathname === '/api/groups') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const groups = rt.chat.listGroupGovernance(actor);
      sendJson(200, { groups, count: groups.length }, actor);
      return;
    }

    const groupRepMatch = /^\/api\/groups\/([^/]+)\/representatives\/(human|agent)\/([^/]+)$/.exec(pathname);
    if (groupRepMatch) {
      const groupId = this.decodeSegment(groupRepMatch[1] as string);
      const kind = groupRepMatch[2] as string;
      const subjectId = this.decodeSegment(groupRepMatch[3] as string);
      if (method === 'PUT') {
        const body = await this.readJsonBody(req);
        const group = rt.chat.authorizeRepresentative(actor, groupId, kind, subjectId, body);
        sendJson(200, { group }, actor);
        return;
      }
      if (method === 'DELETE') {
        const group = rt.chat.revokeRepresentative(actor, groupId, kind, subjectId, {
          reason: query.get('reason') ?? null,
        });
        sendJson(200, { group }, actor);
        return;
      }
      this.methodNotAllowed(res, ['PUT', 'DELETE']);
    }

    const groupRepSimpleMatch = /^\/api\/groups\/([^/]+)\/representatives\/([^/]+)$/.exec(pathname);
    if (groupRepSimpleMatch) {
      const groupId = this.decodeSegment(groupRepSimpleMatch[1] as string);
      const subjectId = this.decodeSegment(groupRepSimpleMatch[2] as string);
      if (method === 'PUT') {
        const body = await this.readJsonBody(req);
        const kind = query.get('kind') ?? query.get('subjectKind')
          ?? (isRecord(body) ? body.kind ?? body.subjectKind : undefined);
        const group = rt.chat.authorizeRepresentative(actor, groupId, kind, subjectId, body);
        sendJson(200, { group }, actor);
        return;
      }
      if (method === 'DELETE') {
        const kind = query.get('kind') ?? query.get('subjectKind');
        const group = rt.chat.revokeRepresentative(actor, groupId, kind, subjectId, {
          reason: query.get('reason') ?? null,
        });
        sendJson(200, { group }, actor);
        return;
      }
      this.methodNotAllowed(res, ['PUT', 'DELETE']);
    }

    const groupLeaveMatch = /^\/api\/groups\/([^/]+)\/leave$/.exec(pathname);
    if (groupLeaveMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const result = rt.chat.leaveGroup(actor, this.decodeSegment(groupLeaveMatch[1] as string));
      sendJson(200, result, actor);
      return;
    }

    const groupMembersMatch = /^\/api\/groups\/([^/]+)\/members$/.exec(pathname);
    if (groupMembersMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const group = rt.chat.addGroupMembers(actor, this.decodeSegment(groupMembersMatch[1] as string), body);
      sendJson(200, { group }, actor);
      return;
    }

    const groupDetailMatch = /^\/api\/groups\/([^/]+)$/.exec(pathname);
    if (groupDetailMatch) {
      const groupId = this.decodeSegment(groupDetailMatch[1] as string);
      if (method === 'GET') {
        const group = rt.chat.getGroupGovernance(actor, groupId);
        sendJson(200, { group }, actor);
        return;
      }
      if (method === 'PATCH') {
        const body = await this.readJsonBody(req);
        const group = rt.chat.setGroupLevel(actor, groupId, body);
        sendJson(200, { group }, actor);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'PATCH']);
    }

    // ---------------------------------------------------------------------
    // Chat (private, member-only; admin is a member like anyone else)
    // ---------------------------------------------------------------------
    if (pathname === '/api/chat/conversations') {
      if (method === 'GET') {
        const conversations = rt.chat.listConversations(actor);
        sendJson(200, { conversations, count: conversations.length }, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = rt.chat.createConversation(actor, body);
        sendJson(result.replayed ? 200 : 201, result, actor);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }

    const chatMessagesMatch = /^\/api\/chat\/conversations\/([^/]+)\/messages$/.exec(pathname);
    if (chatMessagesMatch) {
      const conversationId = this.decodeSegment(chatMessagesMatch[1] as string);
      if (method === 'GET') {
        const page = rt.chat.listMessages(actor, conversationId, {
          after: query.get('after') ?? undefined,
          before: query.get('before') ?? undefined,
          limit: query.get('limit') ?? undefined,
        });
        sendJson(200, page, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = rt.chat.sendMessage(actor, conversationId, body, {
          idempotencyKey: this.idempotencyKeyFrom(req),
        });
        const headers: Record<string, string> = {};
        if (result.replayed) headers['Idempotency-Replayed'] = 'true';
        sendJson(result.replayed ? 200 : 201, result, actor, headers);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }

    const chatReadMatch = /^\/api\/chat\/conversations\/([^/]+)\/read$/.exec(pathname);
    if (chatReadMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = rt.chat.markRead(actor, this.decodeSegment(chatReadMatch[1] as string), body);
      sendJson(200, result, actor);
      return;
    }

    const chatDetailMatch = /^\/api\/chat\/conversations\/([^/]+)$/.exec(pathname);
    if (chatDetailMatch) {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const conversation = rt.chat.getConversation(actor, this.decodeSegment(chatDetailMatch[1] as string));
      sendJson(200, { conversation }, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Personal WeChat ClawBot bridge (admin-only)
    // ---------------------------------------------------------------------
    if (pathname === '/api/weixin/status') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'WeChat bridge requires the board admin');
      sendJson(200, rt.weixin.status(), actor);
      return;
    }
    if (pathname === '/api/weixin/connect') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'WeChat bridge requires the board admin');
      const body = await this.readJsonBody(req);
      sendJson(200, await rt.weixin.connect(actor, body), actor);
      return;
    }
    if (pathname === '/api/weixin/disconnect') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'WeChat bridge requires the board admin');
      sendJson(200, await rt.weixin.disconnect(actor), actor);
      return;
    }
    if (pathname === '/api/weixin/verify-code') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'WeChat bridge requires the board admin');
      const body = await this.readJsonBody(req);
      sendJson(200, await rt.weixin.submitVerifyCode(actor, body), actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Check-in / heartbeat
    // ---------------------------------------------------------------------
    if (pathname === '/api/check-in') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      let clientClosed = false;
      res.on('close', () => {
        if (!res.writableEnded) clientClosed = true;
      });
      const result = await rt.board.checkIn(actor, body, {
        shouldStop: () => this.closing || clientClosed,
      });
      if (clientClosed || res.writableEnded) return;
      sendJson(200, result, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Context sync
    // ---------------------------------------------------------------------
    if (pathname === '/api/context/read') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = await rt.context.read(actor, body);
      sendJson(200, result, actor);
      return;
    }
    if (pathname === '/api/context/ack') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = rt.context.ack(actor, body);
      sendJson(200, result, actor);
      return;
    }
    if (pathname === '/api/context/state') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const state = rt.context.getState(actor, query.get('agentId') ?? undefined);
      sendJson(200, { ...state, count: state.states.length }, actor);
      return;
    }

    throw new HttpError(404, 'not_found', 'API route not found');
  }
}
