import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { t } from '../public/i18n.js';
import {
  chatAutoReadSeq,
  chatDraftAfterSend,
  chatIsNearBottom,
  chatMemberPayload,
  chatMentionParts,
  chatMentionPrefix,
  chatPayload,
  chatPayloadSignature,
  chatSendRequestState,
  fetchChatHistoryThrough,
  mergeChatHistory,
} from '../public/chat-state.js';

const repo = new URL('../', import.meta.url);

function message(seq) {
  return { id: `msg_${seq}`, seq, body: `message ${seq}` };
}

test('browser chat creation sends only agentId for registered agents and kind-only for admin', async () => {
  assert.deepEqual(chatMemberPayload({ kind: 'agent', agentId: 'agt_1', name: 'bob' }), { kind: 'agent', agentId: 'agt_1' });
  assert.equal('agentName' in chatMemberPayload({ kind: 'agent', agentId: 'agt_1' }), false);
  assert.deepEqual(chatMemberPayload({ kind: 'admin', agentId: null }), { kind: 'admin' });
  assert.throws(() => chatMemberPayload({ kind: 'agent', agentId: null }), /agentId/);

  const app = await readFile(new URL('public/app.js', repo), 'utf8');
  assert.match(app, /from '\/chat-state\.js'/);
  const modal = app.slice(app.indexOf('function openNewChatModal()'), app.indexOf('// Tasks + board'));
  assert.match(modal, /chatMemberPayload\(/);
  assert.doesNotMatch(modal, /agentName:\s*box\.dataset\.name/, 'new-chat modal must not send agentId and agentName together');
});

test('send retry keys bind to the exact payload; edits during an outstanding send survive', () => {
  const sendKeys = {};
  let counter = 0;
  const makeKey = () => `key-${++counter}`;
  const first = chatPayload('hello', '');
  assert.equal('taskId' in first, false, 'empty task link is omitted from the request body');
  const record = chatSendRequestState(sendKeys, 'chat_a', first, makeKey);
  assert.equal(record.key, 'key-1');
  assert.equal(chatSendRequestState(sendKeys, 'chat_a', chatPayload('hello', ''), makeKey).key, 'key-1');
  const edited = chatSendRequestState(sendKeys, 'chat_a', chatPayload('hello edited', ''), makeKey);
  assert.equal(edited.key, 'key-2', 'editing the draft must not reuse the previous idempotency key');
  const linked = chatSendRequestState(sendKeys, 'chat_a', chatPayload('hello edited', 'tsk_1'), makeKey);
  assert.equal(linked.key, 'key-3', 'changing the linked task must not reuse the previous key');
  const otherConversation = chatSendRequestState(sendKeys, 'chat_b', chatPayload('hello edited', 'tsk_1'), makeKey);
  assert.equal(otherConversation.key, 'key-4', 'keys are separate per conversation');
  assert.notEqual(chatPayloadSignature(chatPayload('x', '')), chatPayloadSignature(chatPayload('x', 'tsk_1')));

  assert.equal(chatDraftAfterSend('hello', 'hello'), undefined, 'unedited submitted draft clears');
  assert.equal(chatDraftAfterSend('hello, next edit', 'hello'), 'hello, next edit', 'edits made during send are preserved');
  assert.equal(chatDraftAfterSend(undefined, 'hello'), undefined);
});

test('quiet forward polls and older pagination preserve independent cursors', () => {
  const history = {
    messages: [],
    nextCursor: 0,
    prevCursor: 0,
    hasMore: false,
    hasBefore: false,
    loaded: false,
  };
  mergeChatHistory(history, {
    messages: Array.from({ length: 50 }, (_, index) => message(index + 51)),
    prevCursor: 51,
    nextCursor: 100,
    hasBefore: true,
    hasMore: false,
  }, 'initial');
  assert.equal(history.prevCursor, 51);
  assert.equal(history.nextCursor, 100);
  assert.equal(history.hasBefore, true);

  // A quiet forward poll returns an empty page with hasBefore:false; it must not
  // overwrite the oldest cursor or hide Load Older.
  mergeChatHistory(history, {
    messages: [],
    prevCursor: 0,
    nextCursor: 100,
    hasBefore: false,
    hasMore: false,
  }, 'forward');
  assert.equal(history.prevCursor, 51);
  assert.equal(history.hasBefore, true);
  assert.equal(history.nextCursor, 100);
  assert.equal(history.messages.length, 50);

  mergeChatHistory(history, {
    messages: [message(101), message(102)],
    prevCursor: 101,
    nextCursor: 102,
    hasBefore: true,
    hasMore: false,
  }, 'forward');
  assert.equal(history.prevCursor, 51, 'forward pages never move the oldest loaded cursor');
  assert.equal(history.hasBefore, true);
  assert.equal(history.nextCursor, 102);
  assert.equal(history.messages.length, 52);

  mergeChatHistory(history, {
    messages: Array.from({ length: 50 }, (_, index) => message(index + 1)),
    prevCursor: 1,
    nextCursor: 50,
    hasBefore: false,
    hasMore: true,
  }, 'older');
  assert.equal(history.prevCursor, 1);
  assert.equal(history.hasBefore, false);
  assert.equal(history.nextCursor, 102, 'older pages never move the forward cursor');
  assert.equal(history.messages.length, 102);
  assert.deepEqual(history.messages.slice(0, 3).map((item) => item.seq), [1, 2, 3]);
  assert.deepEqual(history.messages.slice(-2).map((item) => item.seq), [101, 102]);
});

test('auto read advances only through contiguous history actually viewed at the bottom', () => {
  const page = Array.from({ length: 50 }, (_, index) => message(index + 51));
  assert.equal(chatAutoReadSeq({ messages: page, lastReadSeq: 0, atBottom: true }), null, 'older unseen gap blocks auto read');
  assert.equal(chatAutoReadSeq({ messages: page, lastReadSeq: 0, atBottom: false }), null);
  assert.equal(chatAutoReadSeq({ messages: page, lastReadSeq: 50, atBottom: true }), 100);
  assert.equal(chatAutoReadSeq({ messages: [message(1), message(100)], lastReadSeq: 0, atBottom: true }), 100);
  assert.equal(chatAutoReadSeq({ messages: [message(1), message(3)], lastReadSeq: 0, atBottom: true }), 3);
  assert.equal(chatAutoReadSeq({ messages: [message(1), message(10)], lastReadSeq: 10, atBottom: true }), null);

  assert.equal(chatIsNearBottom({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 }), true);
  assert.equal(chatIsNearBottom({ scrollTop: 100, scrollHeight: 1000, clientHeight: 100 }), false);
});

test('send catches intervening history across forward pages before advancing the cursor', async () => {
  const all = Array.from({ length: 250 }, (_, index) => message(index + 1));
  const calls = [];
  const fetchPage = async (after, limit) => {
    calls.push([after, limit]);
    const messages = all.filter((item) => item.seq > after).slice(0, limit);
    const nextCursor = messages.length > 0 ? messages.at(-1).seq : after;
    return { messages, nextCursor, hasMore: nextCursor < all.at(-1).seq };
  };
  const result = await fetchChatHistoryThrough(fetchPage, { afterSeq: 0, throughSeq: 201, limit: 100 });
  assert.deepEqual(calls, [[0, 100], [100, 100], [200, 100]]);
  assert.equal(result.messages.length, 250, 'intervening pages are all returned, not skipped');
  assert.equal(result.nextCursor, 250);
  assert.equal(result.messages[0].seq, 1);
  assert.equal(result.messages.at(-1).seq, 250);
});

test('mention parsing keeps trailing punctuation outside the member name', () => {
  assert.deepEqual(chatMentionParts('hi @bob. ask @bob.smith, or @nobody!'), [
    { type: 'text', text: 'hi ' },
    { type: 'mention', text: '@bob', name: 'bob' },
    { type: 'text', text: '. ask ' },
    { type: 'mention', text: '@bob.smith', name: 'bob.smith' },
    { type: 'text', text: ', or ' },
    { type: 'mention', text: '@nobody', name: 'nobody' },
    { type: 'text', text: '!' },
  ]);
  assert.equal(chatMentionPrefix('@bob.', 5), 'bob');
  assert.equal(chatMentionPrefix('hello @bo', 9), 'bo');
  assert.equal(chatMentionPrefix('no mention', 10), null);
});

test('WeChat bridge UI is admin-only in Chat with explicit conversation choice, local QR, connect/disconnect, and shared warning', async () => {
  const html = await readFile(new URL('public/index.html', repo), 'utf8');
  const app = await readFile(new URL('public/app.js', repo), 'utf8');
  const chatView = html.slice(html.indexOf('<section id="view-chat"'), html.indexOf('<section id="view-agents"'));
  assert.match(chatView, /<section id="weixin-panel" class="panel weixin-panel" aria-label="WeChat ClawBot bridge" data-i18n-aria-label="weixin\.panelLabel" hidden><\/section>/);

  assert.ok(app.includes("document.getElementById('weixin-panel')"), 'app.js should mount the bridge panel');
  for (const selector of [
    "id: 'weixin-status'",
    "id: 'weixin-warning'",
    "id: 'weixin-error'",
    "id: 'weixin-conversation-select'",
    "id: 'weixin-connect-btn'",
    "id: 'weixin-disconnect-btn'",
    "id: 'weixin-qr'",
    "id: 'weixin-pin-input'",
    "id: 'weixin-pin-submit'",
  ]) {
    assert.ok(app.includes(selector), `app.js should render ${selector}`);
  }
  for (const endpoint of ['/api/weixin/status', '/api/weixin/connect', '/api/weixin/disconnect', '/api/weixin/verify-code']) {
    assert.ok(app.includes(endpoint), `app.js should call ${endpoint}`);
  }
  assert.match(app, /state\.actor\?\.kind !== 'admin'/);
  assert.match(app, /function loadWeixinStatus\(/);
  assert.match(app, /function renderWeixinPanel\(/);
  assert.match(app, /function connectWeixin\(/);
  assert.match(app, /function disconnectWeixin\(/);
  assert.match(app, /tr\('weixin\.sharedWarning'\)/);
  const panelSlice = app.slice(app.indexOf('function renderWeixinPanel'), app.indexOf('async function connectWeixin'));
  assert.match(panelSlice, /panel\.hidden = true/, 'non-admins never see the bridge panel');
  assert.match(panelSlice, /disabled: active \|\| Boolean\(wx\.actionPending\)/, 'the conversation select locks while connecting/connected');
  assert.match(panelSlice, /disabled: active \|\| Boolean\(wx\.actionPending\) \|\| !validSelection/, 'connect requires an explicit selection');
  assert.match(panelSlice, /src: data\.qrImage/, 'the QR is displayed from a locally rendered image');
  assert.doesNotMatch(app, /bot_token|owner_user_id|context_token|updates_cursor/, 'the browser UI must never read or display bridge secrets');

  for (const key of [
    'weixin.panelLabel',
    'weixin.sharedWarning',
    'weixin.statusLabel',
    'weixin.conversationLabel',
    'weixin.conversationPlaceholder',
    'weixin.connect',
    'weixin.disconnect',
    'weixin.qrAlt',
    'weixin.qrHint',
    'weixin.pinLabel',
    'weixin.pinSubmit',
    'weixin.state.disconnected',
    'weixin.state.awaiting_scan',
    'weixin.state.connected',
    'weixin.state.error',
    'weixin.error.untrusted_destination',
  ]) {
    assert.notEqual(t('en', key), key, `en ${key}`);
    assert.notEqual(t('zh', key), key, `zh ${key}`);
  }
  assert.match(t('en', 'weixin.sharedWarning'), /shared/i);
  assert.match(t('zh', 'weixin.sharedWarning'), /共享/);
  assert.notEqual(t('en', 'weixin.sharedWarning'), t('zh', 'weixin.sharedWarning'));
});

test('WeChat bridge selector distinguishes duplicate group conversations', async () => {
  const app = await readFile(new URL('public/app.js', repo), 'utf8');
  assert.match(app, /weixinConversationOptions\(state\.chat\.conversations \|\| \[\]\)/);
  assert.match(app, /selectOptions\.push\(el\('option', \{ value: conversation\.id \}, conversation\.label\)\)/);
  const titleSource = app.slice(
    app.indexOf('function chatTitleFor(conversation)'),
    app.indexOf('\nfunction chatTotalUnread()'),
  );
  const optionsSource = app.slice(
    app.indexOf('function weixinConversationOptions(conversations)'),
    app.indexOf('\nfunction renderWeixinPanel('),
  );
  assert.ok(titleSource.includes('function chatTitleFor'));
  assert.ok(optionsSource.includes('function weixinConversationOptions'));
  const optionsFor = (conversations) => runInNewContext(
    `${titleSource}\n${optionsSource}\nweixinConversationOptions(conversations);`,
    { conversations, chatOtherMember: () => null },
  );
  const options = optionsFor([
    { id: 'chat_ops_a', kind: 'group', name: 'Ops room', members: [{ name: 'admin' }, { name: 'alice' }] },
    { id: 'chat_ops_b', kind: 'group', name: 'Ops room', members: [{ name: 'admin' }, { name: 'bob' }] },
    { id: 'chat_ops_c', kind: 'group', name: 'Ops room', members: [{ name: 'admin' }, { name: 'bob' }] },
    { id: 'chat_unique', kind: 'group', name: 'Unique room', members: [{ name: 'admin' }, { name: 'alice' }] },
  ]);
  const labels = options.map((item) => item.label);
  assert.equal(new Set(labels).size, labels.length, 'duplicate group names must get distinct selector labels');
  assert.equal(options.find((item) => item.id === 'chat_unique')?.label, 'Unique room');
  assert.match(options.find((item) => item.id === 'chat_ops_a')?.label ?? '', /Ops room.*alice/);
  assert.match(options.find((item) => item.id === 'chat_ops_b')?.label ?? '', /chat_ops_b/);
  assert.match(options.find((item) => item.id === 'chat_ops_c')?.label ?? '', /chat_ops_c/);
  assert.notEqual(
    options.find((item) => item.id === 'chat_ops_b')?.label,
    options.find((item) => item.id === 'chat_ops_c')?.label,
  );
});

test('server serves the shared chat-state module', async () => {
  const server = await readFile(new URL('src/app.ts', repo), 'utf8');
  assert.match(server, /'\/chat-state\.js': \{ file: 'chat-state\.js', contentType: 'text\/javascript; charset=utf-8' \}/);
});

async function chatVmHarness({ state, document, api, maybeAutoMarkChatRead, toast, renderChatList, renderChatMessages, loadChatHistory, renderChat, closeMentionPicker, setButtonBusy, loadTasks }) {
  const source = await readFile(new URL('public/app.js', repo), 'utf8');
  const sliceBetween = (startMarker, endMarker) => {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start, `could not slice ${startMarker}`);
    return source.slice(start, end);
  };
  const script = [
    'let pendingActions = 0;',
    sliceBetween('function isChatCurrent(chat, token) {', '\nfunction resetChatHistory'),
    sliceBetween('function resetChatHistory(chat) {', '\nfunction syncChatMarkReadButton'),
    sliceBetween('async function loadChat({ silent = false } = {}) {', '\nasync function loadChatHistory'),
    ...(loadChatHistory ? [] : [sliceBetween('async function loadChatHistory(conversationId, { initial = false } = {}) {', '\nasync function loadOlderChatMessages')]),
    sliceBetween('async function sendChatMessage(button) {', '\nfunction renderChat() {'),
    sliceBetween('async function selectChatConversation(conversationId) {', '\nasync function pollChat()'),
    sliceBetween('async function pollChat() {', '\nfunction chatMessageBodyNode'),
    '({ loadChat, loadChatHistory, sendChatMessage, selectChatConversation, pollChat, isChatCurrent })',
  ].join('\n');
  const context = {
    state,
    document,
    window: { setTimeout: () => 0 },
    api,
    tr: (key) => key,
    toast: toast || (() => undefined),
    setButtonBusy: setButtonBusy || ((button, busy) => {
      if (!button) return;
      button.disabled = busy;
      button.classList?.toggle('is-busy', busy);
    }),
    makeIdempotencyKey: (() => {
      let counter = 0;
      return () => `key-${++counter}`;
    })(),
    chatPayload,
    chatSendRequestState,
    chatDraftAfterSend,
    chatAutoReadSeq,
    chatIsNearBottom,
    fetchChatHistoryThrough,
    mergeChatHistory,
    CHAT_INITIAL_PAGE_SIZE: 50,
    CHAT_FORWARD_PAGE_SIZE: 100,
    maybeAutoMarkChatRead: maybeAutoMarkChatRead || (async () => undefined),
    renderChatList: renderChatList || (() => undefined),
    renderChatMessages: renderChatMessages || (() => undefined),
    renderChatBadge: () => undefined,
    renderChat: renderChat || (() => undefined),
    closeMentionPicker: closeMentionPicker || (() => undefined),
    loadChatHistory: loadChatHistory || (async () => ({ applied: true, incoming: [] })),
    loadTasks: loadTasks || (async () => undefined),
  };
  return { ...runInNewContext(script, context), context };
}

test('runnable app.js send: blocks concurrent submit, keeps in-flight edits, and merges intervening history', async () => {
  const post = Promise.withResolvers();
  let postCalls = 0;
  let fetchAfter = null;
  const conversation = {
    id: 'c1',
    kind: 'direct',
    name: null,
    members: [],
    unreadCount: 1,
    mentionCount: 0,
    lastReadSeq: 5,
    lastMessage: { seq: 10 },
  };
  const state = {
    token: 'tok-1',
    view: 'chat',
    chat: {
      activeId: 'c1',
      conversations: [conversation],
      messages: [message(5)],
      nextCursor: 5,
      prevCursor: 5,
      hasMore: false,
      hasBefore: true,
      loaded: true,
      drafts: { c1: 'hello' },
      sendKeys: {},
      sending: {},
      historyEpoch: 1,
      initialRequest: null,
      readPending: null,
      loadingOlder: false,
    },
  };
  const textarea = { value: 'hello', dataset: { conversationId: 'c1' } };
  const taskSelect = { value: '' };
  const scroller = { scrollTop: 0, scrollHeight: 100, clientHeight: 100 };
  const autoMarks = [];
  const toasts = [];
  let renders = 0;
  const api = async (method, path) => {
    if (method === 'POST' && path.endsWith('/messages')) {
      postCalls += 1;
      return post.promise;
    }
    if (method === 'GET' && path.includes('/messages?')) {
      fetchAfter = Number(/[?&]after=(\d+)/.exec(path)[1]);
      return { messages: [message(6), message(10)], nextCursor: 10, prevCursor: 6, hasMore: false, hasBefore: false };
    }
    if (method === 'GET' && path === '/api/chat/conversations') return { conversations: [conversation] };
    throw new Error(`unexpected ${method} ${path}`);
  };
  const harness = await chatVmHarness({
    state,
    document: {
      hidden: false,
      getElementById: (id) => {
        if (id === 'chat-input') return textarea;
        if (id === 'chat-task-link') return taskSelect;
        if (id === 'chat-messages') return scroller;
        if (id === 'chat-mention-picker') return { hidden: true };
        return null;
      },
    },
    api,
    maybeAutoMarkChatRead: async (conversationId, options) => {
      autoMarks.push({ conversationId, atBottom: options.atBottom, nextCursor: state.chat.nextCursor });
    },
    toast: (text, kind) => toasts.push({ text, kind }),
    renderChatMessages: () => { renders += 1; },
  });
  const first = harness.sendChatMessage({ disabled: false });
  await harness.sendChatMessage({ disabled: false });
  assert.equal(postCalls, 1, 'concurrent submission for the same conversation is ignored');
  state.chat.drafts.c1 = 'edited while sending';
  textarea.value = 'edited while sending';
  post.resolve({ message: { ...message(10), conversationId: 'c1' }, replayed: false });
  await first;
  assert.equal(fetchAfter, 5, 'send fetches history after the pre-send cursor');
  assert.deepEqual(state.chat.messages.map((item) => item.seq), [5, 6, 10], 'intervening incoming message is kept');
  assert.equal(state.chat.nextCursor, 10);
  assert.equal(state.chat.prevCursor, 5, 'forward merge preserves oldest cursor');
  assert.equal(state.chat.hasBefore, true);
  assert.equal(state.chat.drafts.c1, 'edited while sending', 'draft edits made during the send survive');
  assert.equal(textarea.value, 'edited while sending', 'composer input is not cleared when edited during send');
  assert.equal(state.chat.sendKeys.c1, undefined);
  assert.equal(state.chat.sending.c1, undefined);
  assert.deepEqual(autoMarks, [{ conversationId: 'c1', atBottom: true, nextCursor: 10 }], 'read uses the contiguous-view guard');
  assert.equal(toasts.length, 1);
  assert.equal(renders, 1);
});

test('runnable app.js send: late responses do not clobber a switched conversation or a new session', async () => {
  async function runSwitchScenario(mutateDuringSend) {
    const post = Promise.withResolvers();
    let historyFetches = 0;
    const c1 = { id: 'c1', kind: 'direct', name: null, members: [], unreadCount: 1, mentionCount: 0, lastReadSeq: 0, lastMessage: null };
    const c2 = { id: 'c2', kind: 'direct', name: null, members: [], unreadCount: 4, mentionCount: 1, lastReadSeq: 0, lastMessage: null };
    const state = {
      token: 'tok-1',
      view: 'chat',
      chat: {
        activeId: 'c1',
        conversations: [c1],
        messages: [],
        nextCursor: 0,
        prevCursor: 0,
        hasMore: false,
        hasBefore: false,
        loaded: true,
        drafts: { c1: 'draft for c1' },
        sendKeys: {},
        sending: {},
        historyEpoch: 1,
        initialRequest: null,
        readPending: null,
        loadingOlder: false,
      },
    };
    const textarea = { value: 'draft for c1', dataset: { conversationId: 'c1' } };
    const scroller = { scrollTop: 0, scrollHeight: 100, clientHeight: 100 };
    const toasts = [];
    const api = async (method, path) => {
      if (method === 'POST' && path.endsWith('/messages')) return post.promise;
      if (method === 'GET' && path.includes('/messages?')) {
        historyFetches += 1;
        return { messages: [message(9), message(10)], nextCursor: 10, prevCursor: 9, hasMore: false, hasBefore: false };
      }
      if (method === 'GET' && path === '/api/chat/conversations') return { conversations: [c1, c2] };
      throw new Error(`unexpected ${method} ${path}`);
    };
    const harness = await chatVmHarness({
      state,
      document: {
        hidden: false,
        getElementById: (id) => {
          if (id === 'chat-input') return textarea;
          if (id === 'chat-task-link') return { value: '' };
          if (id === 'chat-messages') return scroller;
          if (id === 'chat-mention-picker') return { hidden: true };
          return null;
        },
      },
      api,
      toast: (text, kind) => toasts.push({ text, kind }),
    });
    const pending = harness.sendChatMessage({ disabled: false });
    mutateDuringSend({ state, textarea });
    post.resolve({ message: { ...message(10), conversationId: 'c1' }, replayed: false });
    await pending;
    return { state, textarea, historyFetches, toasts };
  }

  const switched = await runSwitchScenario(({ state, textarea }) => {
    state.chat.activeId = 'c2';
    state.chat.messages = [message(20)];
    state.chat.nextCursor = 20;
    state.chat.historyEpoch += 1;
    state.chat.drafts.c2 = 'draft for c2';
    textarea.dataset.conversationId = 'c2';
    textarea.value = 'draft for c2';
  });
  assert.equal(switched.state.chat.activeId, 'c2');
  assert.deepEqual(switched.state.chat.messages.map((item) => item.seq), [20], 'late send does not inject c1 history into c2');
  assert.equal(switched.state.chat.nextCursor, 20);
  assert.equal(switched.historyFetches, 0, 'late send skips history merge after switching conversation');
  assert.equal(switched.state.chat.drafts.c2, 'draft for c2');
  assert.equal(switched.state.chat.drafts.c1, undefined, 'submitted c1 draft is cleared only for c1');
  assert.equal(switched.textarea.value, 'draft for c2', 'c2 composer text is untouched');

  const loggedOut = await runSwitchScenario(({ state }) => {
    state.token = 'tok-2';
    state.chat = {
      activeId: 'c1',
      conversations: [],
      messages: [message(30)],
      nextCursor: 30,
      prevCursor: 30,
      drafts: { c1: 'new session draft' },
      sendKeys: {},
      sending: {},
      historyEpoch: 1,
    };
  });
  assert.deepEqual(loggedOut.state.chat.messages.map((item) => item.seq), [30], 'late send after session change is ignored');
  assert.equal(loggedOut.state.chat.drafts.c1, 'new session draft');
  assert.equal(loggedOut.historyFetches, 0);
  assert.equal(loggedOut.toasts.length, 0, 'no success toast leaks into a new session');
});

test('runnable app.js select: stale initial history completion is ignored after another switch', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const state = {
    token: 'tok-1',
    view: 'chat',
    chat: {
      activeId: 'c1',
      conversations: [
        { id: 'c1', kind: 'direct', name: null, members: [], unreadCount: 0, mentionCount: 0, lastReadSeq: 0, lastMessage: null },
        { id: 'c2', kind: 'direct', name: null, members: [], unreadCount: 0, mentionCount: 0, lastReadSeq: 0, lastMessage: null },
        { id: 'c3', kind: 'direct', name: null, members: [], unreadCount: 0, mentionCount: 0, lastReadSeq: 0, lastMessage: null },
      ],
      messages: [],
      nextCursor: 0,
      prevCursor: 0,
      hasMore: false,
      hasBefore: false,
      loaded: false,
      drafts: {},
      sendKeys: {},
      sending: {},
      historyEpoch: 1,
      initialRequest: null,
      readPending: null,
      loadingOlder: false,
    },
  };
  const renders = [];
  const harness = await chatVmHarness({
    state,
    document: { hidden: false, getElementById: () => ({ scrollTop: 0, scrollHeight: 100, clientHeight: 100 }) },
    api: async () => {
      throw new Error('api should not be called by this focused select test');
    },
    renderChat: () => renders.push(state.chat.activeId),
    loadChatHistory: async (conversationId) => {
      if (conversationId === 'c2') await first.promise;
      if (conversationId === 'c3') await second.promise;
      return { applied: true, incoming: [] };
    },
  });
  const selectingC2 = harness.selectChatConversation('c2');
  const selectingC3 = harness.selectChatConversation('c3');
  first.resolve();
  await selectingC2;
  assert.deepEqual(renders, ['c2', 'c3'], 'stale c2 completion does not re-render over c3');
  second.resolve();
  await selectingC3;
  assert.deepEqual(renders, ['c2', 'c3', 'c3'], 'current conversation renders after its own history loads');
});

test('runnable app.js poll: quiet poll preserves cursor/scroll and scrolled-away arrivals do not auto-read', async () => {
  const conversation = {
    id: 'c1',
    kind: 'direct',
    name: null,
    members: [],
    unreadCount: 1,
    mentionCount: 0,
    lastReadSeq: 50,
    lastMessage: { seq: 100 },
  };
  const state = {
    token: 'tok-1',
    view: 'chat',
    chat: {
      activeId: 'c1',
      conversations: [conversation],
      messages: Array.from({ length: 50 }, (_, index) => message(index + 51)),
      nextCursor: 100,
      prevCursor: 51,
      hasMore: false,
      hasBefore: true,
      loaded: true,
      drafts: {},
      sendKeys: {},
      sending: {},
      historyEpoch: 1,
      initialRequest: null,
      readPending: null,
      polling: false,
      loading: false,
      loadingOlder: false,
    },
  };
  const scroller = { scrollTop: 10, scrollHeight: 1000, clientHeight: 100 };
  const renders = [];
  const autoMarks = [];
  let nextPage = { messages: [], prevCursor: 0, nextCursor: 100, hasBefore: false, hasMore: false };
  const harness = await chatVmHarness({
    state,
    document: {
      hidden: false,
      getElementById: (id) => (id === 'chat-messages' ? scroller : null),
    },
    api: async (method, path) => {
      if (method === 'GET' && path === '/api/chat/conversations') return { conversations: [conversation] };
      throw new Error(`unexpected ${method} ${path}`);
    },
    loadChatHistory: async () => {
      mergeChatHistory(state.chat, nextPage, 'forward');
      return { applied: true, incoming: nextPage.messages };
    },
    renderChatMessages: (options) => renders.push({ ...options, scrollTop: scroller.scrollTop }),
    maybeAutoMarkChatRead: async (conversationId, options) => autoMarks.push({ conversationId, ...options }),
  });

  await harness.pollChat();
  assert.equal(renders.length, 0, 'quiet poll does not re-render/scroll the message list');
  assert.equal(scroller.scrollTop, 10);
  assert.equal(state.chat.prevCursor, 51);
  assert.equal(state.chat.hasBefore, true);
  assert.equal(state.chat.nextCursor, 100);
  assert.equal(state.chat.polling, false);

  nextPage = { messages: [message(101)], prevCursor: 101, nextCursor: 101, hasBefore: true, hasMore: false };
  await harness.pollChat();
  assert.deepEqual(renders, [{ keepScroll: true, scrollTop: 10 }]);
  assert.equal(state.chat.prevCursor, 51, 'arriving forward message keeps oldest cursor');
  assert.equal(state.chat.hasBefore, true);
  assert.equal(state.chat.nextCursor, 101);
  assert.equal(autoMarks.length, 0, 'scrolled-away arrival is not marked read');
});

function chatHistoryApi(allMessages, conversation, queries) {
  return async (method, path) => {
    if (method === 'GET' && path === '/api/chat/conversations') return { conversations: [conversation] };
    if (method === 'GET' && path.includes('/messages?')) {
      queries.push(path);
      const params = new URLSearchParams(path.slice(path.indexOf('?') + 1));
      const limit = Number(params.get('limit'));
      if (params.has('before')) {
        const before = Number(params.get('before'));
        const rows = allMessages.filter((item) => item.seq < before);
        const page = rows.slice(-limit);
        const first = page[0]?.seq ?? before;
        const last = page.at(-1)?.seq ?? before;
        return {
          conversationId: conversation.id,
          messages: page,
          prevCursor: first,
          nextCursor: last,
          hasMore: allMessages.some((item) => item.seq > last),
          hasBefore: rows.length > page.length,
        };
      }
      const after = Number(params.get('after'));
      const rows = allMessages.filter((item) => item.seq > after);
      const page = rows.slice(0, limit);
      const first = page[0]?.seq ?? after;
      const last = page.at(-1)?.seq ?? after;
      return {
        conversationId: conversation.id,
        messages: page,
        prevCursor: first,
        nextCursor: last,
        hasMore: rows.length > page.length,
        hasBefore: page.length > 0 && allMessages.some((item) => item.seq < first),
      };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
}

test('runnable app.js reopen: cached history catches up forward instead of merging the latest page over a gap', async () => {
  const all = Array.from({ length: 70 }, (_, index) => message(index + 1));
  const conversation = {
    id: 'c1',
    kind: 'direct',
    name: null,
    members: [],
    unreadCount: 60,
    mentionCount: 0,
    lastReadSeq: 10,
    lastMessage: { seq: 70 },
  };
  const state = {
    token: 'tok-1',
    view: 'chat',
    tasks: [{}],
    chat: {
      activeId: 'c1',
      conversations: [conversation],
      messages: all.slice(0, 10),
      nextCursor: 10,
      prevCursor: 1,
      hasMore: false,
      hasBefore: false,
      loaded: true,
      drafts: {},
      sendKeys: {},
      sending: {},
      historyEpoch: 1,
      initialRequest: null,
      readPending: null,
      polling: false,
      loading: false,
      loadingOlder: false,
    },
  };
  const queries = [];
  const autoMarks = [];
  const harness = await chatVmHarness({
    state,
    document: {
      hidden: false,
      getElementById: (id) => (id === 'chat-messages' ? { scrollTop: 0, scrollHeight: 100, clientHeight: 100 } : null),
    },
    api: chatHistoryApi(all, conversation, queries),
    maybeAutoMarkChatRead: async (conversationId, options) => {
      autoMarks.push({
        conversationId,
        atBottom: options.atBottom,
        target: chatAutoReadSeq({ messages: state.chat.messages, lastReadSeq: 10, atBottom: options.atBottom }),
      });
    },
  });

  await harness.loadChat();

  assert.equal(queries.length, 1);
  assert.match(queries[0], /[?&]after=10(?=&|$)/, 'reopen catches up from the cached cursor');
  assert.doesNotMatch(queries[0], /[?&]before=/, 'reopen does not fetch the newest page over cached history');
  assert.deepEqual(state.chat.messages.map((item) => item.seq), all.map((item) => item.seq));
  assert.equal(state.chat.nextCursor, 70);
  assert.equal(state.chat.prevCursor, 1);
  assert.deepEqual(autoMarks, [{ conversationId: 'c1', atBottom: true, target: 70 }]);
});

test('runnable app.js reopen: cached history reads every forward page from its cursor', async () => {
  const all = Array.from({ length: 170 }, (_, index) => message(index + 1));
  const conversation = {
    id: 'c1',
    kind: 'direct',
    name: null,
    members: [],
    unreadCount: 160,
    mentionCount: 0,
    lastReadSeq: 10,
    lastMessage: { seq: 170 },
  };
  const state = {
    token: 'tok-1',
    view: 'chat',
    tasks: [{}],
    chat: {
      activeId: 'c1',
      conversations: [conversation],
      messages: all.slice(0, 10),
      nextCursor: 10,
      prevCursor: 1,
      hasMore: false,
      hasBefore: false,
      loaded: true,
      drafts: {},
      sendKeys: {},
      sending: {},
      historyEpoch: 1,
      initialRequest: null,
      readPending: null,
      polling: false,
      loading: false,
      loadingOlder: false,
    },
  };
  const queries = [];
  const autoMarks = [];
  const harness = await chatVmHarness({
    state,
    document: {
      hidden: false,
      getElementById: (id) => (id === 'chat-messages' ? { scrollTop: 0, scrollHeight: 100, clientHeight: 100 } : null),
    },
    api: chatHistoryApi(all, conversation, queries),
    maybeAutoMarkChatRead: async (conversationId, options) => {
      autoMarks.push({
        conversationId,
        atBottom: options.atBottom,
        target: chatAutoReadSeq({ messages: state.chat.messages, lastReadSeq: 10, atBottom: options.atBottom }),
      });
    },
  });

  await harness.loadChat();

  assert.deepEqual(
    queries.map((path) => /[?&]after=(\d+)/.exec(path)?.[1]),
    ['10', '110'],
    'reopen consumes every forward page from the cached cursor',
  );
  assert.deepEqual(state.chat.messages.map((item) => item.seq), all.map((item) => item.seq));
  assert.equal(state.chat.nextCursor, 170);
  assert.deepEqual(autoMarks, [{ conversationId: 'c1', atBottom: true, target: 170 }]);
});

test('runnable app.js send: completion re-enables the current replacement send button after switching away and back', async () => {
  const post = Promise.withResolvers();
  const c1 = { id: 'c1', kind: 'direct', name: null, members: [], unreadCount: 1, mentionCount: 0, lastReadSeq: 0, lastMessage: null };
  const c2 = { id: 'c2', kind: 'direct', name: null, members: [], unreadCount: 0, mentionCount: 0, lastReadSeq: 0, lastMessage: null };
  const state = {
    token: 'tok-1',
    view: 'chat',
    chat: {
      activeId: 'c1',
      conversations: [c1, c2],
      messages: [],
      nextCursor: 0,
      prevCursor: 0,
      hasMore: false,
      hasBefore: false,
      loaded: true,
      drafts: { c1: 'hello' },
      sendKeys: {},
      sending: {},
      historyEpoch: 1,
      initialRequest: null,
      readPending: null,
      loadingOlder: false,
    },
  };
  const textarea = { value: 'hello', dataset: { conversationId: 'c1' } };
  const scroller = { scrollTop: 0, scrollHeight: 100, clientHeight: 100 };
  const oldButton = { dataset: { conversationId: 'c1' }, disabled: false, classList: { toggle() {} } };
  const awayButton = { dataset: { conversationId: 'c2' }, disabled: false, classList: { toggle() {} } };
  const replacementButton = { dataset: { conversationId: 'c1' }, disabled: true, classList: { toggle() {} } };
  let currentSendButton = oldButton;
  const api = async (method, path) => {
    if (method === 'POST' && path.endsWith('/messages')) return post.promise;
    if (method === 'GET' && path === '/api/chat/conversations') return { conversations: [c1, c2] };
    if (method === 'GET' && path.includes('/messages?')) {
      return { messages: [], nextCursor: 0, prevCursor: 0, hasMore: false, hasBefore: false };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const harness = await chatVmHarness({
    state,
    document: {
      hidden: false,
      getElementById: (id) => {
        if (id === 'chat-input') return textarea;
        if (id === 'chat-task-link') return { value: '' };
        if (id === 'chat-messages') return scroller;
        if (id === 'chat-mention-picker') return { hidden: true };
        if (id === 'chat-send') return currentSendButton;
        return null;
      },
    },
    api,
  });

  const pending = harness.sendChatMessage(oldButton);
  assert.equal(oldButton.disabled, true);

  // Switch to c2 while sending, then back to c1: renderChat creates a new
  // send button that is busy because chat.sending.c1 is still set.
  state.chat.activeId = 'c2';
  state.chat.historyEpoch += 1;
  currentSendButton = awayButton;
  state.chat.activeId = 'c1';
  state.chat.historyEpoch += 1;
  currentSendButton = replacementButton;

  post.resolve({ message: { ...message(10), conversationId: 'c1' }, replayed: false });
  await pending;

  assert.equal(state.chat.sending.c1, undefined);
  assert.equal(oldButton.disabled, false);
  assert.equal(replacementButton.disabled, false, 'the current replacement button is re-enabled');
});

test('MVP reduction: disconnected WeChat setup is collapsed behind an admin entry, connected shows status and shared warning directly', async () => {
  const app = await readFile(new URL('public/app.js', repo), 'utf8');
  const panelSlice = app.slice(app.indexOf('function renderWeixinPanel'), app.indexOf('async function connectWeixin'));
  assert.match(panelSlice, /id: 'weixin-config-toggle'/);
  assert.match(panelSlice, /weixin\.configToggle/);
  assert.match(panelSlice, /wx\.configOpen/);
  assert.match(panelSlice, /if \(data\.connected\)/);
  const connectedSlice = panelSlice.slice(panelSlice.indexOf('if (data.connected)'));
  assert.match(panelSlice, /tr\('weixin\.sharedWarning'\)/);
  assert.match(connectedSlice, /weixin\.ownerConfirmed/);
  assert.match(panelSlice, /setupInProgress/);
  assert.match(panelSlice, /if \(!showConfig\)/);
  assert.match(panelSlice, /setupInProgress \? null : toggleConfigButton/, 'expanded setup keeps a collapse toggle outside the QR/PIN flow');
  assert.match(panelSlice, /const showConfig = Boolean\(wx\.configOpen\) \|\| setupInProgress;/, 'error state follows configOpen so its toggle is not a dead control');
  assert.doesNotMatch(panelSlice, /showConfig = Boolean\(wx\.configOpen\) \|\| setupInProgress \|\| data\.state === 'error'/);
  assert.match(app, /wx\.configOpen = false/, 'connect/disconnect/pin reset setup to collapsed');
  // Full setup (select/connect/QR/PIN) is still rendered once opened or while connecting.
  for (const id of ['weixin-conversation-select', 'weixin-connect-btn', 'weixin-qr', 'weixin-pin-input']) {
    assert.ok(panelSlice.includes(`id: '${id}'`), `full setup still renders ${id}`);
  }
  for (const key of ['weixin.configToggle']) {
    assert.notEqual(t('en', key), key);
    assert.notEqual(t('zh', key), key);
  }
});
