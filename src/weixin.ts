import { adminActor } from './board.ts';
import type { Actor } from './board.ts';
import { ChatService } from './chat.ts';
import { conflict, forbidden, validationError } from './errors.ts';
import { BoardStore } from './store.ts';
import { canonicalJson, isRecord, iso, sha256Hex } from './util.ts';
import {
  WeixinProtocolClient,
  WeixinProtocolError,
  WEIXIN_FIXED_ORIGIN,
  validateTrustedRedirectHost,
  validateTrustedWeixinBaseUrl,
} from './weixin-protocol.ts';
import type {
  WeixinMessage,
  WeixinQrStatusResponse,
  WeixinUpdatesResponse,
} from './weixin-protocol.ts';

// Direct personal WeChat ClawBot bridge: self-bind QR login, one explicitly
// selected admin-member chat conversation, owner-only text inbound as admin,
// and other-member replies relayed only to the confirmed owner. Credentials
// and cursors live in SQLite so a restart resumes the bridge; disconnect
// deletes the bridge row and stops both loops.

export type WeixinBridgeState =
  | 'disconnected'
  | 'starting'
  | 'awaiting_scan'
  | 'scanned'
  | 'pin_required'
  | 'refreshing'
  | 'connected'
  | 'error';

export interface WeixinPublicStatus {
  connected: boolean;
  state: WeixinBridgeState;
  conversationId: string | null;
  conversationTitle: string | null;
  qrImage: string | null;
  needsVerifyCode: boolean;
  error: string | null;
}

export interface WeixinBridgeOptions {
  fetchImpl?: typeof fetch;
  qrPollIntervalMs?: number;
  pollIntervalMs?: number;
  setupTimeoutMs?: number;
  longPollTimeoutMs?: number;
  timeoutMs?: number;
  sessionPauseMs?: number;
  retryDelayMs?: number;
  backoffDelayMs?: number;
  now?: () => number;
}

interface PersistedBridgeRow {
  id: number;
  conversation_id: string;
  bot_id: string;
  bot_token: string;
  owner_user_id: string;
  api_base_url: string;
  context_token: string | null;
  updates_cursor: string;
  outbound_cursor: number;
  connected_at_ms: number;
  updated_at: string;
}

interface SetupSession {
  conversationId: string;
  conversationTitle: string;
  state: 'starting' | 'awaiting_scan' | 'scanned' | 'pin_required' | 'refreshing' | 'error';
  qrcode: string;
  qrImage: string | null;
  needsVerifyCode: boolean;
  verifyCode: string | null;
  verifyCodeWaiter: (() => void) | null;
  error: string | null;
  refreshCount: number;
  currentBaseUrl: string;
  controller: AbortController;
  deadlineTimer: NodeJS.Timeout | null;
  loop: Promise<void> | null;
}

interface BridgeRuntime {
  controller: AbortController;
  row: PersistedBridgeRow;
  loops: Promise<void>[];
  updatesError: string | null;
  relayError: string | null;
}

interface RelayMessageRow {
  seq: number;
  id: string;
  sender_kind: string;
  sender_name: string;
  body: string;
}

interface ConfirmedCredentials {
  botToken: string;
  botId: string;
  ownerUserId: string;
  baseUrl: string;
}

const MAX_QR_REFRESH = 3;
const MAX_CHAT_BODY = 20_000;
const MAX_CONVERSATION_ID = 100;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function requireAdmin(actor: Actor): void {
  if (actor.kind !== 'admin') throw forbidden('WeChat bridge requires the board admin');
}

function requiredConversationId(rawInput: unknown): string {
  if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
  const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && key !== 'conversationId');
  if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
  const value = rawInput.conversationId;
  if (typeof value !== 'string') throw validationError('conversationId must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw validationError('conversationId must not be empty');
  if (trimmed.length > MAX_CONVERSATION_ID) {
    throw validationError(`conversationId must be at most ${MAX_CONVERSATION_ID} characters`);
  }
  return trimmed;
}

function requiredVerifyCode(rawInput: unknown): string {
  if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
  const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && key !== 'code');
  if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
  const value = rawInput.code;
  if (typeof value !== 'string') throw validationError('code must be a string');
  const trimmed = value.trim();
  if (!/^\d{1,12}$/.test(trimmed)) throw validationError('code must be 1 to 12 digits');
  return trimmed;
}

function numericMessageField(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return null;
}

function numericTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function inboundDedupeKey(message: WeixinMessage): string {
  const messageId = numericMessageField(message.message_id);
  if (messageId !== null) return `mid:${messageId}`;
  const seq = numericMessageField(message.seq);
  if (seq !== null) return `seq:${seq}`;
  if (typeof message.client_id === 'string' && message.client_id.trim() !== '') {
    return `cid:${message.client_id.trim()}`;
  }
  return `hash:${sha256Hex(canonicalJson(message))}`;
}

function extractText(message: WeixinMessage): string | null {
  if (!Array.isArray(message.item_list)) return null;
  const parts: string[] = [];
  for (const item of message.item_list) {
    if (!isRecord(item)) continue;
    if (Number(item.type) !== 1) continue;
    if (!isRecord(item.text_item)) continue;
    if (typeof item.text_item.text !== 'string') continue;
    const text = item.text_item.text;
    if (text.trim().length > 0) parts.push(text);
  }
  if (parts.length === 0) return null;
  const body = parts.join('\n');
  if (body.trim().length === 0 || body.length > MAX_CHAT_BODY) return null;
  return body;
}

function setupErrorCode(error: unknown): string {
  if (error instanceof WeixinProtocolError) {
    if (error.code === 'untrusted_destination') return 'untrusted_destination';
    if (error.code === 'qr_render_failed') return 'qr_render_failed';
    if (error.code === 'qr_invalid_response' || error.code === 'invalid_json') return 'qr_invalid_response';
  }
  return 'qr_request_failed';
}

export class WeixinBridgeService {
  readonly store: BoardStore;
  readonly chat: ChatService;
  private readonly protocol: WeixinProtocolClient;
  private readonly now: () => number;
  private readonly qrPollIntervalMs: number;
  private readonly pollIntervalMs: number;
  private readonly setupTimeoutMs: number;
  private readonly longPollTimeoutMs: number;
  private readonly timeoutMs: number;
  private readonly sessionPauseMs: number;
  private readonly retryDelayMs: number;
  private readonly backoffDelayMs: number;
  private setup: SetupSession | null = null;
  private runtime: BridgeRuntime | null = null;
  private resumeError: string | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;

  constructor(store: BoardStore, chat: ChatService, configVersion: string, options: WeixinBridgeOptions = {}) {
    this.store = store;
    this.chat = chat;
    this.now = options.now ?? (() => Date.now());
    this.qrPollIntervalMs = options.qrPollIntervalMs ?? 1_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.setupTimeoutMs = options.setupTimeoutMs ?? 480_000;
    this.longPollTimeoutMs = options.longPollTimeoutMs ?? 35_000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.sessionPauseMs = options.sessionPauseMs ?? 3_600_000;
    this.retryDelayMs = options.retryDelayMs ?? 2_000;
    this.backoffDelayMs = options.backoffDelayMs ?? 30_000;
    this.protocol = new WeixinProtocolClient({
      version: configVersion,
      fetchImpl: options.fetchImpl,
      timeoutMs: this.timeoutMs,
      longPollTimeoutMs: this.longPollTimeoutMs,
    });
  }

  status(): WeixinPublicStatus {
    if (this.setup) {
      const setup = this.setup;
      return {
        connected: false,
        state: setup.state,
        conversationId: setup.conversationId,
        conversationTitle: setup.conversationTitle,
        qrImage: setup.state === 'error' ? null : setup.qrImage,
        needsVerifyCode: setup.state === 'pin_required' && setup.needsVerifyCode,
        error: setup.error,
      };
    }
    if (this.runtime) {
      const runtime = this.runtime;
      return {
        connected: true,
        state: 'connected',
        conversationId: runtime.row.conversation_id,
        conversationTitle: this.conversationTitle(runtime.row.conversation_id),
        qrImage: null,
        needsVerifyCode: false,
        error: runtime.updatesError ?? runtime.relayError,
      };
    }
    if (this.resumeError) {
      return {
        connected: false,
        state: 'error',
        conversationId: null,
        conversationTitle: null,
        qrImage: null,
        needsVerifyCode: false,
        error: this.resumeError,
      };
    }
    return {
      connected: false,
      state: 'disconnected',
      conversationId: null,
      conversationTitle: null,
      qrImage: null,
      needsVerifyCode: false,
      error: null,
    };
  }

  async connect(actor: Actor, rawInput: unknown): Promise<WeixinPublicStatus> {
    requireAdmin(actor);
    const conversationId = requiredConversationId(rawInput);
    if (this.runtime) throw conflict('weixin_already_connected', 'Disconnect the current WeChat bridge before connecting again');
    const conversation = this.chat.getConversation(actor, conversationId);
    const title = this.conversationTitle(conversationId) ?? conversation.name ?? conversationId;
    await this.cancelSetup();
    this.resumeError = null;
    const session: SetupSession = {
      conversationId,
      conversationTitle: title,
      state: 'starting',
      qrcode: '',
      qrImage: null,
      needsVerifyCode: false,
      verifyCode: null,
      verifyCodeWaiter: null,
      error: null,
      refreshCount: 1,
      currentBaseUrl: WEIXIN_FIXED_ORIGIN,
      controller: new AbortController(),
      deadlineTimer: null,
      loop: null,
    };
    this.setup = session;
    if (this.setupTimeoutMs > 0) {
      session.deadlineTimer = setTimeout(() => {
        if (this.setup !== session || session.state === 'error') return;
        session.state = 'error';
        session.error = 'qr_timeout';
        session.qrImage = null;
        session.needsVerifyCode = false;
        session.verifyCode = null;
        this.wakeVerifyWaiter(session);
        session.controller.abort();
      }, this.setupTimeoutMs);
      session.deadlineTimer.unref();
    }
    try {
      const qr = await this.protocol.getBotQrcode(session.controller.signal);
      if (this.setup !== session || session.controller.signal.aborted) return this.status();
      session.qrcode = qr.qrcode;
      session.qrImage = qr.qrImage;
      session.state = 'awaiting_scan';
      session.error = null;
      session.loop = this.runSetup(session);
    } catch (error) {
      if (this.setup !== session || session.controller.signal.aborted) return this.status();
      this.failSetup(session, setupErrorCode(error));
    }
    return this.status();
  }

  async submitVerifyCode(actor: Actor, rawInput: unknown): Promise<WeixinPublicStatus> {
    requireAdmin(actor);
    const code = requiredVerifyCode(rawInput);
    const session = this.setup;
    if (!session || !session.needsVerifyCode || session.state !== 'pin_required') {
      throw conflict('weixin_pin_not_required', 'WeChat is not currently asking for a PIN');
    }
    session.verifyCode = code;
    session.needsVerifyCode = false;
    session.state = 'awaiting_scan';
    session.error = null;
    this.wakeVerifyWaiter(session);
    return this.status();
  }

  async disconnect(actor: Actor): Promise<WeixinPublicStatus> {
    requireAdmin(actor);
    await this.cancelSetup();
    await this.cancelRuntime();
    this.store.run('DELETE FROM weixin_bridge WHERE id = 1');
    this.resumeError = null;
    return this.status();
  }

  resume(): void {
    if (this.closed || this.runtime || this.setup) return;
    const row = this.store.get<PersistedBridgeRow>('SELECT * FROM weixin_bridge WHERE id = 1');
    if (!row) return;
    let baseUrl: string;
    try {
      baseUrl = validateTrustedWeixinBaseUrl(row.api_base_url);
    } catch {
      this.store.run('DELETE FROM weixin_bridge WHERE id = 1');
      this.resumeError = 'untrusted_destination';
      return;
    }
    if (
      typeof row.conversation_id !== 'string'
      || row.conversation_id.length === 0
      || typeof row.bot_token !== 'string'
      || row.bot_token.length === 0
      || typeof row.owner_user_id !== 'string'
      || row.owner_user_id.length === 0
    ) {
      this.store.run('DELETE FROM weixin_bridge WHERE id = 1');
      this.resumeError = 'resume_failed';
      return;
    }
    this.resumeError = null;
    this.startRuntime({ ...row, api_base_url: baseUrl });
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      this.closed = true;
      await this.cancelSetup();
      await this.cancelRuntime();
    })();
    return this.closing;
  }

  private isStopped(runtime: BridgeRuntime): boolean {
    return this.closed || runtime.controller.signal.aborted || this.runtime !== runtime;
  }

  private conversationTitle(conversationId: string): string | null {
    const row = this.store.get<{ name: string | null; kind: 'direct' | 'group' }>(
      'SELECT name, kind FROM chat_conversations WHERE id = ?',
      conversationId,
    );
    if (!row) return null;
    if (typeof row.name === 'string' && row.name.trim().length > 0) return row.name.trim();
    const members = this.store.all<{ actor_name: string }>(
      'SELECT actor_name FROM chat_members WHERE conversation_id = ? AND member_key <> ? ORDER BY joined_at ASC, member_key ASC',
      conversationId,
      'admin',
    );
    if (members.length > 0) return members.map((member) => member.actor_name).join(', ');
    return 'admin';
  }

  private clearSetupDeadline(session: SetupSession): void {
    if (session.deadlineTimer) {
      clearTimeout(session.deadlineTimer);
      session.deadlineTimer = null;
    }
  }

  private wakeVerifyWaiter(session: SetupSession): void {
    const waiter = session.verifyCodeWaiter;
    session.verifyCodeWaiter = null;
    if (waiter) waiter();
  }

  private waitForVerifyCode(session: SetupSession): Promise<void> {
    if (session.verifyCode) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        session.verifyCodeWaiter = null;
        session.controller.signal.removeEventListener('abort', finish);
        resolve();
      };
      session.verifyCodeWaiter = finish;
      session.controller.signal.addEventListener('abort', finish, { once: true });
    });
  }

  private failSetup(session: SetupSession, code: string): void {
    if (this.setup !== session) return;
    session.state = 'error';
    session.error = code;
    session.qrImage = null;
    session.needsVerifyCode = false;
    session.verifyCode = null;
    this.clearSetupDeadline(session);
    this.wakeVerifyWaiter(session);
  }

  private async cancelSetup(): Promise<void> {
    const session = this.setup;
    if (!session) return;
    this.setup = null;
    this.clearSetupDeadline(session);
    session.controller.abort();
    this.wakeVerifyWaiter(session);
    if (session.loop) await session.loop.catch(() => undefined);
  }

  private async cancelRuntime(): Promise<void> {
    const runtime = this.runtime;
    if (!runtime) return;
    this.runtime = null;
    runtime.controller.abort();
    await Promise.allSettled(runtime.loops);
  }

  private async runSetup(session: SetupSession): Promise<void> {
    try {
      while (!this.closed && !session.controller.signal.aborted && this.setup === session) {
        if (session.state === 'pin_required' && session.needsVerifyCode && !session.verifyCode) {
          await this.waitForVerifyCode(session);
          if (this.closed || session.controller.signal.aborted || this.setup !== session) return;
          if (!session.verifyCode) continue;
        }
        let response: WeixinQrStatusResponse;
        try {
          response = await this.protocol.getQrcodeStatus({
            baseUrl: session.currentBaseUrl,
            qrcode: session.qrcode,
            ...(session.verifyCode ? { verifyCode: session.verifyCode } : {}),
            signal: session.controller.signal,
            timeoutMs: this.longPollTimeoutMs,
          });
        } catch (error) {
          if (this.closed || session.controller.signal.aborted || this.setup !== session) return;
          this.failSetup(session, setupErrorCode(error));
          return;
        }
        if (this.closed || session.controller.signal.aborted || this.setup !== session) return;
        const status = response.status;
        if (status.includes('need_verifycode')) {
          session.verifyCode = null;
          session.needsVerifyCode = true;
          session.state = 'pin_required';
          session.error = null;
          continue;
        }
        if (status === 'scaned') {
          session.verifyCode = null;
          session.needsVerifyCode = false;
          session.state = 'scanned';
          session.error = null;
        } else if (status === 'scaned_but_redirect') {
          if (typeof response.redirect_host === 'string' && response.redirect_host.trim() !== '') {
            try {
              session.currentBaseUrl = validateTrustedRedirectHost(response.redirect_host);
            } catch {
              this.failSetup(session, 'untrusted_destination');
              return;
            }
          }
          session.verifyCode = null;
          session.needsVerifyCode = false;
          session.state = 'scanned';
          session.error = null;
        } else if (status === 'expired' || status === 'verify_code_blocked') {
          session.verifyCode = null;
          session.needsVerifyCode = false;
          session.refreshCount += 1;
          if (session.refreshCount > MAX_QR_REFRESH) {
            this.failSetup(session, 'qr_expired_limit');
            return;
          }
          session.state = 'refreshing';
          try {
            const next = await this.protocol.getBotQrcode(session.controller.signal);
            if (this.closed || session.controller.signal.aborted || this.setup !== session) return;
            session.qrcode = next.qrcode;
            session.qrImage = next.qrImage;
            session.state = 'awaiting_scan';
            session.error = null;
          } catch (error) {
            if (this.closed || session.controller.signal.aborted || this.setup !== session) return;
            this.failSetup(session, setupErrorCode(error));
            return;
          }
        } else if (status === 'binded_redirect') {
          this.failSetup(session, 'already_bound');
          return;
        } else if (status === 'confirmed') {
          this.completeSetup(session, response);
          return;
        }
        await delay(this.qrPollIntervalMs, session.controller.signal);
      }
    } catch (error) {
      if (!this.closed && !session.controller.signal.aborted && this.setup === session) {
        this.failSetup(session, setupErrorCode(error));
      }
    }
  }

  private completeSetup(session: SetupSession, response: WeixinQrStatusResponse): void {
    if (this.setup !== session || this.closed) return;
    const botToken = typeof response.bot_token === 'string' ? response.bot_token.trim() : '';
    const botId = typeof response.ilink_bot_id === 'string' ? response.ilink_bot_id.trim() : '';
    const ownerUserId = typeof response.ilink_user_id === 'string' ? response.ilink_user_id.trim() : '';
    if (botToken.length === 0 || botId.length === 0 || ownerUserId.length === 0) {
      this.failSetup(session, 'confirm_invalid');
      return;
    }
    let baseUrl: string;
    try {
      baseUrl = typeof response.baseurl === 'string' && response.baseurl.trim() !== ''
        ? validateTrustedWeixinBaseUrl(response.baseurl)
        : WEIXIN_FIXED_ORIGIN;
    } catch {
      this.failSetup(session, 'untrusted_destination');
      return;
    }
    const maxRow = this.store.get<{ maxSeq: number | null }>(
      'SELECT MAX(seq) AS maxSeq FROM chat_messages WHERE conversation_id = ?',
      session.conversationId,
    );
    const connectedAt = this.now();
    const row: PersistedBridgeRow = {
      id: 1,
      conversation_id: session.conversationId,
      bot_id: botId,
      bot_token: botToken,
      owner_user_id: ownerUserId,
      api_base_url: baseUrl,
      context_token: null,
      updates_cursor: '',
      outbound_cursor: Number(maxRow?.maxSeq ?? 0),
      connected_at_ms: connectedAt,
      updated_at: iso(connectedAt),
    };
    try {
      this.store.transaction(() => {
        this.store.run('DELETE FROM weixin_bridge');
        this.store.run(
          `INSERT INTO weixin_bridge
            (id, conversation_id, bot_id, bot_token, owner_user_id, api_base_url, context_token, updates_cursor, outbound_cursor, connected_at_ms, updated_at)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          row.conversation_id,
          row.bot_id,
          row.bot_token,
          row.owner_user_id,
          row.api_base_url,
          row.context_token,
          row.updates_cursor,
          row.outbound_cursor,
          row.connected_at_ms,
          row.updated_at,
        );
      });
    } catch {
      this.failSetup(session, 'confirm_invalid');
      return;
    }
    this.clearSetupDeadline(session);
    this.setup = null;
    this.resumeError = null;
    this.startRuntime(row);
  }

  private startRuntime(row: PersistedBridgeRow): void {
    const runtime: BridgeRuntime = {
      controller: new AbortController(),
      row: { ...row },
      loops: [],
      updatesError: null,
      relayError: null,
    };
    this.runtime = runtime;
    runtime.loops.push(this.monitorLoop(runtime).catch(() => undefined));
    runtime.loops.push(this.outboundLoop(runtime).catch(() => undefined));
  }

  private hasSeen(messageKey: string, direction: 'inbound' | 'outbound'): boolean {
    const row = this.store.get<{ message_key: string }>(
      'SELECT message_key FROM weixin_seen_messages WHERE message_key = ? AND direction = ?',
      messageKey,
      direction,
    );
    return row !== undefined;
  }

  private setContextToken(runtime: BridgeRuntime, token: string): void {
    if (runtime.row.context_token === token) return;
    runtime.row.context_token = token;
    this.store.run(
      'UPDATE weixin_bridge SET context_token = ?, updated_at = ? WHERE id = 1',
      token,
      iso(this.now()),
    );
  }

  private handleInboundMessage(runtime: BridgeRuntime, raw: unknown): void {
    if (!isRecord(raw)) return;
    const message = raw as WeixinMessage;
    if (message.message_type !== undefined && Number(message.message_type) !== 1) return;
    if (typeof message.group_id === 'string' && message.group_id.trim() !== '') return;
    if (typeof message.from_user_id !== 'string' || message.from_user_id !== runtime.row.owner_user_id) return;
    // A fresh setup starts with an empty getUpdates cursor, so backlog created
    // before this connection can arrive across a reconnect. Ignore it before
    // touching context_token or posting into the bridged conversation.
    const createTimeMs = numericTimestampMs(message.create_time_ms);
    if (createTimeMs !== null && createTimeMs < runtime.row.connected_at_ms) return;
    const key = `bot:${runtime.row.bot_id}:${inboundDedupeKey(message)}`;
    if (this.hasSeen(key, 'inbound')) return;
    if (typeof message.context_token === 'string' && message.context_token.trim() !== '') {
      this.setContextToken(runtime, message.context_token.trim());
    }
    const body = extractText(message);
    if (body === null) return;
    const idempotencyKey = `weixin:${sha256Hex(key).slice(0, 32)}`;
    this.store.transaction(() => {
      if (this.hasSeen(key, 'inbound')) return;
      this.chat.sendMessage(adminActor(), runtime.row.conversation_id, { body }, { idempotencyKey });
      this.store.run(
        'INSERT OR IGNORE INTO weixin_seen_messages (message_key, direction, created_at) VALUES (?, ?, ?)',
        key,
        'inbound',
        iso(this.now()),
      );
    });
  }

  private advanceOutboundCursor(runtime: BridgeRuntime, seq: number): void {
    if (runtime.row.outbound_cursor === seq) return;
    runtime.row.outbound_cursor = seq;
    this.store.run(
      'UPDATE weixin_bridge SET outbound_cursor = ?, updated_at = ? WHERE id = 1',
      seq,
      iso(this.now()),
    );
  }

  private async monitorLoop(runtime: BridgeRuntime): Promise<void> {
    let cursor = runtime.row.updates_cursor;
    let timeoutMs = this.longPollTimeoutMs;
    let consecutiveFailures = 0;
    while (!this.isStopped(runtime)) {
      let response: WeixinUpdatesResponse;
      try {
        response = await this.protocol.getUpdates({
          baseUrl: runtime.row.api_base_url,
          token: runtime.row.bot_token,
          cursor,
          signal: runtime.controller.signal,
          timeoutMs,
        });
      } catch (error) {
        if (this.isStopped(runtime)) break;
        if (error instanceof WeixinProtocolError && error.code === 'aborted') break;
        consecutiveFailures += 1;
        runtime.updatesError = 'updates_failed';
        await delay(consecutiveFailures >= 3 ? this.backoffDelayMs : this.retryDelayMs, runtime.controller.signal);
        if (consecutiveFailures >= 3) consecutiveFailures = 0;
        continue;
      }
      if (this.isStopped(runtime)) break;
      const ret = typeof response.ret === 'number' ? response.ret : 0;
      const errcode = typeof response.errcode === 'number' ? response.errcode : 0;
      if (ret !== 0 || errcode !== 0) {
        if (ret === -14 || errcode === -14) {
          runtime.updatesError = 'session_paused';
          await delay(this.sessionPauseMs, runtime.controller.signal);
          runtime.updatesError = null;
          continue;
        }
        consecutiveFailures += 1;
        runtime.updatesError = 'updates_failed';
        await delay(consecutiveFailures >= 3 ? this.backoffDelayMs : this.retryDelayMs, runtime.controller.signal);
        if (consecutiveFailures >= 3) consecutiveFailures = 0;
        continue;
      }
      consecutiveFailures = 0;
      if (
        typeof response.longpolling_timeout_ms === 'number'
        && Number.isFinite(response.longpolling_timeout_ms)
        && response.longpolling_timeout_ms > 0
      ) {
        timeoutMs = Math.min(Math.max(Math.floor(response.longpolling_timeout_ms), 50), 60_000);
      }
      const messages = Array.isArray(response.msgs) ? response.msgs : [];
      try {
        for (const message of messages) {
          if (this.isStopped(runtime)) break;
          this.handleInboundMessage(runtime, message);
        }
      } catch {
        if (this.isStopped(runtime)) break;
        consecutiveFailures += 1;
        runtime.updatesError = 'inbound_failed';
        await delay(consecutiveFailures >= 3 ? this.backoffDelayMs : this.retryDelayMs, runtime.controller.signal);
        if (consecutiveFailures >= 3) consecutiveFailures = 0;
        continue;
      }
      if (this.isStopped(runtime)) break;
      const nextCursor = response.get_updates_buf;
      if (typeof nextCursor === 'string' && nextCursor.length > 0 && nextCursor !== runtime.row.updates_cursor) {
        cursor = nextCursor;
        runtime.row.updates_cursor = nextCursor;
        this.store.run(
          'UPDATE weixin_bridge SET updates_cursor = ?, updated_at = ? WHERE id = 1',
          nextCursor,
          iso(this.now()),
        );
      }
      runtime.updatesError = null;
      if (messages.length === 0) await delay(this.pollIntervalMs, runtime.controller.signal);
    }
  }

  private async outboundLoop(runtime: BridgeRuntime): Promise<void> {
    while (!this.isStopped(runtime)) {
      try {
        await this.relayPending(runtime);
      } catch {
        if (this.isStopped(runtime)) break;
        runtime.relayError = 'relay_failed';
      }
      await delay(this.pollIntervalMs, runtime.controller.signal);
    }
  }

  private async relayPending(runtime: BridgeRuntime): Promise<void> {
    const row = runtime.row;
    const label = this.conversationTitle(row.conversation_id) ?? row.conversation_id;
    while (!this.isStopped(runtime)) {
      const messages = this.store.all<RelayMessageRow>(
        `SELECT seq, id, sender_kind, sender_name, body
         FROM chat_messages
         WHERE conversation_id = ? AND seq > ? AND sender_kind <> 'admin'
         ORDER BY seq ASC LIMIT 50`,
        row.conversation_id,
        row.outbound_cursor,
      );
      if (messages.length === 0) {
        runtime.relayError = null;
        return;
      }
      for (const message of messages) {
        if (this.isStopped(runtime)) return;
        const seq = Number(message.seq);
        const seenKey = `chat:${message.id}`;
        if (this.hasSeen(seenKey, 'outbound')) {
          this.advanceOutboundCursor(runtime, seq);
          continue;
        }
        const text = `[${label}] ${message.sender_name}: ${message.body}`;
        await this.protocol.sendMessage({
          baseUrl: row.api_base_url,
          token: row.bot_token,
          toUserId: row.owner_user_id,
          text,
          ...(row.context_token ? { contextToken: row.context_token } : {}),
          clientId: `fixerboard-${message.id}`,
          signal: runtime.controller.signal,
          timeoutMs: this.timeoutMs,
        });
        this.store.transaction(() => {
          this.store.run(
            'INSERT OR IGNORE INTO weixin_seen_messages (message_key, direction, created_at) VALUES (?, ?, ?)',
            seenKey,
            'outbound',
            iso(this.now()),
          );
          this.store.run(
            'UPDATE weixin_bridge SET outbound_cursor = ?, updated_at = ? WHERE id = 1',
            seq,
            iso(this.now()),
          );
        });
        row.outbound_cursor = seq;
        if (this.isStopped(runtime)) return;
      }
      runtime.relayError = null;
      if (messages.length < 50) return;
    }
  }
}
