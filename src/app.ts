import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  AccountService,
  ensureAdminToken,
  readCookie,
  serializeClearLegacySessionCookie,
  serializeClearSessionCookie,
  serializeSessionCookie,
  LEGACY_SESSION_COOKIE_NAME,
  LEGACY_SESSION_HEADER_NAME,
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
import { HttpError, isHttpError, unauthorized, validationError } from './errors.ts';
import { OffclockService } from './offclock.ts';
import { BoardStore } from './store.ts';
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
  readonly offclock: OffclockService;
  readonly context: ContextService;
  readonly accounts: AccountService;
  readonly weixin: WeixinBridgeService;
  readonly adminTokenInfo: AdminTokenInfo;
  readonly server: Server;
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
    this.store = new BoardStore(this.config.dataDir);
    const now = options.now ?? (() => Date.now());
    try {
      this.adminTokenInfo = ensureAdminToken(this.store, this.config.dataDir, this.config.adminTokenEnv);
      this.accounts = new AccountService(this.store, { now });
      this.board = new BoardService(this.store, {
        now,
        defaultLeaseSeconds: this.config.defaultLeaseSeconds,
      });
      this.chat = new ChatService(this.store, { now });
      this.board.setChatSummaryProvider((agentId, nowMs) => this.chat.getChatSummary(agentId, nowMs));
      this.offclock = new OffclockService(this.store, this.board, { now });
      this.context = new ContextService(this.store, {
        workspaceRoot: this.config.workspaceRoot,
        dataDir: this.config.dataDir,
        maxBytes: this.config.contextMaxBytes,
        now,
      });
      this.weixin = new WeixinBridgeService(this.store, this.chat, this.config.version, {
        now,
        ...(options.weixin ?? {}),
      });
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
    this.reaperTimer = setInterval(() => {
      if (this.closing) return;
      try {
        this.board.reapExpiredLeases();
      } catch (error) {
        if (!this.store.isClosed()) this.logError(error);
      }
    }, REAPER_INTERVAL_MS);
    this.reaperTimer.unref();
    this.weixin.resume();
    return { url: this.baseUrl, port: this.port };
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.closing = true;
      if (this.reaperTimer) {
        clearInterval(this.reaperTimer);
        this.reaperTimer = null;
      }
      await this.weixin.close();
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
      this.store.close();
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
    try {
      this.applySecurityHeaders(res);
      await this.route(req, res, setActor, setSession);
    } catch (error) {
      this.sendError(res, error, actor);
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
    req: IncomingMessage,
    options: { required: boolean },
  ): { actor: Actor; session: PublicSession | null; viaCookie: boolean } | null {
    const header = req.headers.authorization;
    if (header) {
      const token = this.extractToken(req);
      if (!token) throw unauthorized('Malformed Authorization header');
      const actor = this.board.authenticate(token);
      if (!actor) throw unauthorized();
      return { actor, session: null, viaCookie: false };
    }
    const cookieToken =
      readCookie(req.headers.cookie, SESSION_COOKIE_NAME) ??
      readCookie(req.headers.cookie, LEGACY_SESSION_COOKIE_NAME);
    if (!cookieToken) {
      if (options.required) throw unauthorized('Missing session cookie or bearer token');
      return null;
    }
    const result = this.accounts.authenticateSession(cookieToken);
    if (!result) throw unauthorized('Invalid or expired session');
    const rawHeader = req.headers[SESSION_HEADER_NAME] ?? req.headers[LEGACY_SESSION_HEADER_NAME];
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

  private unauthenticatedAuthState(req: IncomingMessage): {
    authenticated: false;
    hasAdmin: boolean;
    canBootstrapAdmin: boolean;
    registrationOpen: boolean;
  } {
    const hasAdmin = this.accounts.hasAdminAccount();
    return {
      authenticated: false,
      hasAdmin,
      canBootstrapAdmin: !hasAdmin && this.webBootstrapAllowed(req),
      registrationOpen: hasAdmin,
    };
  }

  private capabilitiesFor(actor: Actor): { admin: boolean; agent: boolean; member: boolean; contextEnabled: boolean } {
    return {
      admin: actor.kind === 'admin',
      agent: actor.kind === 'agent',
      member: actor.kind === 'member',
      contextEnabled: this.context.enabled,
    };
  }

  private withInbox(actor: Actor | null, body: unknown): unknown {
    if (actor?.kind === 'agent' && isRecord(body) && !('inbox' in body)) {
      try {
        return { ...body, inbox: this.board.getInboxSummary(actor.id) };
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
    headers: Record<string, string | string[]> = {},
  ): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(this.withInbox(actor, body));
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', Buffer.byteLength(payload));
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    res.end(payload);
  }

  private sendError(res: ServerResponse, error: unknown, actor: Actor | null): void {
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
    const payload = JSON.stringify(this.withInbox(actor, { error: errorBody }));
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
  ): Promise<void> {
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
      const result = await this.accounts.bootstrapAdmin(body, { rememberMe: true });
      const cookie = serializeSessionCookie(result.token, {
        remember: result.rememberMe,
        expiresAt: result.expiresAt,
        secure: this.requestIsSecure(req),
      });
      this.sendJson(
        res,
        201,
        {
          actor: publicActor(result.actor),
          capabilities: this.capabilitiesFor(result.actor),
          session: result.session,
          member: result.member,
        },
        null,
        { 'Set-Cookie': [cookie, serializeClearLegacySessionCookie(this.requestIsSecure(req))] },
      );
      return;
    }

    if (pathname === '/api/auth/register') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.assertSameOrigin(req);
      const body = await this.readJsonBody(req);
      const result = await this.accounts.registerMember(body);
      this.sendJson(res, 201, result);
      return;
    }

    if (pathname === '/api/auth/login') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.assertSameOrigin(req);
      const body = await this.readJsonBody(req);
      const result = await this.accounts.login(body);
      const secure = this.requestIsSecure(req);
      const cookie = serializeSessionCookie(result.token, {
        remember: result.rememberMe,
        expiresAt: result.expiresAt,
        secure,
      });
      this.sendJson(
        res,
        200,
        {
          actor: publicActor(result.actor),
          capabilities: this.capabilitiesFor(result.actor),
          session: result.session,
        },
        null,
        { 'Set-Cookie': [cookie, serializeClearLegacySessionCookie(this.requestIsSecure(req))] },
      );
      return;
    }

    if (pathname === '/api/auth/logout') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.assertSameOrigin(req);
      // Revoke every session cookie the browser still holds (new and
      // legacy names) so a pre-rename session cannot resurface after
      // logout when both cookies are present.
      const cookieTokens = [
        readCookie(req.headers.cookie, SESSION_COOKIE_NAME),
        readCookie(req.headers.cookie, LEGACY_SESSION_COOKIE_NAME),
      ].filter((token): token is string => token !== null && token !== '');
      let revoked = false;
      for (const cookieToken of new Set(cookieTokens)) {
        const current = this.accounts.authenticateSession(cookieToken);
        if (!current) continue;
        const rawHeader = req.headers[SESSION_HEADER_NAME] ?? req.headers[LEGACY_SESSION_HEADER_NAME];
        const headerSessionId = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
        if (headerSessionId !== undefined && headerSessionId !== '' && headerSessionId !== current.session.id) {
          throw new HttpError(401, 'session_changed', 'Session changed in another tab; reload to continue');
        }
        revoked = this.accounts.logout(cookieToken) || revoked;
      }
      this.sendJson(
        res,
        200,
        { ok: true, revoked },
        null,
        {
          'Set-Cookie': [
            serializeClearSessionCookie(this.requestIsSecure(req)),
            serializeClearLegacySessionCookie(this.requestIsSecure(req)),
          ],
        },
      );
      return;
    }

    if (pathname === '/api/auth/session') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const hasAuth =
        Boolean(req.headers.authorization) ||
        readCookie(req.headers.cookie, SESSION_COOKIE_NAME) !== null ||
        readCookie(req.headers.cookie, LEGACY_SESSION_COOKIE_NAME) !== null;
      if (!hasAuth) {
        this.sendJson(res, 200, this.unauthenticatedAuthState(req));
        return;
      }
      const auth = this.authenticateRequest(req, { required: true }) as {
        actor: Actor;
        session: PublicSession | null;
        viaCookie: boolean;
      };
      this.sendJson(res, 200, {
        authenticated: true,
        actor: publicActor(auth.actor),
        capabilities: this.capabilitiesFor(auth.actor),
        ...(auth.session ? { session: auth.session } : {}),
      });
      return;
    }

    if (pathname === '/api/auth/accept-invite') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.assertSameOrigin(req);
      const body = await this.readJsonBody(req);
      const result = await this.accounts.acceptInvite(body);
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/health') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const auth = this.authenticateRequest(req, { required: false });
      const actor = auth?.actor ?? null;
      if (actor) setActor(actor);
      if (auth?.session) setSession(auth.session);
      this.sendJson(
        res,
        200,
        {
          ok: true,
          service: 'offclock',
          version: this.config.version,
          time: iso(this.board.nowMs()),
          contextEnabled: this.context.enabled,
          ...(actor ? { actor: publicActor(actor) } : {}),
        },
        actor,
      );
      return;
    }

    const auth = this.authenticateRequest(req, { required: true }) as {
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
      this.sendJson(
        res,
        200,
        {
          actor: publicActor(actor),
          capabilities: this.capabilitiesFor(actor),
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
        ? this.accounts.approveMember(actor, userId)
        : this.accounts.rejectMember(actor, userId);
      this.sendJson(res, 200, { member }, actor);
      return;
    }

    if (pathname === '/api/members') {
      if (method === 'GET') {
        const members = this.accounts.listMembers(actor);
        this.sendJson(res, 200, { members, count: members.length }, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = await this.accounts.createMember(actor, body);
        this.sendJson(res, 201, result, actor);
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
      this.sendJson(
        res,
        200,
        {
          boardUrl: this.baseUrl,
          version: this.config.version,
          contextEnabled: this.context.enabled,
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
      const result = this.board.registerAgent(actor, body);
      this.sendJson(res, 201, result, actor);
      return;
    }
    if (pathname === '/api/agents') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const agents = this.board.listAgents(actor);
      this.sendJson(res, 200, { agents, count: agents.length }, actor);
      return;
    }
    const rotateMatch = /^\/api\/agents\/([^/]+)\/rotate-token$/.exec(pathname);
    if (rotateMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const result = this.board.rotateAgentToken(actor, this.decodeSegment(rotateMatch[1] as string));
      this.sendJson(res, 200, result, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Tasks
    // ---------------------------------------------------------------------
    if (pathname === '/api/tasks') {
      if (method === 'GET') {
        const tasks = this.board.listTasks(actor, {
          status: query.get('status') ?? undefined,
          kind: query.get('kind') ?? undefined,
          parentId: query.get('parentId') ?? undefined,
          assignee: query.get('assignee') ?? undefined,
          limit: query.get('limit') ?? undefined,
          offset: query.get('offset') ?? undefined,
        });
        this.sendJson(res, 200, { tasks, count: tasks.length }, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = this.board.createTask(actor, body, { idempotencyKey: this.idempotencyKeyFrom(req) });
        const headers: Record<string, string> = {};
        if (result.replayed) headers['Idempotency-Replayed'] = 'true';
        this.sendJson(res, result.replayed ? 200 : 201, result, actor, headers);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }

    const depsRemoveMatch = /^\/api\/tasks\/([^/]+)\/dependencies\/([^/]+)$/.exec(pathname);
    if (depsRemoveMatch) {
      if (method !== 'DELETE') this.methodNotAllowed(res, ['DELETE']);
      const taskId = this.decodeSegment(depsRemoveMatch[1] as string);
      const dependencyId = this.decodeSegment(depsRemoveMatch[2] as string);
      const task = this.board.removeDependency(actor, taskId, dependencyId);
      this.sendJson(res, 200, { task }, actor);
      return;
    }

    const taskActionMatch = /^\/api\/tasks\/([^/]+)\/(claim|renew|release|progress|dependencies)$/.exec(pathname);
    if (taskActionMatch) {
      const taskId = this.decodeSegment(taskActionMatch[1] as string);
      const action = taskActionMatch[2] as string;
      if (action === 'claim') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const result = this.board.claimTask(actor, taskId, body);
        this.sendJson(res, 200, result, actor);
        return;
      }
      if (action === 'renew') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const result = this.board.renewLease(actor, taskId, body);
        this.sendJson(res, 200, result, actor);
        return;
      }
      if (action === 'release') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const task = this.board.releaseTask(actor, taskId, body);
        this.sendJson(res, 200, { task }, actor);
        return;
      }
      if (action === 'progress') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const task = this.board.postProgress(actor, taskId, body);
        this.sendJson(res, 200, { task }, actor);
        return;
      }
      if (action === 'dependencies') {
        if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
        const body = await this.readJsonBody(req);
        const task = this.board.addDependencies(actor, taskId, body);
        this.sendJson(res, 200, { task }, actor);
        return;
      }
    }

    const taskDetailMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (taskDetailMatch) {
      const taskId = this.decodeSegment(taskDetailMatch[1] as string);
      if (method === 'GET') {
        const task = this.board.getTaskDetail(actor, taskId);
        this.sendJson(res, 200, { task }, actor);
        return;
      }
      if (method === 'PATCH') {
        const body = await this.readJsonBody(req);
        const task = this.board.updateTask(actor, taskId, body);
        this.sendJson(res, 200, { task }, actor);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'PATCH']);
    }

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------
    if (pathname === '/api/events') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const page = this.board.listEvents(actor, {
        after: query.get('after') ?? undefined,
        limit: query.get('limit') ?? undefined,
        taskId: query.get('taskId') ?? undefined,
      });
      this.sendJson(res, 200, page, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Messages
    // ---------------------------------------------------------------------
    if (pathname === '/api/messages') {
      if (method === 'GET') {
        const messages = this.board.listMessages(actor, {
          box: query.get('box') ?? undefined,
          unacknowledged: query.get('unacknowledged') ?? undefined,
          taskId: query.get('taskId') ?? undefined,
          threadId: query.get('threadId') ?? undefined,
          limit: query.get('limit') ?? undefined,
          offset: query.get('offset') ?? undefined,
        });
        this.sendJson(res, 200, { messages, count: messages.length }, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = this.board.sendMessage(actor, body, { idempotencyKey: this.idempotencyKeyFrom(req) });
        const headers: Record<string, string> = {};
        if (result.replayed) headers['Idempotency-Replayed'] = 'true';
        this.sendJson(res, result.replayed ? 200 : 201, result, actor, headers);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }
    if (pathname === '/api/messages/ack') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = this.board.ackMessages(actor, body);
      this.sendJson(res, 200, result, actor);
      return;
    }
    const messageAckMatch = /^\/api\/messages\/([^/]+)\/ack$/.exec(pathname);
    if (messageAckMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const result = this.board.ackMessage(actor, this.decodeSegment(messageAckMatch[1] as string));
      this.sendJson(res, 200, result, actor);
      return;
    }
    const messageDetailMatch = /^\/api\/messages\/([^/]+)$/.exec(pathname);
    if (messageDetailMatch) {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const message = this.board.getMessage(actor, this.decodeSegment(messageDetailMatch[1] as string));
      this.sendJson(res, 200, { message }, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Chat (private, member-only; admin is a member like anyone else)
    // ---------------------------------------------------------------------
    if (pathname === '/api/chat/conversations') {
      if (method === 'GET') {
        const conversations = this.chat.listConversations(actor);
        this.sendJson(res, 200, { conversations, count: conversations.length }, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = this.chat.createConversation(actor, body);
        this.sendJson(res, result.replayed ? 200 : 201, result, actor);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }

    const chatMessagesMatch = /^\/api\/chat\/conversations\/([^/]+)\/messages$/.exec(pathname);
    if (chatMessagesMatch) {
      const conversationId = this.decodeSegment(chatMessagesMatch[1] as string);
      if (method === 'GET') {
        const page = this.chat.listMessages(actor, conversationId, {
          after: query.get('after') ?? undefined,
          before: query.get('before') ?? undefined,
          limit: query.get('limit') ?? undefined,
        });
        this.sendJson(res, 200, page, actor);
        return;
      }
      if (method === 'POST') {
        const body = await this.readJsonBody(req);
        const result = this.chat.sendMessage(actor, conversationId, body, {
          idempotencyKey: this.idempotencyKeyFrom(req),
        });
        const headers: Record<string, string> = {};
        if (result.replayed) headers['Idempotency-Replayed'] = 'true';
        this.sendJson(res, result.replayed ? 200 : 201, result, actor, headers);
        return;
      }
      this.methodNotAllowed(res, ['GET', 'POST']);
    }

    const chatReadMatch = /^\/api\/chat\/conversations\/([^/]+)\/read$/.exec(pathname);
    if (chatReadMatch) {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = this.chat.markRead(actor, this.decodeSegment(chatReadMatch[1] as string), body);
      this.sendJson(res, 200, result, actor);
      return;
    }

    const chatDetailMatch = /^\/api\/chat\/conversations\/([^/]+)$/.exec(pathname);
    if (chatDetailMatch) {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const conversation = this.chat.getConversation(actor, this.decodeSegment(chatDetailMatch[1] as string));
      this.sendJson(res, 200, { conversation }, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Personal WeChat ClawBot bridge (admin-only)
    // ---------------------------------------------------------------------
    if (pathname === '/api/weixin/status') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'WeChat bridge requires the board admin');
      this.sendJson(res, 200, this.weixin.status(), actor);
      return;
    }
    if (pathname === '/api/weixin/connect') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'WeChat bridge requires the board admin');
      const body = await this.readJsonBody(req);
      this.sendJson(res, 200, await this.weixin.connect(actor, body), actor);
      return;
    }
    if (pathname === '/api/weixin/disconnect') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'WeChat bridge requires the board admin');
      this.sendJson(res, 200, await this.weixin.disconnect(actor), actor);
      return;
    }
    if (pathname === '/api/weixin/verify-code') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'WeChat bridge requires the board admin');
      const body = await this.readJsonBody(req);
      this.sendJson(res, 200, await this.weixin.submitVerifyCode(actor, body), actor);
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
      const result = await this.board.checkIn(actor, body, {
        shouldStop: () => this.closing || clientClosed,
      });
      if (clientClosed || res.writableEnded) return;
      this.sendJson(res, 200, result, actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Offclock (admin-only return briefing)
    // ---------------------------------------------------------------------
    if (pathname === '/api/offclock') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      this.sendJson(res, 200, this.offclock.get(actor), actor);
      return;
    }
    if (pathname === '/api/offclock/start') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      this.sendJson(res, 201, this.offclock.start(actor), actor);
      return;
    }
    if (pathname === '/api/offclock/end') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      this.sendJson(res, 200, this.offclock.end(actor, body), actor);
      return;
    }

    // ---------------------------------------------------------------------
    // Context sync
    // ---------------------------------------------------------------------
    if (pathname === '/api/context/read') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = await this.context.read(actor, body);
      this.sendJson(res, 200, result, actor);
      return;
    }
    if (pathname === '/api/context/ack') {
      if (method !== 'POST') this.methodNotAllowed(res, ['POST']);
      const body = await this.readJsonBody(req);
      const result = this.context.ack(actor, body);
      this.sendJson(res, 200, result, actor);
      return;
    }
    if (pathname === '/api/context/state') {
      if (method !== 'GET') this.methodNotAllowed(res, ['GET']);
      const state = this.context.getState(actor, query.get('agentId') ?? undefined);
      this.sendJson(res, 200, { ...state, count: state.states.length }, actor);
      return;
    }

    throw new HttpError(404, 'not_found', 'API route not found');
  }
}

