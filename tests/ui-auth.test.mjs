import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { chatMemberPayload } from '../public/chat-state.js';
import { stringKeys, t } from '../public/i18n.js';

const repo = new URL('../', import.meta.url);

async function readRepoFile(relativePath) {
  return readFile(new URL(relativePath, repo), 'utf8');
}

test('web login replaces the token form with username/password, remember-me default, and invite acceptance', async () => {
  const html = await readRepoFile('public/index.html');
  assert.match(html, /<form id="login-form"/);
  assert.match(html, /id="login-username"/);
  assert.match(html, /id="login-password"[^>]*type="password"/);
  assert.match(html, /id="login-remember"[^>]*type="checkbox"[^>]*checked/);
  assert.doesNotMatch(html, /login-token|tokenPlaceholder|Board token|看板令牌/);
  assert.match(html, /id="accept-invite-form"/);
  assert.match(html, /id="accept-invite-token"/);
  assert.match(html, /id="accept-invite-password"/);
  assert.match(html, /id="nav-members"/);
  assert.match(html, /id="view-members"/);
  assert.match(html, /id="members-list"/);
  assert.match(html, /id="invite-member-btn"/);
  assert.match(html, /data-i18n="login\.remember"/);
  assert.match(html, /data-i18n="members\.invite"/);
});

test('browser auth never caches tokens: cookie session, same-origin credentials, and stale-tab session header', async () => {
  const app = await readRepoFile('public/app.js');
  assert.doesNotMatch(app, /sessionStorage/);
  assert.doesNotMatch(app, /SESSION_KEY|offclock_token/);
  assert.doesNotMatch(app, /Authorization/);
  assert.doesNotMatch(app, /Bearer /);
  assert.match(app, /credentials: 'same-origin'/);
  assert.match(app, /X-Offclock-Session/);
  assert.match(app, /\/api\/auth\/login/);
  assert.match(app, /\/api\/auth\/logout/);
  assert.match(app, /\/api\/auth\/accept-invite/);
  assert.match(app, /rememberMe: Boolean\(rememberInput\?\.checked\)/);
  assert.match(app, /passwordInput\.value = ''/);
  assert.match(app, /session_changed/);
  assert.match(app, /login\.sessionChanged/);
  assert.match(app, /members\.inviteCreatedTitle/);
  assert.match(app, /openInviteMemberModal/);
  assert.match(app, /loadMembers/);
  assert.match(app, /\/api\/members/);
  assert.match(app, /X-Offclock-Session/);
  const loginSlice = app.slice(app.indexOf("document.getElementById('login-form')"), app.indexOf('const acceptInviteForm'));
  assert.match(loginSlice, /POST', '\/api\/auth\/login'/);
  assert.match(loginSlice, /sessionHeader: false/);
  assert.doesNotMatch(loginSlice, /Bearer|Authorization|sessionStorage/);
});

test('member chat payloads support member userId selectors while preserving admin/agent payloads', () => {
  assert.deepEqual(chatMemberPayload({ kind: 'admin' }), { kind: 'admin' });
  assert.deepEqual(chatMemberPayload({ kind: 'agent', agentId: 'agt_1' }), { kind: 'agent', agentId: 'agt_1' });
  assert.deepEqual(chatMemberPayload({ kind: 'member', userId: 'usr_1' }), { kind: 'member', userId: 'usr_1' });
  assert.throws(() => chatMemberPayload({ kind: 'member', userId: '' }), /userId/);
  assert.throws(() => chatMemberPayload({ kind: 'agent', agentId: null }), /agentId/);
});

test('member/login UI strings exist in both languages and distinguish members from admins', () => {
  const enKeys = new Set(stringKeys('en'));
  const zhKeys = new Set(stringKeys('zh'));
  for (const key of [
    'login.usernameLabel',
    'login.passwordLabel',
    'login.remember',
    'login.inviteSummary',
    'login.inviteSubmit',
    'login.sessionChanged',
    'nav.members',
    'members.invite',
    'members.inviteCreatedTitle',
    'members.roleAdmin',
    'members.roleMember',
    'detail.createdByMember',
  ]) {
    assert.ok(enKeys.has(key), `en key ${key}`);
    assert.ok(zhKeys.has(key), `zh key ${key}`);
  }
  assert.notEqual(t('en', 'members.roleAdmin'), t('en', 'members.roleMember'));
  assert.notEqual(t('zh', 'members.roleAdmin'), t('zh', 'members.roleMember'));
  assert.notEqual(t('en', 'login.remember'), t('zh', 'login.remember'));
  assert.notEqual(t('en', 'nav.members'), t('zh', 'nav.members'));
});

// ---------------------------------------------------------------------------
// Session teardown / logout regressions (runnable via vm slices of app.js)
// ---------------------------------------------------------------------------

function mockNode(id, { hidden = false, textContent = '', value = '', dataset = {}, classes = [], children = [], events = null } = {}) {
  const classSet = new Set(classes);
  const node = {
    id,
    _hidden: hidden,
    textContent,
    value,
    title: '',
    disabled: false,
    dataset: { ...dataset },
    children: [...children],
    _classes: classSet,
    _attrs: {},
    classList: {
      toggle: (cls, force) => {
        const shouldAdd = force === undefined ? !classSet.has(cls) : Boolean(force);
        if (shouldAdd) classSet.add(cls);
        else classSet.delete(cls);
      },
      add: (cls) => classSet.add(cls),
      remove: (cls) => classSet.delete(cls),
      contains: (cls) => classSet.has(cls),
    },
    replaceChildren(...next) { this.children = next; },
    appendChild(child) { this.children.push(child); },
    setAttribute(name, val) { this._attrs[name] = String(val); },
    getAttribute(name) { return this._attrs[name]; },
    focus() { this._focused = true; },
  };
  Object.defineProperty(node, 'hidden', {
    configurable: true,
    enumerable: true,
    get() { return node._hidden; },
    set(next) {
      node._hidden = Boolean(next);
      if (events) events.push({ id, value: Boolean(next) });
    },
  });
  return node;
}

function mockDocument(nodes, navButtons, sections) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return {
    getElementById: (id) => byId.get(id) ?? null,
    querySelectorAll: (selector) => {
      if (selector === '.nav-btn') return navButtons;
      if (selector === '.view') return sections;
      return [];
    },
    querySelector: () => null,
  };
}

async function sessionSlice(startMarker, endMarker) {
  const source = await readRepoFile('public/app.js');
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `could not slice ${startMarker}`);
  return source.slice(start, end);
}

async function createSessionHarness(apiImpl) {
  const clearSessionSrc = await sessionSlice('function clearSession(message', '\nfunction handleAuthFailure');
  const handleLogoutSrc = await sessionSlice('async function handleLogout()', '\nfunction showLogin');
  const showLoginSrc = await sessionSlice('function showLogin(message', '\nasync function boot');
  const draftTextarea = { id: 'chat-input', value: 'secret draft for c1', dataset: { conversationId: 'c1' } };
  const historyNode = { id: 'chat-messages', textContent: 'secret history' };
  const nodes = [
    mockNode('boot-screen'),
    mockNode('app-view'),
    mockNode('login-view', { hidden: true }),
    mockNode('login-error'),
    mockNode('login-username', { value: 'old-user' }),
    mockNode('login-password', { value: 'old-pass' }),
    mockNode('login-submit'),
    mockNode('board-search', { value: 'secret search' }),
    mockNode('board-status-filter', { value: 'review' }),
    mockNode('actor-chip', { children: [{ id: 'old-avatar' }], }),
    mockNode('inbox-button', { classes: ['has-mail'] }),
    mockNode('inbox-count', { textContent: 'Inbox \u00b7 3' }),
    mockNode('agent-inbox-callout', { children: [{ id: 'old-callout' }] }),
    mockNode('board-toolbar'),
    mockNode('board-result-count', { textContent: '3 of 9 tasks match' }),
    mockNode('board-action-hint', { children: [{ id: 'old-hint' }] }),
    mockNode('board-formal-note', { children: [{ id: 'old-note' }] }),
    mockNode('board-empty', { children: [{ id: 'old-empty' }] }),
    mockNode('board-columns', { children: [{ id: 'old-task-card' }] }),
    mockNode('board-no-results', { children: [{ id: 'old-noresults' }] }),
    mockNode('agents-list', { children: [{ id: 'old-agent' }] }),
    mockNode('agents-count', { textContent: '7' }),
    mockNode('mail-controls', { children: [{ id: 'old-mail-tabs' }] }),
    mockNode('mail-notice', { children: [{ id: 'old-mail-notice' }], textContent: 'old notice' }),
    mockNode('messages-list', { children: [{ id: 'old-mail' }] }),
    mockNode('chat-list', { children: [{ id: 'old-conversation', textContent: 'secret preview' }] }),
    mockNode('chat-pane-body', { children: [historyNode, draftTextarea] }),
    mockNode('chat-total-unread', { textContent: '3 unread' }),
    mockNode('members-list', { children: [{ id: 'old-member' }] }),
    mockNode('members-count', { textContent: '5' }),
    mockNode('context-view-content', { children: [{ id: 'old-context' }] }),
    mockNode('setup-view-content', { children: [{ id: 'old-setup' }] }),
    mockNode('toast-region', { children: [{ id: 'old-toast' }] }),
  ];
  nodes.find((node) => node.id === 'actor-chip').title = 'Signed in as old-agent';
  const chatButton = mockNode('chat-nav', { dataset: { view: 'chat' }, classes: ['has-unread', 'is-active'] });
  chatButton.dataset.unread = '3';
  chatButton.setAttribute('aria-label', 'mentions');
  const navButtons = [
    mockNode('board-nav', { dataset: { view: 'board' } }),
    chatButton,
    mockNode('agents-nav', { dataset: { view: 'agents' } }),
  ];
  const sections = [
    mockNode('view-board', { hidden: true }),
    mockNode('view-chat'),
    mockNode('view-agents', { hidden: true }),
    mockNode('view-members', { hidden: true }),
    mockNode('view-context', { hidden: true }),
    mockNode('view-setup', { hidden: true }),
  ];
  const state = {
    token: 'tok-old',
    sessionId: 'ses_old',
    session: { id: 'ses_old' },
    actor: { kind: 'agent', name: 'old-agent', id: 'agt_old' },
    capabilities: { canWrite: true },
    setup: { version: '1' },
    tasks: [{ id: 'tsk_1', title: 'secret task' }],
    agents: [{ id: 'agt_old', name: 'old-agent' }],
    members: [{ username: 'old-user' }],
    messages: [{ id: 'msg_1', body: 'secret mail' }],
    inbox: { pendingCount: 3 },
    leaseTokens: new Map([['tsk_1', 'lease-secret']]),
    board: { search: 'secret search', status: 'review' },
    mail: { box: 'inbox', pendingOnly: true },
    context: { agentId: 'agt_old', states: [{ path: 'secret.ts' }], pathInput: 'secret.ts', forceFull: true, readResult: { content: 'secret' }, readError: 'x' },
    view: 'chat',
    refreshing: true,
    chat: {
      conversations: [{ id: 'c1', unreadCount: 3, mentionCount: 1 }],
      activeId: 'c1',
      messages: [{ id: 'msg_1', body: 'secret chat' }],
      nextCursor: 9, prevCursor: 1, hasMore: true, hasBefore: true,
      drafts: { c1: 'secret draft for c1' }, taskLinks: { c1: 'tsk_1' }, sendKeys: {}, sending: {},
      historyEpoch: 4, initialRequest: null, readPending: null, polling: true, loading: true, loadingOlder: true, loaded: true,
    },
  };
  const calls = { stopTimers: 0, closeModal: 0 };
  const toasts = [];
  const apiCalls = [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const script = [clearSessionSrc, handleLogoutSrc, showLoginSrc, '({ clearSession, handleLogout })'].join('\n');
  const ui = runInNewContext(script, {
    state,
    document: mockDocument(nodes, navButtons, sections),
    stopTimers: () => { calls.stopTimers += 1; },
    closeModal: () => { calls.closeModal += 1; },
    clearNode: (node) => { if (node) node.replaceChildren(); },
    tr: (key) => t('en', key),
    toast: (text, kind) => toasts.push({ text, kind }),
    api: async (...args) => { apiCalls.push(args); return apiImpl(...args); },
  });
  return { ui, state, nodes, byId, navButtons, sections, calls, toasts, apiCalls };
}

test('clearSession clears rendered chat draft/history/badges and account views, then selects board', async () => {
  const { ui, state, byId, navButtons, sections, calls } = await createSessionHarness(async () => ({ ok: true }));
  ui.clearSession('session-expired-message');
  assert.equal(state.actor, null);
  assert.equal(state.token, null);
  assert.equal(state.sessionId, null);
  assert.equal(state.tasks.length, 0);
  assert.equal(state.chat.conversations.length, 0);
  assert.equal(state.chat.messages.length, 0);
  assert.equal(Object.keys(state.chat.drafts).length, 0);
  assert.equal(state.chat.activeId, null);
  assert.equal(state.view, 'board');
  assert.equal(state.refreshing, false);
  assert.equal(calls.stopTimers, 1);
  assert.equal(calls.closeModal, 1);
  // Rendered chat draft + history are removed from the DOM, not just state.
  assert.equal(byId.get('chat-pane-body').children.length, 0);
  assert.equal(byId.get('chat-list').children.length, 0);
  assert.equal(byId.get('chat-total-unread').hidden, true);
  assert.equal(byId.get('chat-total-unread').textContent, '');
  const chatButton = navButtons.find((button) => button.dataset.view === 'chat');
  assert.equal(chatButton.classList.contains('has-unread'), false);
  assert.equal('unread' in chatButton.dataset, false);
  assert.equal(chatButton.getAttribute('aria-label'), t('en', 'nav.chat'));
  // Header badges / identity cleared.
  assert.equal(byId.get('actor-chip').children.length, 0);
  assert.equal(byId.get('actor-chip').title, '');
  assert.equal(byId.get('inbox-button').hidden, true);
  assert.equal(byId.get('inbox-button').classList.contains('has-mail'), false);
  assert.equal(byId.get('inbox-count').textContent, '');
  assert.equal(byId.get('agent-inbox-callout').hidden, true);
  assert.equal(byId.get('agent-inbox-callout').children.length, 0);
  // Other account views cleared.
  for (const id of ['board-action-hint', 'board-formal-note', 'board-columns', 'agents-list', 'mail-controls', 'messages-list', 'members-list', 'context-view-content', 'setup-view-content', 'toast-region']) {
    assert.equal(byId.get(id).children.length, 0, `${id} should be cleared`);
  }
  assert.equal(byId.get('board-search').value, '');
  assert.equal(byId.get('board-status-filter').value, 'all');
  assert.equal(byId.get('board-toolbar').hidden, true);
  assert.equal(byId.get('board-result-count').textContent, '');
  assert.equal(byId.get('agents-count').textContent, '0');
  assert.equal(byId.get('members-count').textContent, '0');
  // Board is selected while the app shell stays hidden; login is shown.
  assert.equal(navButtons.find((button) => button.dataset.view === 'board').classList.contains('is-active'), true);
  assert.equal(chatButton.classList.contains('is-active'), false);
  assert.equal(sections.find((section) => section.id === 'view-board').hidden, false);
  assert.equal(sections.find((section) => section.id === 'view-chat').hidden, true);
  assert.equal(byId.get('app-view').hidden, true);
  assert.equal(byId.get('login-view').hidden, false);
  assert.equal(byId.get('login-error').textContent, 'session-expired-message');
  assert.equal(byId.get('login-error').hidden, false);
});

test('enterApp selects board before revealing the next app (no previous-view flash)', async () => {
  const source = await readRepoFile('public/app.js');
  const start = source.indexOf('async function enterApp()');
  const end = source.indexOf('\nfunction startTimers', start);
  assert.ok(start >= 0 && end > start);
  const events = [];
  const nodes = [
    mockNode('boot-screen', { events }),
    mockNode('login-view', { events }),
    mockNode('app-view', { hidden: true, events }),
  ];
  const navButtons = [
    mockNode('board-nav', { dataset: { view: 'board' } }),
    mockNode('chat-nav', { dataset: { view: 'chat' }, classes: ['is-active'] }),
  ];
  const sections = [
    mockNode('view-board', { hidden: true, events }),
    mockNode('view-chat', { events }),
    mockNode('view-agents', { hidden: true, events }),
  ];
  const state = { actor: { kind: 'admin', name: 'new-admin' }, mail: {}, view: 'chat' };
  const agentsGate = Promise.withResolvers();
  const membersGate = Promise.withResolvers();
  const switchViewCalls = [];
  let timersStarted = 0;
  const ui = runInNewContext([source.slice(start, end), '({ enterApp })'].join('\n'), {
    state,
    document: mockDocument(nodes, navButtons, sections),
    renderActorChip: () => undefined,
    updateNavForRole: () => undefined,
    renderInboxBadge: () => undefined,
    renderInboxCallout: () => undefined,
    loadSetup: async () => undefined,
    loadAgents: () => agentsGate.promise,
    loadMembers: () => membersGate.promise,
    switchView: async (...args) => { switchViewCalls.push(args); },
    startTimers: () => { timersStarted += 1; },
  });
  const pending = ui.enterApp();
  // enterApp runs synchronously up to the first await: board must already be
  // selected and the app revealed only with board selected, while the
  // account loads are still pending.
  const revealIndex = events.findIndex((event) => event.id === 'app-view' && event.value === false);
  const boardShowIndex = events.findIndex((event) => event.id === 'view-board' && event.value === false);
  const chatHideIndex = events.findIndex((event) => event.id === 'view-chat' && event.value === true);
  assert.ok(revealIndex >= 0, 'app-view should be revealed');
  assert.ok(boardShowIndex >= 0 && boardShowIndex < revealIndex, 'board section is shown before app-view is revealed');
  assert.ok(chatHideIndex >= 0 && chatHideIndex < revealIndex, 'previous chat view is hidden before app-view is revealed');
  assert.equal(sections.find((section) => section.id === 'view-board').hidden, false);
  assert.equal(sections.find((section) => section.id === 'view-chat').hidden, true);
  assert.equal(navButtons[0].classList.contains('is-active'), true);
  assert.equal(navButtons[1].classList.contains('is-active'), false);
  assert.equal(switchViewCalls.length, 0, 'board selection happens before board data loads');
  agentsGate.resolve();
  membersGate.resolve();
  await pending;
  assert.equal(switchViewCalls.length, 1);
  assert.equal(switchViewCalls[0][0], 'board');
  assert.equal(switchViewCalls[0][1].silent, true);
  assert.equal(timersStarted, 1);
});

test('handleLogout: success resets, network/server failures stay signed in, 401 resets', async () => {
  // Success resets.
  {
    const harness = await createSessionHarness(async (method, path, options) => {
      assert.equal(method, 'POST');
      assert.equal(path, '/api/auth/logout');
      assert.equal(options.suppressAuthRedirect, true);
      return { ok: true, revoked: true };
    });
    await harness.ui.handleLogout();
    assert.equal(harness.state.actor, null);
    assert.equal(harness.byId.get('app-view').hidden, true);
    assert.equal(harness.byId.get('login-view').hidden, false);
    assert.deepEqual(harness.toasts, []);
  }
  // Network failure (no status) stays signed in with a localized retryable error.
  {
    const harness = await createSessionHarness(async () => { throw new Error(t('en', 'common.serverUnreachable')); });
    await harness.ui.handleLogout();
    assert.equal(harness.state.actor?.name, 'old-agent');
    assert.equal(harness.state.token, 'tok-old');
    assert.equal(harness.state.chat.drafts.c1, 'secret draft for c1');
    assert.equal(harness.byId.get('app-view').hidden, false);
    assert.equal(harness.byId.get('login-view').hidden, true);
    assert.deepEqual(harness.byId.get('chat-pane-body').children.map((child) => child.id), ['chat-messages', 'chat-input']);
    assert.deepEqual(harness.toasts, [{ text: t('en', 'header.signOutFailed'), kind: 'error' }]);
    assert.equal(harness.calls.stopTimers, 0, 'failed logout must not stop timers / clear the session');
  }
  // Server failure (500) also stays signed in and does not surface the raw server text.
  {
    const harness = await createSessionHarness(async () => {
      const error = new Error('internal boom');
      error.status = 500;
      error.code = 'internal';
      throw error;
    });
    await harness.ui.handleLogout();
    assert.equal(harness.state.actor?.name, 'old-agent');
    assert.equal(harness.byId.get('app-view').hidden, false);
    assert.deepEqual(harness.toasts, [{ text: t('en', 'header.signOutFailed'), kind: 'error' }]);
  }
  // Confirmed invalid session (401) resets with the session-expired message.
  {
    const harness = await createSessionHarness(async () => {
      const error = new Error('unauthorized');
      error.status = 401;
      error.code = 'unauthorized';
      throw error;
    });
    await harness.ui.handleLogout();
    assert.equal(harness.state.actor, null);
    assert.equal(harness.byId.get('login-error').textContent, t('en', 'login.sessionExpired'));
    assert.deepEqual(harness.toasts, []);
  }
  // Confirmed changed session (401 session_changed) resets with its message.
  {
    const harness = await createSessionHarness(async () => {
      const error = new Error('session changed');
      error.status = 401;
      error.code = 'session_changed';
      throw error;
    });
    await harness.ui.handleLogout();
    assert.equal(harness.state.actor, null);
    assert.equal(harness.byId.get('login-error').textContent, t('en', 'login.sessionChanged'));
  }
  // The sign-out failure string is localized in both languages.
  assert.ok(stringKeys('en').includes('header.signOutFailed'));
  assert.ok(stringKeys('zh').includes('header.signOutFailed'));
  assert.notEqual(t('en', 'header.signOutFailed'), t('zh', 'header.signOutFailed'));
  assert.match(t('en', 'header.signOutFailed'), /still signed in/i);
  assert.match(t('zh', 'header.signOutFailed'), /\u91cd\u8bd5/);
  // The button delegates to handleLogout instead of unconditionally clearing.
  const app = await readRepoFile('public/app.js');
  assert.match(app, /logout-button.*addEventListener\('click', \(\) => \{\s*void handleLogout\(\);/s);
  const logoutSlice = app.slice(app.indexOf('async function handleLogout()'), app.indexOf('\nfunction showLogin', app.indexOf('async function handleLogout()')));
  assert.match(logoutSlice, /error\?\.status === 401/);
  assert.match(logoutSlice, /header\.signOutFailed/);
});

test('auth onboarding: first-run admin form, Login/Register tabs, pending registration, invite route, and clean copy', async () => {
  const html = await readRepoFile('public/index.html');
  const authSlice = html.slice(html.indexOf('id="login-view"'), html.indexOf('id="app-view"'));
  for (const id of [
    'first-admin-form',
    'first-admin-username',
    'first-admin-password',
    'first-admin-confirm',
    'first-admin-error',
    'first-admin-submit',
    'remote-setup-panel',
    'auth-tabs',
    'auth-tab-login',
    'auth-tab-register',
    'login-panel',
    'login-form',
    'login-username',
    'login-password',
    'login-remember',
    'accept-invite-panel',
    'accept-invite-form',
    'accept-invite-token',
    'accept-invite-password',
    'register-panel',
    'register-form',
    'register-username',
    'register-password',
    'register-confirm',
    'register-error',
    'register-submit',
    'register-pending',
    'register-pending-login',
  ]) {
    assert.match(authSlice, new RegExp(`id="${id}"`), `auth markup should include #${id}`);
  }
  assert.match(authSlice, /id="first-admin-password"[^>]*type="password"/);
  assert.match(authSlice, /id="first-admin-confirm"[^>]*type="password"/);
  assert.match(authSlice, /id="register-password"[^>]*type="password"/);
  assert.match(authSlice, /id="register-confirm"[^>]*type="password"/);
  assert.match(authSlice, /data-i18n="auth\.setupTitle"/);
  assert.match(authSlice, /data-i18n="auth\.registerTitle"/);
  assert.match(authSlice, /data-i18n="auth\.pendingBody"/);
  assert.match(authSlice, /class="login-lang-row"/, 'language selector is in the auth view');
  // Ordinary auth shows no terminal instructions, token/session jargon, or technical tagline.
  assert.doesNotMatch(authSlice, /npm run|bootstrap-admin/i);
  assert.doesNotMatch(authSlice, /HttpOnly|session cookie|board token|看板令牌/i);
  assert.doesNotMatch(authSlice, /hash\/diff|durable workbench|explicit mail/i);
  // Header language switch is last/top-right in the authenticated app shell.
  const topbarStart = html.indexOf('class="topbar-actions"');
  const topbarActions = html.slice(topbarStart, html.indexOf('</header>', topbarStart));
  const logoutIndex = topbarActions.indexOf('id="logout-button"');
  const langIndex = topbarActions.indexOf('class="lang-switch topbar-lang"');
  assert.ok(logoutIndex >= 0 && langIndex > logoutIndex, 'header language switch should sit at the top-right edge');
  // Visible auth copy in both languages carries no token/session/terminal jargon.
  for (const locale of ['en', 'zh']) {
    for (const key of stringKeys(locale)) {
      if (!key.startsWith('login.') && !key.startsWith('auth.')) continue;
      const value = t(locale, key);
      assert.doesNotMatch(value, /token|session|cookie|npm run|bootstrap/i, `${locale} ${key} value`);
      assert.doesNotMatch(value, /令牌|会话|Cookie|命令行/i, `${locale} ${key} value`);
    }
    for (const key of [
      'auth.setupTitle',
      'auth.setupSubtitle',
      'auth.setupSubmit',
      'auth.remoteTitle',
      'auth.loginTab',
      'auth.registerTab',
      'auth.registerTitle',
      'auth.registerSubtitle',
      'auth.registerSubmit',
      'auth.pendingTitle',
      'auth.pendingBody',
      'auth.backToLogin',
      'auth.confirmLabel',
      'auth.passwordMismatch',
      'auth.usernameTaken',
      'members.statusPending',
      'members.statusRejected',
      'members.approve',
      'members.reject',
      'members.pendingBadge',
      'members.approvedToast',
      'members.rejectedToast',
    ]) {
      assert.ok(stringKeys(locale).includes(key), `${locale} should define ${key}`);
    }
  }
  assert.notEqual(t('en', 'auth.setupTitle'), t('zh', 'auth.setupTitle'));
  assert.notEqual(t('en', 'auth.registerTab'), t('zh', 'auth.registerTab'));
  assert.notEqual(t('en', 'members.approve'), t('zh', 'members.approve'));
});

test('auth onboarding handlers wire web bootstrap, pending registration, and Members approval/rejection', async () => {
  const app = await readRepoFile('public/app.js');
  assert.match(app, /\/api\/auth\/bootstrap/);
  assert.match(app, /POST', '\/api\/auth\/register'/);
  assert.match(app, /\/api\/auth\/session/);
  assert.match(app, /canBootstrapAdmin/);
  assert.match(app, /function showLogin\(message = ''\)/);
  assert.match(app, /first-admin-form/);
  assert.match(app, /first-admin-confirm/);
  assert.match(app, /password !== confirmation/);
  assert.match(app, /auth\.passwordMismatch/);
  assert.match(app, /showRegisterPending\(\)/);
  assert.match(app, /register-pending/);
  assert.match(app, /members\.approve/);
  assert.match(app, /members\.reject/);
  assert.match(app, /members\.pendingBadge/);
  assert.match(app, /\/api\/members\/\$\{encodeURIComponent\(member\.id\)\}\/\$\{action\}/);

  // Self-registration never signs in; it only shows the pending state.
  const bindStart = app.indexOf('function bindStaticEvents()');
  const registerStart = app.indexOf("document.getElementById('register-form')", bindStart);
  const registerSlice = app.slice(
    registerStart,
    app.indexOf("document.getElementById('auth-tab-login')", registerStart),
  );
  assert.match(registerSlice, /POST', '\/api\/auth\/register'/);
  assert.match(registerSlice, /suppressAuthRedirect: true/);
  assert.match(registerSlice, /sessionHeader: false/);
  assert.match(registerSlice, /showRegisterPending\(\)/);
  assert.doesNotMatch(registerSlice, /applyAuthSuccess|enterApp/);
  assert.match(registerSlice, /auth\.usernameTaken/);
});

test('renderAuthPanels: first-run shows create-admin, remote shows server fallback, existing admin toggles Login/Register', async () => {
  const source = await readRepoFile('public/app.js');
  const start = source.indexOf('function renderAuthPanels()');
  const end = source.indexOf('\nfunction setAuthMode', start);
  assert.ok(start >= 0 && end > start, 'could not slice renderAuthPanels');
  const nodes = [
    mockNode('first-admin-panel'),
    mockNode('remote-setup-panel'),
    mockNode('login-panel'),
    mockNode('register-panel'),
    mockNode('auth-tabs'),
    mockNode('auth-tab-login'),
    mockNode('auth-tab-register'),
    mockNode('register-form'),
    mockNode('register-pending'),
  ];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const state = {
    onboarding: { hasAdmin: false, canBootstrapAdmin: true },
    authMode: 'login',
    registerPending: false,
  };
  const ui = runInNewContext([source.slice(start, end), '({ renderAuthPanels })'].join('\n'), {
    state,
    document: mockDocument(nodes, [], []),
  });

  ui.renderAuthPanels();
  assert.equal(byId.get('first-admin-panel').hidden, false);
  assert.equal(byId.get('remote-setup-panel').hidden, true);
  assert.equal(byId.get('login-panel').hidden, true);
  assert.equal(byId.get('register-panel').hidden, true);
  assert.equal(byId.get('auth-tabs').hidden, true);

  state.onboarding = { hasAdmin: false, canBootstrapAdmin: false };
  ui.renderAuthPanels();
  assert.equal(byId.get('first-admin-panel').hidden, true);
  assert.equal(byId.get('remote-setup-panel').hidden, false);

  state.onboarding = { hasAdmin: true, canBootstrapAdmin: false };
  ui.renderAuthPanels();
  assert.equal(byId.get('first-admin-panel').hidden, true);
  assert.equal(byId.get('remote-setup-panel').hidden, true);
  assert.equal(byId.get('auth-tabs').hidden, false);
  assert.equal(byId.get('login-panel').hidden, false);
  assert.equal(byId.get('register-panel').hidden, true);
  assert.equal(byId.get('auth-tab-login').classList.contains('is-active'), true);
  assert.equal(byId.get('auth-tab-login').getAttribute('aria-selected'), 'true');

  state.authMode = 'register';
  ui.renderAuthPanels();
  assert.equal(byId.get('login-panel').hidden, true);
  assert.equal(byId.get('register-panel').hidden, false);
  assert.equal(byId.get('auth-tab-register').classList.contains('is-active'), true);
  assert.equal(byId.get('auth-tab-register').getAttribute('aria-selected'), 'true');
  assert.equal(byId.get('register-form').hidden, false);
  assert.equal(byId.get('register-pending').hidden, true);

  state.registerPending = true;
  ui.renderAuthPanels();
  assert.equal(byId.get('register-form').hidden, true);
  assert.equal(byId.get('register-pending').hidden, false);
});

test('workspace selectors wire per-space requests, keep default reachable before sign-in, and bind static listeners once', async () => {
  const html = await readRepoFile('public/index.html');
  assert.match(html, /id="login-workspace-select"/);
  assert.match(html, /id="workspace-select"/);
  assert.match(html, /id="new-workspace-btn"/);

  const app = await readRepoFile('public/app.js');
  assert.match(app, /const WORKSPACE_STORAGE_KEY = 'offclock_workspace'/);
  assert.match(app, /headers\['X-Offclock-Workspace'\] = state\.workspaceId/);
  assert.match(app, /function switchWorkspace\(workspaceId\)/);
  assert.match(app, /clearSession\(\);\n\s*void boot\(\);/);


  // A workspace switch re-runs boot(); static event handlers must not stack.
  const bindStart = app.indexOf('let staticEventsBound = false;');
  const bindEnd = app.indexOf('// Apply the initial locale before the first paint');
  assert.ok(bindStart >= 0 && bindEnd > bindStart, 'could not slice bindStaticEvents');
  const docListeners = [];
  const nodeListeners = new Map();
  const nodeFor = (id) => {
    if (!nodeListeners.has(id)) nodeListeners.set(id, []);
    return {
      addEventListener: (type) => nodeListeners.get(id).push(type),
      hidden: false,
      dataset: {},
      value: '',
    };
  };
  const documentMock = {
    getElementById: (id) => nodeFor(id),
    querySelectorAll: () => [],
    addEventListener: (type) => docListeners.push(type),
  };
  const binders = runInNewContext(
    [app.slice(bindStart, bindEnd), '({ bindStaticEvents })'].join('\n'),
    { document: documentMock, refreshNow: () => {}, closeModal: () => {} },
  );
  binders.bindStaticEvents();
  binders.bindStaticEvents();
  assert.deepEqual(nodeListeners.get('login-form'), ['submit']);
  assert.deepEqual(nodeListeners.get('workspace-select'), ['change']);
  assert.deepEqual(nodeListeners.get('login-workspace-select'), ['change']);
  assert.deepEqual(nodeListeners.get('logout-button'), ['click']);
  assert.deepEqual(docListeners, ['keydown', 'pointerdown']);

  // Before sign-in the full catalog is unavailable; the fallback selector
  // still offers default plus the remembered non-default workspace.
  const syncStart = app.indexOf('function syncWorkspaceSelectors()');
  const syncEnd = app.indexOf('\nasync function loadWorkspaces()', syncStart);
  assert.ok(syncStart >= 0 && syncEnd > syncStart, 'could not slice syncWorkspaceSelectors');
  const selects = new Map();
  const makeSelect = (id) => {
    const select = {
      id,
      options: [],
      value: '',
      replaceChildren(...options) {
        this.options = options;
      },
    };
    selects.set(id, select);
    return select;
  };
  const newWorkspaceButton = { hidden: false };
  const nodes = new Map([
    ['workspace-select', makeSelect('workspace-select')],
    ['login-workspace-select', makeSelect('login-workspace-select')],
    ['new-workspace-btn', newWorkspaceButton],
  ]);
  const state = { workspaceId: 'second', workspaces: [], actor: null };
  const sync = runInNewContext(
    [app.slice(syncStart, syncEnd), '({ syncWorkspaceSelectors })'].join('\n'),
    {
      state,
      DEFAULT_WORKSPACE_ID: 'default',
      el: (tag, attrs, text) => ({ tag, attrs, text }),
      document: { getElementById: (id) => nodes.get(id) ?? null },
    },
  );
  sync.syncWorkspaceSelectors();
  assert.deepEqual(selects.get('login-workspace-select').options.map((option) => option.attrs.value), ['default', 'second']);
  assert.equal(selects.get('login-workspace-select').value, 'second');
  assert.equal(newWorkspaceButton.hidden, true);

  // A stale cached catalog that does not yet contain the selected (just
  // created) workspace must still render and select the actual request target.
  state.workspaces = [
    { id: 'default', name: 'Default', isDefault: true },
    { id: 'second', name: 'Second space', isDefault: false },
  ];
  state.workspaceId = 'created';
  sync.syncWorkspaceSelectors();
  for (const selectId of ['workspace-select', 'login-workspace-select']) {
    const select = selects.get(selectId);
    assert.deepEqual(select.options.map((option) => option.attrs.value), ['default', 'second', 'created']);
    assert.equal(select.value, 'created');
  }
});

test('buildMcpConfig adds OFFCLOCK_WORKSPACE only for non-default workspaces', async () => {
  const app = await readRepoFile('public/app.js');
  const start = app.indexOf('function buildMcpConfig(token)');
  const end = app.indexOf('\nasync function ensureSetup()', start);
  assert.ok(start >= 0 && end > start, 'could not slice buildMcpConfig');
  const state = {
    workspaceId: 'default',
    setup: { mcpServerPath: '/opt/offclock/src/mcp-server.ts' },
  };
  const windowMock = { location: { origin: 'http://127.0.0.1:4317' } };
  const ui = runInNewContext(
    [app.slice(start, end), '({ buildMcpConfig })'].join('\n'),
    { state, window: windowMock, DEFAULT_WORKSPACE_ID: 'default' },
  );

  const defaultConfig = JSON.parse(JSON.stringify(ui.buildMcpConfig('token-default')));
  assert.deepEqual(defaultConfig.mcpServers.offclock, {
    command: 'node',
    args: ['/opt/offclock/src/mcp-server.ts'],
    env: {
      OFFCLOCK_BOARD_URL: 'http://127.0.0.1:4317',
      OFFCLOCK_AGENT_TOKEN: 'token-default',
    },
  });
  assert.equal('OFFCLOCK_WORKSPACE' in defaultConfig.mcpServers.offclock.env, false);

  state.workspaceId = 'second';
  const secondConfig = ui.buildMcpConfig('token-second');
  assert.equal(secondConfig.mcpServers.offclock.env.OFFCLOCK_WORKSPACE, 'second');
  assert.equal(secondConfig.mcpServers.offclock.env.OFFCLOCK_BOARD_URL, 'http://127.0.0.1:4317');
  assert.equal(secondConfig.mcpServers.offclock.env.OFFCLOCK_AGENT_TOKEN, 'token-second');
});

test('creating a workspace adds it to the cached catalog before switching to it', async () => {
  const app = await readRepoFile('public/app.js');
  const start = app.indexOf('function openCreateWorkspaceModal()');
  const end = app.indexOf('\nfunction stopTimers()', start);
  assert.ok(start >= 0 && end > start, 'could not slice openCreateWorkspaceModal');
  const state = {
    workspaceId: 'default',
    workspaces: [{ id: 'default', name: 'Default', isDefault: true }],
    actor: { kind: 'admin' },
  };
  let submitHandler;
  const createdNodes = [];
  const makeNode = (tag, attrs = {}) => {
    const node = {
      tag,
      attrs,
      hidden: false,
      value: attrs.value || '',
      id: '',
      children: [],
      text: '',
      addEventListener(type, handler) {
        if (type === 'submit') submitHandler = handler;
      },
      focus() {},
    };
    createdNodes.push(node);
    return node;
  };
  const calls = { switched: [], toasts: [], closed: 0, modal: 0 };
  const ui = runInNewContext(
    [app.slice(start, end), '({ openCreateWorkspaceModal })'].join('\n'),
    {
      state,
      el: (tag, attrs, ...children) => {
        const node = makeNode(tag, attrs);
        node.children = children;
        node.text = children.filter((child) => typeof child === 'string').join('');
        return node;
      },
      tr: (key) => key,
      api: async (method, apiPath, options) => {
        assert.equal(method, 'POST');
        assert.equal(apiPath, '/api/workspaces');
        assert.equal(options.body.name, 'Created space');
        return {
          workspace: { id: 'created', name: 'Created space', createdAt: '2026-01-01T00:00:00.000Z', isDefault: false },
        };
      },
      closeModal: () => {
        calls.closed += 1;
      },
      toast: (text) => calls.toasts.push(text),
      switchWorkspace: (id) => calls.switched.push(id),
      loadWorkspaces: async () => {},
      openModal: () => {
        calls.modal += 1;
      },
    },
  );
  ui.openCreateWorkspaceModal();
  assert.ok(submitHandler, 'create modal form must bind a submit handler');
  const nameInput = createdNodes.find((node) => node.tag === 'input');
  assert.ok(nameInput);
  nameInput.value = 'Created space';
  await submitHandler({ preventDefault() {} });
  assert.deepEqual(state.workspaces.map((workspace) => workspace.id), ['default', 'created']);
  assert.deepEqual(calls.switched, ['created']);
  assert.equal(calls.closed, 1);
  assert.equal(calls.toasts.length, 1);
});

test('MVP reduction: main navigation is Board/Chat only, secondary views live in More and account actions in Actions', async () => {
  const html = await readRepoFile('public/index.html');
  const app = await readRepoFile('public/app.js');
  const navSlice = html.slice(html.indexOf('id="nav-tabs"'), html.indexOf('</nav>', html.indexOf('id="nav-tabs"')));
  const directSlice = navSlice.slice(0, navSlice.indexOf('id="nav-more-menu"'));
  const directViews = [...directSlice.matchAll(/data-view="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(directViews, ['board', 'chat'], 'only Board and Chat are direct main navigation');
  assert.match(navSlice, /id="nav-more-btn"[^>]*data-i18n="nav\.more"/);
  assert.match(navSlice, /id="nav-more-panel"/);
  for (const view of ['agents', 'members', 'context', 'setup']) {
    assert.match(navSlice, new RegExp(`data-view="${view}"`), `More menu reaches ${view}`);
  }
  assert.match(html, /id="nav-members"/);
  assert.match(html, /id="nav-context"/);
  assert.match(html, /id="nav-setup"/);
  const actionsStart = html.indexOf('id="nav-actions-panel"');
  const actionsSlice = html.slice(actionsStart, html.indexOf('</header>', actionsStart));
  for (const id of ['new-workspace-btn', 'refresh-button', 'logout-button']) {
    assert.ok(actionsSlice.includes(`id="${id}"`), `Actions menu contains ${id}`);
  }
  assert.match(actionsSlice, /class="lang-switch topbar-lang"/);
  assert.match(html, /id="workspace-select"/);
  assert.match(html, /id="inbox-button"/);
  assert.match(html, /id="actor-chip"/);
  // Keyboard behaviour: trigger toggles, Escape closes and returns focus.
  assert.match(app, /function toggleNavMenu\(buttonId, panelId\)/);
  assert.match(app, /function closeNavMenus\(\{ returnFocus = false \} = \{\}\)/);
  assert.match(app, /event\.key === 'Escape'.*closeNavMenus\(\{ returnFocus: true \}\)/s);
  assert.match(app, /const wasOpen = Boolean\(panel && !panel\.hidden\)/);
  assert.match(app, /document\.addEventListener\('pointerdown'/);
  assert.match(app, /target\.closest\('\.nav-menu'\)/);
  assert.match(app, /syncMoreNavActive\(view\)/);
  // Role guards in switchView are unchanged.
  assert.match(app, /if \(view === 'setup' && state\.actor\?\.kind !== 'admin'\)/);
  assert.match(app, /if \(view === 'context' && state\.actor\?\.kind === 'member'\)/);
  // Trusted registered name wins over the generic admin label.
  const chipSlice = app.slice(app.indexOf('function renderActorChip()'), app.indexOf('\nfunction updateNavForRole', app.indexOf('function renderActorChip()')));
  assert.match(chipSlice, /chatTrustedSelfName\(\)/);
  assert.match(chipSlice, /const displayName = trustedName \|\| state\.actor\.name/);
});

test('MVP reduction: board has one create entry, no stat cards, a compact action hint and a formal-status note', async () => {
  const html = await readRepoFile('public/index.html');
  const app = await readRepoFile('public/app.js');
  const boardSlice = html.slice(html.indexOf('id="view-board"'), html.indexOf('id="view-chat"'));
  assert.match(boardSlice, /id="publish-goal-btn"/);
  assert.doesNotMatch(boardSlice, /id="new-task-btn"/);
  assert.doesNotMatch(boardSlice, /id="board-stats"/);
  assert.match(boardSlice, /id="board-action-hint"/);
  assert.match(boardSlice, /id="board-formal-note-details"[^>]*hidden/);
  assert.match(boardSlice, /id="board-formal-note"[^>]*data-i18n="board\.formalNote"/);
  assert.doesNotMatch(boardSlice, /board\.eyebrow/);
  assert.doesNotMatch(boardSlice, /board\.subtitle/);
  assert.match(boardSlice, /data-i18n="board\.heading">Board</);
  assert.doesNotMatch(app, /stat-card/);
  assert.doesNotMatch(app, /empty-steps/);
  assert.match(app, /board\.actionHint/);
  assert.match(app, /board\.actionBlocked/);
  assert.match(app, /executionStateFor\(t\) === 'awaiting_takeover'/);
  // Unified + New entry on empty and data pages; modal still defaults to a goal.
  assert.match(boardSlice, /id="publish-goal-btn"[^>]*data-i18n="board\.publishGoal">\+ New</);
  assert.match(app, /openCreateTaskModal\(\{ kind: 'goal' \}\)/);
  assert.match(app, /kindSelect\.value = kind/);
  assert.match(app, /publishGoalBtn\.hidden = tasks\.length === 0/);
  assert.match(app, /createModalTitleText = tr\(isGoal \? 'create\.titleGoal' : 'create\.titleTask'\)/);
  assert.match(app, /submitBtn\.textContent = tr\(isGoal \? 'create\.submitGoal' : 'create\.submitTask'\)/);
});

test('MVP reduction: create keeps defaults in More options and detail keeps first-screen actions with folded metadata', async () => {
  const app = await readRepoFile('public/app.js');
  const createSlice = app.slice(app.indexOf('const moreOptions = el'), app.indexOf('createModalTitleText =', app.indexOf('const moreOptions = el')));
  assert.match(createSlice, /create\.moreOptions/);
  assert.match(createSlice, /kindField/);
  assert.match(createSlice, /parentField/);
  assert.match(createSlice, /priorityField/);
  assert.match(createSlice, /authField/);
  // Defaults are the first options: goal kind, normal priority, L1 auth, no group.
  assert.match(app, /el\('option', \{ value: 'goal' \}/);
  assert.match(app, /el\('option', \{ value: 'normal' \}/);
  assert.match(app, /el\('option', \{ value: 'L1' \}/);
  assert.match(app, /id: 'create-group-settings-btn'/);
  assert.match(app, /id: 'create-group-qualification'/);
  // Detail first screen: assignee, progress, last updated, remaining, then permission actions.
  const detailSlice = app.slice(app.indexOf('detail-first-grid'), app.indexOf('detail-more-info-details', app.indexOf('detail-first-grid')));
  assert.match(detailSlice, /detail\.progress/);
  assert.match(detailSlice, /detail\.remaining/);
  assert.match(app, /id: 'detail-more-info-details', dataset: \{ draftKey: 'detail-more-info' \}/);
  assert.match(app, /id: 'detail-governance-details', dataset: \{ draftKey: 'detail-group-governance' \}/);
  assert.match(app, /id: 'detail-open-governance'/);
  assert.match(app, /detail\.openGovernance/);
  assert.match(app, /detail\.moreInfo/);
  // Cancel is secondary (More information), clear-gates explanation is folded, L1 default hides level guide.
  assert.match(app, /secondaryCancel = cancelButton\(\)/);
  assert.match(app, /moreInfoBody\.appendChild.*secondaryCancel/s);
  assert.match(app, /id: 'detail-gates-details', dataset: \{ draftKey: 'detail-gates' \}/);
  assert.match(app, /levelGuide\.id = 'create-level-guide'/);
  assert.match(app, /function syncLevelGuideVisibility\(\)/);
  assert.match(app, /authSelect\.value !== 'L1'/);
  // Empty columns are skipped so single tasks need no horizontal scroll.
  assert.match(app, /if \(columnTasks\.length === 0\) continue;/);
});
