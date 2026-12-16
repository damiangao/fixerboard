import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';

// Direct implementation of the documented Tencent Weixin ClawBot HTTP JSON
// protocol. This module owns only wire encoding, trusted-destination checks,
// local QR rendering, and lossless JSON parsing for message ids. It never
// logs request URLs, bodies, tokens, or QR values.

export const WEIXIN_FIXED_ORIGIN = 'https://ilinkai.weixin.qq.com';
export const WEIXIN_BOT_TYPE = '3';
export const WEIXIN_PLUGIN_VERSION = '3.0.1';
export const WEIXIN_APP_ID = 'bot';
const TRUSTED_HOST_SUFFIX = '.weixin.qq.com';
const MAX_QR_CONTENT_LENGTH = 8192;
const MAX_QR_VALUE_LENGTH = 8192;

export type WeixinErrorCode =
  | 'aborted'
  | 'timeout'
  | 'network_error'
  | 'http_error'
  | 'invalid_json'
  | 'untrusted_destination'
  | 'qr_invalid_response'
  | 'qr_render_failed'
  | 'protocol_rejected'
  | 'send_rejected';

export class WeixinProtocolError extends Error {
  readonly code: WeixinErrorCode;

  constructor(code: WeixinErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'WeixinProtocolError';
    this.code = code;
  }
}

export interface WeixinBaseInfo {
  channel_version: string;
  bot_agent: string;
}

export interface WeixinQrCodeResponse {
  qrcode: string;
  qrImage: string;
}

export interface WeixinQrStatusResponse {
  status: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

export interface WeixinMessageItem {
  type?: number | string;
  text_item?: { text?: string };
}

export interface WeixinMessage {
  seq?: number | string;
  message_id?: number | string;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  update_time_ms?: number;
  group_id?: string;
  session_id?: string;
  message_type?: number | string;
  message_state?: number | string;
  item_list?: WeixinMessageItem[];
  context_token?: string;
  run_id?: string;
}

export interface WeixinUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export class WeixinProtocolClient {
  readonly fetchImpl: typeof fetch;
  readonly baseInfo: WeixinBaseInfo;
  readonly defaultTimeoutMs: number;
  readonly defaultLongPollTimeoutMs: number;

  constructor(options: {
    version: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    longPollTimeoutMs?: number;
  }) {
    const hostVersion = sanitizeVersion(options.version);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.baseInfo = {
      channel_version: `${WEIXIN_PLUGIN_VERSION}/fixerboard-${hostVersion}`,
      bot_agent: `Fixerboard/${hostVersion}`,
    };
    this.defaultTimeoutMs = options.timeoutMs ?? 15_000;
    this.defaultLongPollTimeoutMs = options.longPollTimeoutMs ?? 35_000;
  }

  private commonHeaders(): Record<string, string> {
    const [major, minor, patch] = WEIXIN_PLUGIN_VERSION.split('.').map((part) => Number.parseInt(part, 10));
    const encoded = ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
    return {
      'iLink-App-Id': WEIXIN_APP_ID,
      'iLink-App-ClientVersion': String(encoded),
    };
  }

  private jsonHeaders(token?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': randomWechatUin(),
      ...this.commonHeaders(),
    };
    if (token !== undefined && token.length > 0) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  private async requestText(options: {
    method: 'GET' | 'POST';
    url: URL;
    headers: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    try {
      const response = await this.fetchImpl(options.url.toString(), {
        method: options.method,
        headers: options.headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal,
        redirect: 'manual',
      });
      const text = await response.text();
      if (response.status < 200 || response.status >= 300) {
        throw new WeixinProtocolError('http_error', `Weixin API returned HTTP ${response.status}`);
      }
      return text;
    } catch (error) {
      if (error instanceof WeixinProtocolError) throw error;
      if (options.signal?.aborted) throw new WeixinProtocolError('aborted', 'Weixin request aborted');
      if (timedOut) throw new WeixinProtocolError('timeout', 'Weixin request timed out');
      if (error instanceof Error && error.name === 'AbortError') {
        throw new WeixinProtocolError(options.signal?.aborted ? 'aborted' : 'timeout', 'Weixin request aborted');
      }
      throw new WeixinProtocolError('network_error', 'Weixin request failed');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async getBotQrcode(signal?: AbortSignal): Promise<WeixinQrCodeResponse> {
    const url = new URL('/ilink/bot/get_bot_qrcode', WEIXIN_FIXED_ORIGIN);
    url.searchParams.set('bot_type', WEIXIN_BOT_TYPE);
    const text = await this.requestText({
      method: 'POST',
      url,
      headers: this.jsonHeaders(),
      body: JSON.stringify({ local_token_list: [] }),
      timeoutMs: this.defaultTimeoutMs,
      signal,
    });
    const parsed = parseJsonRecord(text);
    const qrcode = parsed.qrcode;
    const qrcodeImgContent = parsed.qrcode_img_content;
    if (
      typeof qrcode !== 'string'
      || qrcode.trim().length === 0
      || qrcode.length > MAX_QR_VALUE_LENGTH
      || typeof qrcodeImgContent !== 'string'
      || qrcodeImgContent.trim().length === 0
      || qrcodeImgContent.length > MAX_QR_CONTENT_LENGTH
    ) {
      throw new WeixinProtocolError('qr_invalid_response', 'Weixin QR response was invalid');
    }
    const qrImage = await renderQrDataUrl(qrcodeImgContent);
    return { qrcode, qrImage };
  }

  async getQrcodeStatus(options: {
    baseUrl: string;
    qrcode: string;
    verifyCode?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<WeixinQrStatusResponse> {
    const base = validateTrustedWeixinBaseUrl(options.baseUrl);
    const url = new URL('/ilink/bot/get_qrcode_status', base);
    url.searchParams.set('qrcode', options.qrcode);
    if (options.verifyCode !== undefined && options.verifyCode !== '') {
      url.searchParams.set('verify_code', options.verifyCode);
    }
    try {
      const text = await this.requestText({
        method: 'GET',
        url,
        headers: this.commonHeaders(),
        timeoutMs: options.timeoutMs ?? this.defaultLongPollTimeoutMs,
        signal: options.signal,
      });
      const parsed = parseJsonRecord(text);
      const status = parsed.status;
      if (typeof status !== 'string' || status.length === 0) return { status: 'wait' };
      return {
        status,
        ...(typeof parsed.bot_token === 'string' ? { bot_token: parsed.bot_token } : {}),
        ...(typeof parsed.ilink_bot_id === 'string' ? { ilink_bot_id: parsed.ilink_bot_id } : {}),
        ...(typeof parsed.baseurl === 'string' ? { baseurl: parsed.baseurl } : {}),
        ...(typeof parsed.ilink_user_id === 'string' ? { ilink_user_id: parsed.ilink_user_id } : {}),
        ...(typeof parsed.redirect_host === 'string' ? { redirect_host: parsed.redirect_host } : {}),
      };
    } catch (error) {
      if (error instanceof WeixinProtocolError && error.code === 'aborted') throw error;
      if (options.signal?.aborted) throw new WeixinProtocolError('aborted', 'Weixin request aborted');
      if (error instanceof WeixinProtocolError && error.code === 'untrusted_destination') throw error;
      // The protocol treats timeout, cancellation by timeout, and network
      // failures as "wait" and keeps polling.
      return { status: 'wait' };
    }
  }

  async getUpdates(options: {
    baseUrl: string;
    token: string;
    cursor: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<WeixinUpdatesResponse> {
    const base = validateTrustedWeixinBaseUrl(options.baseUrl);
    if (options.token.length === 0) throw new WeixinProtocolError('protocol_rejected', 'Missing bot token');
    const url = new URL('/ilink/bot/getupdates', base);
    try {
      const text = await this.requestText({
        method: 'POST',
        url,
        headers: this.jsonHeaders(options.token),
        body: JSON.stringify({
          get_updates_buf: options.cursor,
          base_info: this.baseInfo,
        }),
        timeoutMs: options.timeoutMs ?? this.defaultLongPollTimeoutMs,
        signal: options.signal,
      });
      const parsed = parseJsonRecord(text);
      return parsed as unknown as WeixinUpdatesResponse;
    } catch (error) {
      if (error instanceof WeixinProtocolError && error.code === 'timeout') {
        return { ret: 0, msgs: [], get_updates_buf: options.cursor };
      }
      throw error;
    }
  }

  async sendMessage(options: {
    baseUrl: string;
    token: string;
    toUserId: string;
    text: string;
    contextToken?: string;
    clientId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<void> {
    const base = validateTrustedWeixinBaseUrl(options.baseUrl);
    if (options.token.length === 0) throw new WeixinProtocolError('protocol_rejected', 'Missing bot token');
    if (options.toUserId.length === 0) throw new WeixinProtocolError('protocol_rejected', 'Missing recipient');
    const url = new URL('/ilink/bot/sendmessage', base);
    const msg: Record<string, unknown> = {
      from_user_id: '',
      to_user_id: options.toUserId,
      client_id: options.clientId,
      message_type: 2,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: options.text } }],
    };
    if (options.contextToken !== undefined && options.contextToken !== '') {
      msg.context_token = options.contextToken;
    }
    const text = await this.requestText({
      method: 'POST',
      url,
      headers: this.jsonHeaders(options.token),
      body: JSON.stringify({ msg, base_info: this.baseInfo }),
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      signal: options.signal,
    });
    if (text.trim().length === 0) {
      throw new WeixinProtocolError('invalid_json', 'Weixin sendMessage returned an empty body');
    }
    const parsed = parseJsonRecord(text);
    const ret = typeof parsed.ret === 'number' ? parsed.ret : 0;
    const errcode = typeof parsed.errcode === 'number' ? parsed.errcode : 0;
    if (ret !== 0) {
      throw new WeixinProtocolError('send_rejected', `Weixin sendMessage ret=${ret}`);
    }
    if (errcode !== 0) {
      throw new WeixinProtocolError('send_rejected', `Weixin sendMessage errcode=${errcode}`);
    }
  }
}

function sanitizeVersion(value: string): string {
  const cleaned = String(value ?? '').replaceAll(/[^A-Za-z0-9_.+\-]/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : '0.0.0';
}

function randomWechatUin(): string {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf8').toString('base64');
}

function isTrustedWeixinHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host.length > TRUSTED_HOST_SUFFIX.length && host.endsWith(TRUSTED_HOST_SUFFIX);
}

export function validateTrustedWeixinBaseUrl(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new WeixinProtocolError('untrusted_destination', 'Weixin API base URL is missing');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WeixinProtocolError('untrusted_destination', 'Weixin API base URL is invalid');
  }
  if (
    url.protocol !== 'https:'
    || url.username !== ''
    || url.password !== ''
    || url.port !== ''
    || (url.pathname !== '/' && url.pathname !== '')
    || url.search !== ''
    || url.hash !== ''
    || !isTrustedWeixinHostname(url.hostname)
  ) {
    throw new WeixinProtocolError('untrusted_destination', 'Weixin API destination is not trusted');
  }
  return url.origin;
}

export function validateTrustedRedirectHost(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new WeixinProtocolError('untrusted_destination', 'Weixin redirect host is invalid');
  }
  const value = raw.trim();
  if (value.length === 0 || /[\s/?#@]/.test(value)) {
    throw new WeixinProtocolError('untrusted_destination', 'Weixin redirect host is invalid');
  }
  return validateTrustedWeixinBaseUrl(`https://${value}`);
}

export async function renderQrDataUrl(content: string): Promise<string> {
  if (typeof content !== 'string' || content.trim().length === 0 || content.length > MAX_QR_CONTENT_LENGTH) {
    throw new WeixinProtocolError('qr_render_failed', 'QR content was invalid');
  }
  try {
    const svg = await QRCode.toString(content, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
    });
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
  } catch {
    throw new WeixinProtocolError('qr_render_failed', 'QR code could not be rendered locally');
  }
}

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id', 'seq']);

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed = parseWeixinJson(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new WeixinProtocolError('invalid_json', 'Weixin response was not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

// Preserve uint64-compatible message identifiers as strings before JSON.parse
// while leaving ordinary strings and numbers untouched.
export function parseWeixinJson(rawText: string): unknown {
  if (rawText.trim().length === 0) {
    throw new WeixinProtocolError('invalid_json', 'Weixin response body was empty');
  }
  let output = '';
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index];
      index += 1;
      continue;
    }
    const stringStart = index;
    index += 1;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index];
      index += 1;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;
    let cursor = index;
    while (cursor < rawText.length && /\s/.test(rawText[cursor] as string)) cursor += 1;
    if (rawText[cursor] !== ':') continue;
    let key: unknown;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue;
    output += rawText.slice(index, cursor + 1);
    cursor += 1;
    while (cursor < rawText.length && /\s/.test(rawText[cursor] as string)) {
      output += rawText[cursor];
      cursor += 1;
    }
    const numberStart = cursor;
    if (rawText[cursor] === '-') cursor += 1;
    while (cursor < rawText.length && /\d/.test(rawText[cursor] as string)) cursor += 1;
    const hasDigits = cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-');
    if (hasDigits) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  try {
    return JSON.parse(output);
  } catch {
    throw new WeixinProtocolError('invalid_json', 'Weixin response was not valid JSON');
  }
}
