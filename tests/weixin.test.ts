import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { FixerboardApp } from '../src/app.ts';
import {
  WeixinProtocolClient,
  WeixinProtocolError,
  parseWeixinJson,
  validateTrustedRedirectHost,
  validateTrustedWeixinBaseUrl,
} from '../src/weixin-protocol.ts';
import {
  TEST_ADMIN_TOKEN,
  buildTestConfig,
  cleanupDir,
  makeTempDir,
  registerAgentHttp,
  requestJson,
} from './helpers.ts';

const OWNER_ID = 'wx-owner-12345';
const BOT_ID = 'wx-bot-67890';
const BOT_TOKEN = 'weixin-bot-token-secret-xyz';
const QR_SECRET_A = 'qr-secret-value-a';
const QR_SECRET_B = 'qr-secret-value-b';
const QR_CONTENT_SECRET = 'https://weixin.example/qr-content-secret';
const CONTEXT_TOKEN_1 = 'ctx-owner-token-1';
const CONTEXT_TOKEN_2 = 'ctx-owner-token-2';

interface WeixinStatus {
  connected: boolean;
  state: string;
  conversationId: string | null;
  conversationTitle: string | null;
  qrImage: string | null;
  needsVerifyCode: boolean;
  error: string | null;
}

interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: Record<string, unknown>;
  rawBody: string;
}

interface FixtureReply {
  status?: number;
  body?: unknown;
  raw?: string;
}

interface FixtureHandlers {
  qr: (request: RecordedRequest) => FixtureReply;
  qrStatus: (request: RecordedRequest) => FixtureReply;
  updates: (request: RecordedRequest) => FixtureReply;
  send: (request: RecordedRequest) => FixtureReply;
}

interface WeixinFixture {
  baseUrl: string;
  fetchImpl: typeof fetch;
  requests: RecordedRequest[];
  requestedUrls: string[];
  handlers: FixtureHandlers;
  close: () => Promise<void>;
}

async function startFixture(): Promise<WeixinFixture> {
  const requests: RecordedRequest[] = [];
  const requestedUrls: string[] = [];
  const handlers: FixtureHandlers = {
    qr: () => ({ body: { qrcode: QR_SECRET_A, qrcode_img_content: QR_CONTENT_SECRET } }),
    qrStatus: () => ({ body: { status: 'wait' } }),
    updates: (request) => ({ body: { ret: 0, msgs: [], get_updates_buf: String(request.body.get_updates_buf ?? '') } }),
    send: () => ({ body: { ret: 0, errmsg: '' } }),
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> = {};
    if (rawBody.length > 0) {
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item);
      } else if (value !== undefined) {
        headers.set(name, value);
      }
    }
    const request: RecordedRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      headers,
      body,
      rawBody,
    };
    requests.push(request);
    let reply: FixtureReply = { status: 200, body: {} };
    if (request.path === '/ilink/bot/get_bot_qrcode' && request.method === 'POST') reply = handlers.qr(request);
    else if (request.path === '/ilink/bot/get_qrcode_status' && request.method === 'GET') reply = handlers.qrStatus(request);
    else if (request.path === '/ilink/bot/getupdates' && request.method === 'POST') reply = handlers.updates(request);
    else if (request.path === '/ilink/bot/sendmessage' && request.method === 'POST') reply = handlers.send(request);
    else reply = { status: 404, body: { error: 'not_found' } };
    res.statusCode = reply.status ?? 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(reply.raw !== undefined ? reply.raw : JSON.stringify(reply.body ?? {}));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Fixture server address unavailable');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(rawUrl);
    const url = new URL(rawUrl);
    const target = new URL(`${url.pathname}${url.search}`, baseUrl);
    return fetch(target, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal,
      redirect: init?.redirect,
    });
  };
  return {
    baseUrl,
    fetchImpl,
    requests,
    requestedUrls,
    handlers,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

interface RunningBoard {
  app: FixerboardApp;
  url: string;
  logs: unknown[];
}

async function startBoard(
  dataDir: string,
  fixture: WeixinFixture,
  weixinOptions: Record<string, unknown> = {},
): Promise<RunningBoard> {
  const logs: unknown[] = [];
  const config = buildTestConfig({ dataDir });
  const app = new FixerboardApp({
    config,
    logError: (error) => logs.push(error),
    weixin: {
      fetchImpl: fixture.fetchImpl,
      qrPollIntervalMs: 2,
      pollIntervalMs: 5,
      setupTimeoutMs: 4_000,
      longPollTimeoutMs: 200,
      timeoutMs: 1_000,
      sessionPauseMs: 50,
      retryDelayMs: 5,
      backoffDelayMs: 10,
      ...weixinOptions,
    },
  });
  const { url } = await app.listen();
  return { app, url, logs };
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

async function getWeixinStatus(url: string, token = TEST_ADMIN_TOKEN): Promise<WeixinStatus> {
  const response = await requestJson<WeixinStatus>(url, 'GET', '/api/weixin/status', { token });
  assert.equal(response.status, 200);
  assert.equal(response.text.includes(BOT_TOKEN), false, 'status response must never include the bot token');
  assert.equal(response.text.includes(OWNER_ID), false, 'status response must never include the owner id');
  assert.equal(response.text.includes(CONTEXT_TOKEN_1), false);
  assert.equal(response.text.includes(CONTEXT_TOKEN_2), false);
  return response.data;
}

async function waitForWeixinState(url: string, expected: string, label = expected): Promise<WeixinStatus> {
  return waitFor(async () => {
    const status = await getWeixinStatus(url);
    return status.state === expected ? status : null;
  }, `WeChat state ${label}`);
}

async function createAdminConversation(url: string, agentId: string, name = 'Ops room'): Promise<string> {
  const response = await requestJson<{ conversation: { id: string } }>(url, 'POST', '/api/chat/conversations', {
    token: TEST_ADMIN_TOKEN,
    body: { kind: 'group', name, members: [{ kind: 'admin' }, { kind: 'agent', agentId }] },
  });
  assert.equal(response.status, 201, response.text);
  return response.data.conversation.id;
}

async function listChatMessages(url: string, conversationId: string, token: string): Promise<Array<{
  id: string;
  seq: number;
  sender: { kind: string; name: string };
  body: string;
}>> {
  const response = await requestJson<{ messages: Array<{
    id: string;
    seq: number;
    sender: { kind: string; name: string };
    body: string;
  }> }>(url, 'GET', `/api/chat/conversations/${conversationId}/messages?after=0&limit=200`, { token });
  assert.equal(response.status, 200, response.text);
  return response.data.messages;
}

function enableImmediateConfirmation(fixture: WeixinFixture): void {
  fixture.handlers.qr = () => ({ body: { qrcode: QR_SECRET_A, qrcode_img_content: QR_CONTENT_SECRET } });
  fixture.handlers.qrStatus = () => ({
    body: {
      status: 'confirmed',
      bot_token: BOT_TOKEN,
      ilink_bot_id: BOT_ID,
      baseurl: 'https://ilinkai.weixin.qq.com',
      ilink_user_id: OWNER_ID,
    },
  });
}

async function connectBridge(url: string, conversationId: string): Promise<WeixinStatus> {
  const response = await requestJson<WeixinStatus>(url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId },
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.text.includes(BOT_TOKEN), false);
  return waitFor(async () => {
    const status = await getWeixinStatus(url);
    return status.connected ? status : null;
  }, 'bridge connected');
}

test('protocol helpers: trusted destinations, local QR rendering, and uint64 message ids', async () => {
  assert.equal(validateTrustedWeixinBaseUrl('https://ilinkai.weixin.qq.com'), 'https://ilinkai.weixin.qq.com');
  assert.equal(validateTrustedWeixinBaseUrl('https://ilink.weixin.qq.com/'), 'https://ilink.weixin.qq.com');
  for (const bad of [
    'http://ilinkai.weixin.qq.com',
    'https://evil.example',
    'https://ilinkai.weixin.qq.com.evil.example',
    'https://weixin.qq.com',
    'https://user:pass@ilinkai.weixin.qq.com',
    'https://ilinkai.weixin.qq.com:8443',
    'https://ilinkai.weixin.qq.com/path',
    'https://ilinkai.weixin.qq.com?x=1',
  ]) {
    assert.throws(() => validateTrustedWeixinBaseUrl(bad), /trusted|invalid|missing/, bad);
  }
  assert.equal(validateTrustedRedirectHost('ilink.weixin.qq.com'), 'https://ilink.weixin.qq.com');
  for (const bad of ['evil.example', 'https://ilinkai.weixin.qq.com', 'ilink.weixin.qq.com/path', 'user@ilinkai.weixin.qq.com']) {
    assert.throws(() => validateTrustedRedirectHost(bad), /invalid|trusted/, bad);
  }
  const parsed = parseWeixinJson('{"ret":0,"msgs":[{"message_id": 9007199254740993, "seq": 12, "from_user_id":"x"}]}') as {
    msgs: Array<{ message_id: string; seq: string; from_user_id: string }>;
  };
  assert.equal(parsed.msgs[0]?.message_id, '9007199254740993');
  assert.equal(parsed.msgs[0]?.seq, '12');
  assert.equal(parsed.msgs[0]?.from_user_id, 'x');
});

test('sendMessage rejects nonzero ret or errcode even when ret is absent', async () => {
  const request = {
    baseUrl: 'https://ilinkai.weixin.qq.com',
    token: BOT_TOKEN,
    toUserId: OWNER_ID,
    text: 'hello',
    clientId: 'fixerboard-test',
  };
  for (const body of [{ errcode: -14, errmsg: 'paused' }, { ret: 0, errcode: -14 }, { ret: -1 }]) {
    const client = new WeixinProtocolClient({
      version: 'test',
      fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }),
    });
    await assert.rejects(
      () => client.sendMessage(request),
      (error: unknown) => error instanceof WeixinProtocolError && error.code === 'send_rejected',
      `should reject ${JSON.stringify(body)}`,
    );
  }
  let called = false;
  const okClient = new WeixinProtocolClient({
    version: 'test',
    fetchImpl: async () => {
      called = true;
      return new Response(JSON.stringify({ ret: 0, errcode: 0, errmsg: '' }), { status: 200 });
    },
  });
  await okClient.sendMessage(request);
  assert.equal(called, true);
});

test('WeChat bridge API is admin-only, validates the selected conversation, renders QR locally, and disconnects cleanly', async (t) => {
  const dataDir = makeTempDir('fixerboard-weixin-api-');
  const fixture = await startFixture();
  const board = await startBoard(dataDir, fixture);
  t.after(async () => {
    await board.app.close().catch(() => undefined);
    await fixture.close();
    cleanupDir(dataDir);
  });

  const alice = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'alice');
  const bob = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'bob');

  // Regular members and agents are both rejected; the bridge is admin-only.
  const memberResponse = await requestJson<{ member: { id: string; username: string } }>(
    board.url,
    'POST',
    '/api/members',
    { token: TEST_ADMIN_TOKEN, body: { username: 'casey', password: 'CaseyPassw0rd!' } },
  );
  assert.equal(memberResponse.status, 201, memberResponse.text);
  const memberLogin = await requestJson<{
    session: { id: string };
  }>(board.url, 'POST', '/api/auth/login', { body: { username: 'casey', password: 'CaseyPassw0rd!' } });
  assert.equal(memberLogin.status, 200, memberLogin.text);
  const memberCookie = (memberLogin.headers.get('set-cookie') ?? '').split(';')[0] as string;
  const memberHeaders = { Cookie: memberCookie, 'X-Fixerboard-Session': memberLogin.data.session.id };
  assert.equal((await requestJson(board.url, 'GET', '/api/weixin/status', { token: alice.token })).status, 403);
  assert.equal((await requestJson(board.url, 'POST', '/api/weixin/connect', {
    token: alice.token,
    body: { conversationId: 'chat_x' },
  })).status, 403);
  assert.equal((await requestJson(board.url, 'GET', '/api/weixin/status', { headers: memberHeaders })).status, 403);
  assert.equal((await requestJson(board.url, 'POST', '/api/weixin/disconnect', { headers: memberHeaders })).status, 403);
  assert.equal(fixture.requests.length, 0, 'unauthorized requests must not call Weixin');

  // A conversation without admin cannot be bridged by admin.
  const agentOnly = await requestJson<{ conversation: { id: string } }>(board.url, 'POST', '/api/chat/conversations', {
    token: alice.token,
    body: { kind: 'group', name: 'Agents only', members: [{ kind: 'agent', agentId: bob.id }] },
  });
  assert.equal(agentOnly.status, 201, agentOnly.text);
  const notMember = await requestJson<{ error: { code: string } }>(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId: agentOnly.data.conversation.id },
  });
  assert.equal(notMember.status, 404);
  assert.equal(notMember.data.error.code, 'chat_not_found');
  assert.equal(fixture.requests.length, 0);

  // Missing/unknown fields are rejected before any external request.
  const missing = await requestJson(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: {},
  });
  assert.equal(missing.status, 400);
  const unknown = await requestJson(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId: agentOnly.data.conversation.id, extra: true },
  });
  assert.equal(unknown.status, 400);
  assert.equal(fixture.requests.length, 0);

  const conversationId = await createAdminConversation(board.url, alice.id);
  const disconnected = await getWeixinStatus(board.url);
  assert.deepEqual(disconnected, {
    connected: false,
    state: 'disconnected',
    conversationId: null,
    conversationTitle: null,
    qrImage: null,
    needsVerifyCode: false,
    error: null,
  });

  fixture.handlers.qr = () => ({ body: { qrcode: QR_SECRET_A, qrcode_img_content: QR_CONTENT_SECRET } });
  fixture.handlers.qrStatus = () => ({ body: { status: 'wait' } });
  const connectResponse = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId },
  });
  assert.equal(connectResponse.status, 200, connectResponse.text);
  assert.equal(connectResponse.data.connected, false);
  assert.equal(connectResponse.data.state, 'awaiting_scan');
  assert.equal(connectResponse.data.conversationId, conversationId);
  assert.equal(connectResponse.data.conversationTitle, 'Ops room');
  assert.match(connectResponse.data.qrImage ?? '', /^data:image\/svg\+xml;base64,/);
  const svg = Buffer.from((connectResponse.data.qrImage ?? '').split(',')[1] ?? '', 'base64').toString('utf8');
  assert.match(svg, /<svg/);
  assert.equal(connectResponse.text.includes(QR_SECRET_A), false, 'raw qrcode value must not leave the server');
  assert.equal(connectResponse.text.includes(QR_CONTENT_SECRET), false, 'QR content is only returned as a locally rendered image');
  assert.equal(connectResponse.text.includes(BOT_TOKEN), false);

  // A second connect while setup is active cancels/replaces the previous setup.
  const replace = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId },
  });
  assert.equal(replace.status, 200, replace.text);
  assert.equal(replace.data.state, 'awaiting_scan');

  const disconnect = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/disconnect', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(disconnect.status, 200);
  assert.equal(disconnect.data.state, 'disconnected');
  assert.equal(disconnect.data.qrImage, null);
  const requestCount = fixture.requests.length;
  await sleep(40);
  assert.equal(fixture.requests.length, requestCount, 'disconnect stops QR polling');
  assert.equal(board.logs.length, 0, 'no bridge secrets or errors should be logged');
});

test('self QR setup follows documented protocol: headers, PIN, redirect, confirmation, and persistence wiring', async (t) => {
  const dataDir = makeTempDir('fixerboard-weixin-qr-');
  const fixture = await startFixture();
  const board = await startBoard(dataDir, fixture);
  t.after(async () => {
    await board.app.close().catch(() => undefined);
    await fixture.close();
    cleanupDir(dataDir);
  });

  const alice = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'alice');
  const conversationId = await createAdminConversation(board.url, alice.id);
  let statusCalls = 0;
  fixture.handlers.qr = () => ({ body: { qrcode: QR_SECRET_A, qrcode_img_content: QR_CONTENT_SECRET } });
  fixture.handlers.qrStatus = (request) => {
    statusCalls += 1;
    if (statusCalls === 1) return { body: { status: 'wait' } };
    if (statusCalls === 2) {
      assert.equal(request.query.has('verify_code'), false, 'need_verifycode request must not include a PIN');
      return { body: { status: 'need_verifycode' } };
    }
    if (statusCalls === 3) {
      assert.equal(request.query.get('verify_code'), '123456');
      return { body: { status: 'scaned' } };
    }
    if (statusCalls === 4) {
      assert.equal(request.query.has('verify_code'), false, 'accepted PIN is dropped after scaned');
      return { body: { status: 'scaned_but_redirect', redirect_host: 'ilink.weixin.qq.com' } };
    }
    return {
      body: {
        status: 'confirmed',
        bot_token: BOT_TOKEN,
        ilink_bot_id: BOT_ID,
        baseurl: 'https://ilink.weixin.qq.com',
        ilink_user_id: OWNER_ID,
      },
    };
  };

  const connect = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId },
  });
  assert.equal(connect.status, 200, connect.text);
  assert.equal(connect.data.state, 'awaiting_scan');
  assert.match(connect.data.qrImage ?? '', /^data:image\/svg\+xml;base64,/);
  assert.equal(connect.text.includes(QR_SECRET_A), false);
  assert.equal(connect.text.includes(QR_CONTENT_SECRET), false);

  const pinRequired = await waitForWeixinState(board.url, 'pin_required');
  assert.equal(pinRequired.needsVerifyCode, true);
  assert.ok(pinRequired.qrImage, 'QR stays visible while waiting for the PIN');
  assert.equal(pinRequired.error, null);

  const badPin = await requestJson(board.url, 'POST', '/api/weixin/verify-code', {
    token: TEST_ADMIN_TOKEN,
    body: { code: 'not-digits' },
  });
  assert.equal(badPin.status, 400);
  const pin = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/verify-code', {
    token: TEST_ADMIN_TOKEN,
    body: { code: '123456' },
  });
  assert.equal(pin.status, 200, pin.text);
  assert.equal(pin.data.needsVerifyCode, false);
  assert.equal(pin.text.includes('123456'), false, 'PIN is never echoed back');
  const wrongState = await requestJson<{ error: { code: string } }>(board.url, 'POST', '/api/weixin/verify-code', {
    token: TEST_ADMIN_TOKEN,
    body: { code: '123456' },
  });
  assert.equal(wrongState.status, 409);
  assert.equal(wrongState.data.error.code, 'weixin_pin_not_required');

  const connected = await waitFor(async () => {
    const status = await getWeixinStatus(board.url);
    return status.connected ? status : null;
  }, 'QR bridge connected');
  assert.equal(connected.state, 'connected');
  assert.equal(connected.conversationId, conversationId);
  assert.equal(connected.conversationTitle, 'Ops room');
  assert.equal(connected.qrImage, null);
  assert.equal(connected.needsVerifyCode, false);
  assert.equal(connected.error, null);

  const updatesRequest = await waitFor(
    () => fixture.requests.find((request) => request.path === '/ilink/bot/getupdates') ?? null,
    'getUpdates request',
  );
  assert.equal(updatesRequest.method, 'POST');
  assert.equal(updatesRequest.headers.get('authorization'), `Bearer ${BOT_TOKEN}`);
  assert.equal(updatesRequest.headers.get('authorizationtype'), 'ilink_bot_token');
  assert.equal(updatesRequest.headers.get('ilink-app-id'), 'bot');
  assert.equal(updatesRequest.headers.get('ilink-app-clientversion'), '196609');
  const uin = updatesRequest.headers.get('x-wechat-uin') ?? '';
  assert.match(Buffer.from(uin, 'base64').toString('utf8'), /^\d+$/);
  const versions = JSON.parse(updatesRequest.rawBody) as {
    get_updates_buf: string;
    base_info: { channel_version: string; bot_agent: string };
  };
  assert.equal(versions.get_updates_buf, '');
  assert.match(versions.base_info.channel_version, /^3\.0\.1\/fixerboard-/);
  assert.match(versions.base_info.bot_agent, /^Fixerboard\//);
  assert.equal(JSON.stringify(versions).includes('OpenClaw'), false, 'must not identify as OpenClaw');

  const qrRequest = fixture.requests.find((request) => request.path === '/ilink/bot/get_bot_qrcode');
  assert.ok(qrRequest);
  assert.equal(qrRequest.method, 'POST');
  assert.equal(qrRequest.query.get('bot_type'), '3');
  assert.deepEqual(qrRequest.body, { local_token_list: [] });
  assert.equal(qrRequest.headers.get('authorization'), null);
  assert.equal(qrRequest.headers.get('authorizationtype'), 'ilink_bot_token');
  assert.equal(qrRequest.headers.get('ilink-app-id'), 'bot');
  assert.equal(qrRequest.headers.get('ilink-app-clientversion'), '196609');
  assert.match(qrRequest.headers.get('content-type') ?? '', /^application\/json/);
  assert.match(Buffer.from(qrRequest.headers.get('x-wechat-uin') ?? '', 'base64').toString('utf8'), /^\d+$/);
  assert.equal(qrRequest.rawBody.includes('bot_spam_ticket'), false);
  assert.equal(qrRequest.rawBody.includes('base_info'), false);

  const statusRequests = fixture.requests.filter((request) => request.path === '/ilink/bot/get_qrcode_status');
  assert.equal(statusRequests.length >= 5, true);
  for (const request of statusRequests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.get('authorization'), null);
    assert.equal(request.headers.get('authorizationtype'), null);
    assert.equal(request.headers.get('x-wechat-uin'), null);
    assert.equal(request.headers.get('ilink-app-id'), 'bot');
    assert.equal(request.headers.get('ilink-app-clientversion'), '196609');
  }
  assert.match(fixture.requestedUrls.find((url) => url.includes('/get_qrcode_status')) ?? '', /^https:\/\/ilinkai\.weixin\.qq\.com\//);
  assert.ok(
    fixture.requestedUrls.some((url) => url.startsWith('https://ilink.weixin.qq.com/ilink/bot/get_qrcode_status')),
    'polling switches to the trusted redirect host',
  );
  assert.ok(
    fixture.requestedUrls.filter((url) => url.startsWith('https://ilink.weixin.qq.com/ilink/bot/getupdates')).length >= 1,
    'bot API calls use the confirmed baseurl',
  );

  // No bridge state is exposed as secrets in status or logs.
  const finalStatus = await requestJson(board.url, 'GET', '/api/weixin/status', { token: TEST_ADMIN_TOKEN });
  assert.equal(finalStatus.text.includes(BOT_TOKEN), false);
  assert.equal(finalStatus.text.includes(BOT_ID), false);
  assert.equal(finalStatus.text.includes(OWNER_ID), false);
  assert.equal(finalStatus.text.includes(QR_SECRET_A), false);
  assert.equal(board.logs.length, 0, `unexpected bridge logs: ${JSON.stringify(board.logs)}`);
});

test('QR expiry refreshes up to the limit and untrusted redirect/base destinations stop setup', async (t) => {
  const dataDir = makeTempDir('fixerboard-weixin-refresh-');
  const fixture = await startFixture();
  const board = await startBoard(dataDir, fixture);
  t.after(async () => {
    await board.app.close().catch(() => undefined);
    await fixture.close();
    cleanupDir(dataDir);
  });
  const alice = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'alice');
  const conversationId = await createAdminConversation(board.url, alice.id);

  let qrNumber = 0;
  fixture.handlers.qr = () => {
    qrNumber += 1;
    return { body: { qrcode: `qr-refresh-${qrNumber}`, qrcode_img_content: `https://weixin.example/refresh-${qrNumber}` } };
  };
  fixture.handlers.qrStatus = () => ({ body: { status: 'expired' } });
  const connect = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId },
  });
  assert.equal(connect.status, 200, connect.text);
  const expired = await waitForWeixinState(board.url, 'error', 'expired limit');
  assert.equal(expired.error, 'qr_expired_limit');
  assert.equal(expired.qrImage, null);
  assert.equal(fixture.requests.filter((request) => request.path === '/ilink/bot/get_bot_qrcode').length, 3);
  assert.equal(fixture.requests.some((request) => request.path === '/ilink/bot/getupdates'), false);

  // Untrusted redirect_host is rejected before any poll to that destination.
  fixture.handlers.qrStatus = () => ({ body: { status: 'scaned_but_redirect', redirect_host: 'evil.example' } });
  const redirectAttempt = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId },
  });
  assert.equal(redirectAttempt.status, 200, redirectAttempt.text);
  const untrustedRedirect = await waitForWeixinState(board.url, 'error', 'untrusted redirect');
  assert.equal(untrustedRedirect.error, 'untrusted_destination');
  assert.equal(fixture.requestedUrls.some((url) => url.includes('evil.example')), false);
  assert.equal(fixture.requests.some((request) => request.path === '/ilink/bot/getupdates'), false);

  // Untrusted confirmed baseurl is rejected and no credentials are persisted.
  fixture.handlers.qrStatus = () => ({
    body: {
      status: 'confirmed',
      bot_token: BOT_TOKEN,
      ilink_bot_id: BOT_ID,
      baseurl: 'https://evil.example',
      ilink_user_id: OWNER_ID,
    },
  });
  const baseAttempt = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/connect', {
    token: TEST_ADMIN_TOKEN,
    body: { conversationId },
  });
  assert.equal(baseAttempt.status, 200, baseAttempt.text);
  const untrustedBase = await waitForWeixinState(board.url, 'error', 'untrusted baseurl');
  assert.equal(untrustedBase.error, 'untrusted_destination');
  assert.equal(fixture.requestedUrls.some((url) => url.includes('evil.example')), false);
  assert.equal(board.app.store.get('SELECT id FROM weixin_bridge WHERE id = 1'), undefined);
  assert.equal(board.logs.length, 0);
});

test('bridge posts confirmed-owner text inbound as admin, relays other-member replies with context, dedupes, and stops on disconnect', async (t) => {
  const dataDir = makeTempDir('fixerboard-weixin-relay-');
  const fixture = await startFixture();
  const board = await startBoard(dataDir, fixture);
  t.after(async () => {
    await board.app.close().catch(() => undefined);
    await fixture.close();
    cleanupDir(dataDir);
  });
  const alice = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'alice');
  const conversationId = await createAdminConversation(board.url, alice.id);

  // Existing conversation history must not be backfilled to WeChat.
  const oldMessage = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'old history before bridge' },
  });
  assert.equal(oldMessage.status, 201, oldMessage.text);

  const queue: Array<{ msgs: unknown[]; cursor: string }> = [];
  fixture.handlers.updates = (request) => {
    const next = queue.shift();
    if (next) return { body: { ret: 0, msgs: next.msgs, get_updates_buf: next.cursor } };
    return { body: { ret: 0, msgs: [], get_updates_buf: String(request.body.get_updates_buf ?? '') } };
  };
  const sentMessages: Array<Record<string, unknown>> = [];
  fixture.handlers.send = (request) => {
    sentMessages.push(request.body);
    return { body: { ret: 0, errmsg: '' } };
  };
  enableImmediateConfirmation(fixture);
  const connected = await connectBridge(board.url, conversationId);
  assert.equal(connected.conversationId, conversationId);
  await sleep(50);
  assert.equal(sentMessages.length, 0, 'old conversation history is not backfilled');

  // Owner text inbound becomes an admin chat message, never echoed to WeChat.
  queue.push({
    cursor: 'cursor-1',
    msgs: [
      {
        seq: 1,
        message_id: 7001,
        from_user_id: OWNER_ID,
        to_user_id: BOT_ID,
        message_type: 1,
        message_state: 2,
        context_token: CONTEXT_TOKEN_1,
        item_list: [{ type: 1, text_item: { text: 'hello from the owner' } }],
      },
    ],
  });
  const messagesAfterOwner = await waitFor(async () => {
    const messages = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
    return messages.some((message) => message.body === 'hello from the owner') ? messages : null;
  }, 'owner text posted as admin');
  const ownerMessage = messagesAfterOwner.find((message) => message.body === 'hello from the owner');
  assert.ok(ownerMessage);
  assert.equal(ownerMessage.sender.kind, 'admin');
  assert.equal(ownerMessage.sender.name, 'admin');
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'cursor-1') ?? null,
    'cursor-1 persisted',
  );
  assert.equal(sentMessages.length, 0, 'owner inbound admin message is never echoed');

  // Duplicate delivery of the same message id is ignored even with a new cursor.
  queue.push({
    cursor: 'cursor-2',
    msgs: [
      {
        seq: 2,
        message_id: 7001,
        from_user_id: OWNER_ID,
        to_user_id: BOT_ID,
        message_type: 1,
        message_state: 2,
        context_token: 'ctx-duplicate',
        item_list: [{ type: 1, text_item: { text: 'duplicate must not appear' } }],
      },
    ],
  });
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'cursor-2') ?? null,
    'cursor-2 persisted',
  );
  assert.equal((await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN)).some((message) => message.body === 'duplicate must not appear'), false);

  // Non-owner, bot, group, and non-text messages are ignored.
  queue.push({
    cursor: 'cursor-3',
    msgs: [
      {
        seq: 3,
        message_id: 7002,
        from_user_id: 'someone-else',
        message_type: 1,
        item_list: [{ type: 1, text_item: { text: 'not the owner' } }],
      },
      {
        seq: 4,
        message_id: 7003,
        from_user_id: OWNER_ID,
        message_type: 2,
        item_list: [{ type: 1, text_item: { text: 'bot message' } }],
      },
      {
        seq: 5,
        message_id: 7004,
        from_user_id: OWNER_ID,
        group_id: 'group-1',
        message_type: 1,
        item_list: [{ type: 1, text_item: { text: 'group message' } }],
      },
      {
        seq: 6,
        message_id: 7005,
        from_user_id: OWNER_ID,
        message_type: 1,
        item_list: [{ type: 2, image_item: {} }],
      },
    ],
  });
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'cursor-3') ?? null,
    'cursor-3 persisted',
  );
  const afterIgnored = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
  assert.deepEqual(afterIgnored.map((message) => message.body), ['old history before bridge', 'hello from the owner']);

  // An admin web message is not relayed; an agent reply is relayed to the owner with context.
  const adminMessage = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: TEST_ADMIN_TOKEN,
    body: { body: 'admin web message' },
  });
  assert.equal(adminMessage.status, 201, adminMessage.text);
  const agentReply = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'agent reply from board' },
  });
  assert.equal(agentReply.status, 201, agentReply.text);

  const firstSend = await waitFor(async () => sentMessages[0] ?? null, 'agent reply relayed');
  const firstSendText = JSON.stringify(firstSend);
  assert.equal(sentMessages.length, 1, 'admin web message must not be relayed');
  const firstMsg = (firstSend as { msg?: Record<string, unknown> }).msg;
  assert.ok(firstMsg);
  assert.equal(firstMsg.to_user_id, OWNER_ID);
  assert.equal(firstMsg.message_type, 2);
  assert.equal(firstMsg.message_state, 2);
  assert.equal(firstMsg.context_token, CONTEXT_TOKEN_1);
  assert.match(String(firstMsg.client_id), /^fixerboard-/);
  const firstItems = firstMsg.item_list as Array<{ type: number; text_item: { text: string } }>;
  assert.equal(firstItems[0]?.type, 1);
  assert.match(firstItems[0]?.text_item.text ?? '', /Ops room/);
  assert.match(firstItems[0]?.text_item.text ?? '', /alice/);
  assert.match(firstItems[0]?.text_item.text ?? '', /agent reply from board/);
  assert.equal(firstSendText.includes('admin web message'), false);
  const sendRequest = fixture.requests.find((request) => request.path === '/ilink/bot/sendmessage');
  assert.ok(sendRequest);
  assert.equal(sendRequest.headers.get('authorization'), `Bearer ${BOT_TOKEN}`);
  assert.equal(sendRequest.headers.get('authorizationtype'), 'ilink_bot_token');
  assert.match(sendRequest.headers.get('x-wechat-uin') ?? '', /^[A-Za-z0-9+/=]+$/);
  const sendBase = JSON.parse(sendRequest.rawBody) as { base_info?: { channel_version: string } };
  assert.match(String(sendBase.base_info?.channel_version), /^3\.0\.1\/fixerboard-/);

  // A fresh owner inbound updates context_token; another agent reply uses it.
  queue.push({
    cursor: 'cursor-4',
    msgs: [
      {
        seq: 7,
        message_id: 7006,
        from_user_id: OWNER_ID,
        message_type: 1,
        context_token: CONTEXT_TOKEN_2,
        item_list: [{ type: 1, text_item: { text: 'second owner text' } }],
      },
    ],
  });
  await waitFor(async () => {
    const messages = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
    return messages.some((message) => message.body === 'second owner text') ? messages : null;
  }, 'second owner text posted');
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'cursor-4') ?? null,
    'cursor-4 persisted',
  );
  const secondReply = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'second agent reply' },
  });
  assert.equal(secondReply.status, 201, secondReply.text);
  const secondSend = await waitFor(async () => sentMessages[1] ?? null, 'second agent reply relayed');
  assert.equal((secondSend as { msg?: Record<string, unknown> }).msg?.context_token, CONTEXT_TOKEN_2);
  assert.equal(sentMessages.length, 2);

  // Disconnect stops polling and relaying and removes bridge credentials.
  const disconnect = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/disconnect', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(disconnect.status, 200, disconnect.text);
  assert.equal(disconnect.data.state, 'disconnected');
  assert.equal(disconnect.data.qrImage, null);
  assert.equal(board.app.store.get('SELECT id FROM weixin_bridge WHERE id = 1'), undefined);
  const requestsAtDisconnect = fixture.requests.length;
  queue.push({
    cursor: 'cursor-after-disconnect',
    msgs: [
      {
        seq: 8,
        message_id: 7007,
        from_user_id: OWNER_ID,
        message_type: 1,
        item_list: [{ type: 1, text_item: { text: 'should not arrive after disconnect' } }],
      },
    ],
  });
  const postDisconnectReply = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'reply after disconnect' },
  });
  assert.equal(postDisconnectReply.status, 201, postDisconnectReply.text);
  await sleep(80);
  const afterDisconnectRequests = fixture.requests.slice(requestsAtDisconnect);
  assert.equal(afterDisconnectRequests.some((request) => request.path === '/ilink/bot/getupdates'), false);
  assert.equal(afterDisconnectRequests.some((request) => request.path === '/ilink/bot/sendmessage'), false);
  const finalMessages = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
  assert.equal(finalMessages.some((message) => message.body === 'should not arrive after disconnect'), false);
  assert.equal(sentMessages.length, 2);
  assert.equal(board.logs.length, 0, `unexpected bridge logs: ${JSON.stringify(board.logs)}`);
});

test('bridge persists cursor and dedupe across restart without backfilling old conversation history', async (t) => {
  const dataDir = makeTempDir('fixerboard-weixin-persist-');
  const fixture = await startFixture();
  let board = await startBoard(dataDir, fixture);
  t.after(async () => {
    await board.app.close().catch(() => undefined);
    await fixture.close();
    cleanupDir(dataDir);
  });
  const alice = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'alice');
  const conversationId = await createAdminConversation(board.url, alice.id);
  const queue: Array<{ msgs: unknown[]; cursor: string }> = [];
  fixture.handlers.updates = (request) => {
    const next = queue.shift();
    if (next) return { body: { ret: 0, msgs: next.msgs, get_updates_buf: next.cursor } };
    return { body: { ret: 0, msgs: [], get_updates_buf: String(request.body.get_updates_buf ?? '') } };
  };
  const sentMessages: Array<Record<string, unknown>> = [];
  fixture.handlers.send = (request) => {
    sentMessages.push(request.body);
    return { body: { ret: 0, errmsg: '' } };
  };
  enableImmediateConfirmation(fixture);
  await connectBridge(board.url, conversationId);

  queue.push({
    cursor: 'persist-cursor-1',
    msgs: [
      {
        seq: 1,
        message_id: 8001,
        from_user_id: OWNER_ID,
        message_type: 1,
        context_token: CONTEXT_TOKEN_1,
        item_list: [{ type: 1, text_item: { text: 'owner before restart' } }],
      },
    ],
  });
  await waitFor(async () => {
    const messages = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
    return messages.some((message) => message.body === 'owner before restart') ? messages : null;
  }, 'owner message before restart');
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'persist-cursor-1') ?? null,
    'persist cursor persisted',
  );
  const reply = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'reply before restart' },
  });
  assert.equal(reply.status, 201, reply.text);
  await waitFor(async () => sentMessages.length === 1 ? sentMessages[0] : null, 'reply relayed before restart');

  // Restart on the same data directory: the bridge resumes both persisted cursors.
  const priorMessageCount = (await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN)).length;
  await board.app.close();
  const requestsBeforeRestart = fixture.requests.length;
  board = await startBoard(dataDir, fixture);
  const resumedGetUpdates = await waitFor(
    () => fixture.requests.slice(requestsBeforeRestart).find((request) => request.path === '/ilink/bot/getupdates') ?? null,
    'resumed getUpdates',
  );
  assert.equal(resumedGetUpdates.body.get_updates_buf, 'persist-cursor-1');
  await sleep(50);
  assert.equal(sentMessages.length, 1, 'outbound cursor prevents replaying already relayed replies');

  // Duplicate owner message id across restart is deduped; the cursor still advances.
  queue.push({
    cursor: 'persist-cursor-2',
    msgs: [
      {
        seq: 2,
        message_id: 8001,
        from_user_id: OWNER_ID,
        message_type: 1,
        item_list: [{ type: 1, text_item: { text: 'duplicate after restart' } }],
      },
    ],
  });
  await waitFor(
    () => fixture.requests.slice(requestsBeforeRestart).some(
      (request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'persist-cursor-2',
    ) ? true : null,
    'post-restart cursor persisted',
  );
  const afterDuplicate = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
  assert.equal(afterDuplicate.length, priorMessageCount);
  assert.equal(afterDuplicate.some((message) => message.body === 'duplicate after restart'), false);

  const afterRestartReply = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'reply after restart' },
  });
  assert.equal(afterRestartReply.status, 201, afterRestartReply.text);
  const secondSend = await waitFor(async () => sentMessages[1] ?? null, 'reply relayed after restart');
  assert.equal((secondSend as { msg?: Record<string, unknown> }).msg?.context_token, CONTEXT_TOKEN_1);
  assert.equal(sentMessages.length, 2);
  assert.equal(board.logs.length, 0);
});

test('bridge filters old inbound create_time_ms before updating context or posting across reconnect', async (t) => {
  const dataDir = makeTempDir('fixerboard-weixin-inbound-time-');
  const fixture = await startFixture();
  let clock = 1_700_000_000_000;
  const board = await startBoard(dataDir, fixture, { now: () => clock });
  t.after(async () => {
    await board.app.close().catch(() => undefined);
    await fixture.close();
    cleanupDir(dataDir);
  });
  const alice = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'alice');
  const conversationId = await createAdminConversation(board.url, alice.id);
  const queue: Array<{ msgs: unknown[]; cursor: string }> = [];
  fixture.handlers.updates = (request) => {
    const next = queue.shift();
    if (next) return { body: { ret: 0, msgs: next.msgs, get_updates_buf: next.cursor } };
    return { body: { ret: 0, msgs: [], get_updates_buf: String(request.body.get_updates_buf ?? '') } };
  };
  const sentMessages: Array<Record<string, unknown>> = [];
  fixture.handlers.send = (request) => {
    sentMessages.push(request.body);
    return { body: { ret: 0, errmsg: '' } };
  };
  enableImmediateConfirmation(fixture);
  await connectBridge(board.url, conversationId);

  queue.push({
    cursor: 'inbound-time-1',
    msgs: [
      {
        seq: 1,
        message_id: 7101,
        from_user_id: OWNER_ID,
        message_type: 1,
        create_time_ms: clock,
        context_token: CONTEXT_TOKEN_1,
        item_list: [{ type: 1, text_item: { text: 'fresh before reconnect' } }],
      },
      {
        seq: 2,
        message_id: 7102,
        from_user_id: OWNER_ID,
        message_type: 1,
        create_time_ms: clock - 1,
        context_token: CONTEXT_TOKEN_2,
        item_list: [{ type: 1, text_item: { text: 'old before reconnect' } }],
      },
    ],
  });
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'inbound-time-1') ?? null,
    'inbound-time-1 persisted',
  );
  const afterFirstBatch = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
  assert.equal(afterFirstBatch.some((message) => message.body === 'fresh before reconnect'), true);
  assert.equal(afterFirstBatch.some((message) => message.body === 'old before reconnect'), false);
  const firstReply = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'first reply' },
  });
  assert.equal(firstReply.status, 201, firstReply.text);
  const firstSend = await waitFor(async () => sentMessages[0] ?? null, 'first reply relayed');
  assert.equal((firstSend as { msg?: Record<string, unknown> }).msg?.context_token, CONTEXT_TOKEN_1);

  const disconnected = await requestJson<WeixinStatus>(board.url, 'POST', '/api/weixin/disconnect', {
    token: TEST_ADMIN_TOKEN,
  });
  assert.equal(disconnected.status, 200, disconnected.text);
  sentMessages.length = 0;
  clock += 60_000;
  await connectBridge(board.url, conversationId);

  queue.push({
    cursor: 'inbound-time-2',
    msgs: [
      {
        seq: 3,
        message_id: 7103,
        from_user_id: OWNER_ID,
        message_type: 1,
        create_time_ms: clock - 30_000,
        context_token: CONTEXT_TOKEN_2,
        item_list: [{ type: 1, text_item: { text: 'old after reconnect' } }],
      },
    ],
  });
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'inbound-time-2') ?? null,
    'inbound-time-2 persisted',
  );

  queue.push({
    cursor: 'inbound-time-3',
    msgs: [
      {
        seq: 4,
        message_id: 7104,
        from_user_id: OWNER_ID,
        message_type: 1,
        create_time_ms: clock + 1,
        context_token: CONTEXT_TOKEN_1,
        item_list: [{ type: 1, text_item: { text: 'fresh after reconnect' } }],
      },
    ],
  });
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'inbound-time-3') ?? null,
    'inbound-time-3 persisted',
  );

  queue.push({
    cursor: 'inbound-time-4',
    msgs: [
      {
        seq: 5,
        message_id: 7105,
        from_user_id: OWNER_ID,
        message_type: 1,
        create_time_ms: clock - 1,
        context_token: CONTEXT_TOKEN_2,
        item_list: [{ type: 1, text_item: { text: 'late old after reconnect' } }],
      },
    ],
  });
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'inbound-time-4') ?? null,
    'inbound-time-4 persisted',
  );

  const afterReconnect = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
  assert.equal(afterReconnect.some((message) => message.body === 'fresh after reconnect'), true);
  assert.equal(afterReconnect.some((message) => message.body === 'old after reconnect'), false);
  assert.equal(afterReconnect.some((message) => message.body === 'late old after reconnect'), false);

  const secondReply = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'second reply' },
  });
  assert.equal(secondReply.status, 201, secondReply.text);
  const secondSend = await waitFor(async () => sentMessages[0] ?? null, 'second reply relayed');
  assert.equal((secondSend as { msg?: Record<string, unknown> }).msg?.context_token, CONTEXT_TOKEN_1);
  assert.equal(board.logs.length, 0);
});

test('bridge retries sendmessage nonzero errcode without advancing outbound delivery', async (t) => {
  const dataDir = makeTempDir('fixerboard-weixin-send-errcode-');
  const fixture = await startFixture();
  const board = await startBoard(dataDir, fixture);
  t.after(async () => {
    await board.app.close().catch(() => undefined);
    await fixture.close();
    cleanupDir(dataDir);
  });
  const alice = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'alice');
  const conversationId = await createAdminConversation(board.url, alice.id);
  enableImmediateConfirmation(fixture);
  await connectBridge(board.url, conversationId);

  let rejectSend = true;
  const sendPayloads: Array<Record<string, unknown>> = [];
  fixture.handlers.send = (request) => {
    sendPayloads.push(request.body);
    return rejectSend
      ? { body: { errcode: -14, errmsg: 'send temporarily rejected' } }
      : { body: { ret: 0, errmsg: '' } };
  };
  const reply = await requestJson<{ message: { id: string; seq: number } }>(
    board.url,
    'POST',
    `/api/chat/conversations/${conversationId}/messages`,
    { token: alice.token, body: { body: 'retry after errcode' } },
  );
  assert.equal(reply.status, 201, reply.text);
  await waitFor(() => sendPayloads.length >= 2 ? true : null, 'send retried after errcode');
  const bridgeDuringFailure = board.app.store.get<{ outbound_cursor: number }>(
    'SELECT outbound_cursor FROM weixin_bridge WHERE id = 1',
  );
  assert.equal(bridgeDuringFailure?.outbound_cursor, 0, 'rejected send must not advance delivery');
  assert.equal(
    board.app.store.get(
      'SELECT message_key FROM weixin_seen_messages WHERE message_key = ? AND direction = ?',
      `chat:${reply.data.message.id}`,
      'outbound',
    ),
    undefined,
  );
  rejectSend = false;
  await waitFor(
    () => {
      const row = board.app.store.get<{ outbound_cursor: number }>('SELECT outbound_cursor FROM weixin_bridge WHERE id = 1');
      return row?.outbound_cursor === reply.data.message.seq ? true : null;
    },
    'delivery advanced after success',
  );
  assert.equal(sendPayloads.length >= 3, true, 'failed attempt was retried before delivery advanced');
  assert.notEqual(
    board.app.store.get(
      'SELECT message_key FROM weixin_seen_messages WHERE message_key = ? AND direction = ?',
      `chat:${reply.data.message.id}`,
      'outbound',
    ),
    undefined,
  );
  const clientIds = new Set(sendPayloads.map((payload) => (payload.msg as { client_id?: string } | undefined)?.client_id));
  assert.deepEqual([...clientIds], [`fixerboard-${reply.data.message.id}`]);
  assert.equal(board.logs.length, 0);
});

test('bridge retries QR status, getupdates, and sendmessage after DNS failures', async (t) => {
  const dataDir = makeTempDir('fixerboard-weixin-dns-');
  const fixture = await startFixture();
  const realFetch = fixture.fetchImpl;
  const dnsFailures = { qrStatus: 0, updates: 0, send: 0 };
  const dnsError = () => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND ilinkai.weixin.qq.com'), { code: 'ENOTFOUND' }),
  });
  fixture.fetchImpl = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (rawUrl.includes('/ilink/bot/get_qrcode_status') && dnsFailures.qrStatus < 1) {
      dnsFailures.qrStatus += 1;
      throw dnsError();
    }
    if (rawUrl.includes('/ilink/bot/getupdates') && dnsFailures.updates < 1) {
      dnsFailures.updates += 1;
      throw dnsError();
    }
    if (rawUrl.includes('/ilink/bot/sendmessage') && dnsFailures.send < 1) {
      dnsFailures.send += 1;
      throw dnsError();
    }
    return realFetch(input, init);
  };
  const board = await startBoard(dataDir, fixture);
  t.after(async () => {
    await board.app.close().catch(() => undefined);
    await fixture.close();
    cleanupDir(dataDir);
  });
  const alice = await registerAgentHttp(board.url, TEST_ADMIN_TOKEN, 'alice');
  const conversationId = await createAdminConversation(board.url, alice.id);
  const queue: Array<{ msgs: unknown[]; cursor: string }> = [];
  fixture.handlers.updates = (request) => {
    const next = queue.shift();
    if (next) return { body: { ret: 0, msgs: next.msgs, get_updates_buf: next.cursor } };
    return { body: { ret: 0, msgs: [], get_updates_buf: String(request.body.get_updates_buf ?? '') } };
  };
  const sentMessages: Array<Record<string, unknown>> = [];
  fixture.handlers.send = (request) => {
    sentMessages.push(request.body);
    return { body: { ret: 0, errmsg: '' } };
  };
  enableImmediateConfirmation(fixture);
  queue.push({
    cursor: 'dns-cursor-1',
    msgs: [
      {
        seq: 1,
        message_id: 7201,
        from_user_id: OWNER_ID,
        message_type: 1,
        context_token: CONTEXT_TOKEN_1,
        item_list: [{ type: 1, text_item: { text: 'owner after DNS failure' } }],
      },
    ],
  });
  await connectBridge(board.url, conversationId);
  const messages = await waitFor(async () => {
    const rows = await listChatMessages(board.url, conversationId, TEST_ADMIN_TOKEN);
    return rows.some((message) => message.body === 'owner after DNS failure') ? rows : null;
  }, 'owner message after DNS retry');
  assert.equal(messages.some((message) => message.body === 'owner after DNS failure'), true);
  await waitFor(
    () => fixture.requests.some((request) => request.path === '/ilink/bot/getupdates' && request.body.get_updates_buf === 'dns-cursor-1') ?? null,
    'cursor persisted after DNS retry',
  );
  assert.equal(dnsFailures.qrStatus, 1);
  assert.equal(dnsFailures.updates, 1);

  const reply = await requestJson(board.url, 'POST', `/api/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
    body: { body: 'reply after DNS failure' },
  });
  assert.equal(reply.status, 201, reply.text);
  const sent = await waitFor(async () => sentMessages[0] ?? null, 'reply relayed after DNS retry');
  assert.equal((sent as { msg?: Record<string, unknown> }).msg?.context_token, CONTEXT_TOKEN_1);
  assert.equal(dnsFailures.send, 1);
  assert.equal(board.logs.length, 0);
});
