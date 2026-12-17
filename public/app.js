import { fetchAllTasks as fetchAllBoardTasks } from '/task-pagination.js';
import {
  CHAT_FORWARD_PAGE_SIZE,
  CHAT_INITIAL_PAGE_SIZE,
  CHAT_OLDER_PAGE_SIZE,
  chatAutoReadSeq,
  chatDraftAfterSend,
  chatIsNearBottom,
  chatMemberPayload,
  chatMentionParts,
  chatMentionPrefix,
  chatPayload,
  chatSendRequestState,
  fetchChatHistoryThrough,
  mergeChatHistory,
} from '/chat-state.js';
import {
  LEGACY_LOCALE_STORAGE_KEY,
  LOCALE_STORAGE_KEY,
  formatDateTime,
  formatDuration as formatDurationForLocale,
  formatRelativeTime,
  htmlLang,
  resolveInitialLocale,
  t as translate,
} from '/i18n.js';

const REFRESH_INTERVAL_MS = 12_000;
const REFRESH_MS = REFRESH_INTERVAL_MS;
const CHAT_POLL_MS = 2_000;
const WEIXIN_POLL_MS = 1_500;
const WORKSPACE_STORAGE_KEY = 'offclock_workspace';
const LEGACY_WORKSPACE_STORAGE_KEY = 'fixerboard_workspace';
const DEFAULT_WORKSPACE_ID = 'default';
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

// Status / priority display labels come from the i18n dictionary (status.*,
// priority.*). The raw status codes stay unchanged everywhere else.
const COLUMNS = [
  { key: 'open', titleKey: 'status.open', statuses: ['open'] },
  { key: 'in_progress', titleKey: 'status.in_progress', statuses: ['in_progress'] },
  { key: 'blocked', titleKey: 'status.blocked', statuses: ['blocked'] },
  { key: 'review', titleKey: 'status.review', statuses: ['review'] },
  { key: 'closed', titleKey: 'board.closedColumn', statuses: ['done', 'cancelled'] },
];

const PRIORITY_WEIGHT = { high: 0, normal: 1, low: 2 };

function readStoredLocale() {
  try {
    return localStorage.getItem(LOCALE_STORAGE_KEY) ?? localStorage.getItem(LEGACY_LOCALE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function browserLanguages() {
  try {
    const languages = navigator.languages;
    if (Array.isArray(languages) && languages.length > 0) return languages;
    return navigator.language ? [navigator.language] : [];
  } catch {
    return [];
  }
}

function readStoredWorkspaceId() {
  try {
    const stored = localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? localStorage.getItem(LEGACY_WORKSPACE_STORAGE_KEY);
    return stored && WORKSPACE_ID_PATTERN.test(stored) ? stored : DEFAULT_WORKSPACE_ID;
  } catch {
    return DEFAULT_WORKSPACE_ID;
  }
}

const state = {
  locale: resolveInitialLocale({ stored: readStoredLocale(), browserLanguages: browserLanguages() }),
  // In-memory session identity for stale chat-response guards. This is the
  // public session id, never the HttpOnly cookie credential, and is never
  // written to storage.
  token: null,
  sessionId: null,
  // Selected board workspace id; absent header (default) is the legacy V1
  // workspace. Persisted in localStorage; every api() call carries it.
  workspaceId: readStoredWorkspaceId(),
  workspaces: [],
  session: null,
  actor: null,
  capabilities: {},
  onboarding: {
    loaded: false,
    hasAdmin: true,
    canBootstrapAdmin: false,
    registrationOpen: true,
  },
  authMode: 'login',
  registerPending: false,
  setup: null,
  tasks: [],
  agents: [],
  members: [],
  messages: [],
  inbox: null,
  view: 'board',
  board: { search: '', status: 'all' },
  mail: { box: null, pendingOnly: false },
  context: {
    agentId: null,
    states: [],
    pathInput: '',
    forceFull: false,
    readResult: null,
    readError: null,
  },
  leaseTokens: new Map(),
  offclock: { active: false, briefing: null, serverTime: null },
  chat: {
    conversations: [],
    activeId: null,
    messages: [],
    nextCursor: 0,
    prevCursor: 0,
    hasMore: false,
    hasBefore: false,
    drafts: {},
    taskLinks: {},
    sendKeys: {},
    sending: {},
    historyEpoch: 0,
    initialRequest: null,
    readPending: null,
    polling: false,
    loading: false,
    loadingOlder: false,
    loaded: false,
  },
  weixin: {
    data: null,
    selectedConversationId: '',
    loading: false,
    polling: false,
    actionPending: false,
    pinDraft: '',
  },
  weixinTimer: null,
  offclockRequest: 0,
  // Mutation sequence separate from GET polling: a late start/end response
  // must not overwrite a newer briefing or state after logout.
  offclockMutationRequest: 0,
  modal: null,
  refreshing: false,
  refreshTimer: null,
};

// ---------------------------------------------------------------------------
// i18n
// ---------------------------------------------------------------------------

// Translate an explicit UI string key. Interpolation params are user data or
// ids and are inserted verbatim — never translated themselves.
function tr(key, params = {}) {
  return translate(state.locale, key, params);
}

function pluralKey(baseKey, count) {
  return count === 1 ? `${baseKey}One` : `${baseKey}Other`;
}

function statusLabel(status) {
  return tr(`status.${status}`);
}

function priorityLabel(priority) {
  return tr(`priority.${priority}`);
}

// Apply dictionary strings to static HTML marked with data-i18n attributes.
function applyStaticStrings() {
  document.title = tr('app.title');
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = tr(node.dataset.i18n);
  }
  for (const node of document.querySelectorAll('[data-i18n-placeholder]')) {
    node.placeholder = tr(node.dataset.i18nPlaceholder);
  }
  for (const node of document.querySelectorAll('[data-i18n-aria-label]')) {
    node.setAttribute('aria-label', tr(node.dataset.i18nAriaLabel));
  }
  for (const node of document.querySelectorAll('[data-i18n-title]')) {
    node.title = tr(node.dataset.i18nTitle);
  }
  for (const node of document.querySelectorAll('[data-i18n-content]')) {
    node.setAttribute('content', tr(node.dataset.i18nContent));
  }
  for (const group of document.querySelectorAll('[data-lang-group]')) {
    group.setAttribute('aria-label', tr('lang.label'));
  }
  const refreshButton = document.getElementById('refresh-button');
  if (refreshButton && !state.refreshing) refreshButton.textContent = `↻ ${tr('refresh.label')}`;
  if (refreshButton) refreshButton.title = tr('refresh.title');
}

function syncLanguageButtons() {
  for (const button of document.querySelectorAll('[data-locale]')) {
    const active = button.dataset.locale === state.locale;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

// Switch the interface language without a page reload: the signed-in session,
// current view, board search/filter, and lease tokens (all held in `state`)
// are preserved; only static strings and the current view re-render.
let pendingActions = 0;

function setLocale(locale) {
  if (pendingActions) return;
  if (locale !== 'zh' && locale !== 'en') return;
  state.locale = locale;
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Storage may be unavailable (private mode, etc.); the choice still
    // applies to this tab session via state.locale.
  }
  document.documentElement.lang = htmlLang(locale);
  applyStaticStrings();
  syncLanguageButtons();
  if (document.getElementById('app-view').hidden) {
    if (typeof renderAuthPanels === 'function') renderAuthPanels();
    return;
  }
  renderActorChip();
  renderInboxBadge();
  renderInboxCallout();
  renderOffclock();
  if (state.view === 'board') renderBoard();
  else if (state.view === 'agents') {
    renderAgents();
    renderMessages();
  } else if (state.view === 'context') renderContext();
  else if (state.view === 'chat') renderChat();
  else if (state.view === 'members') renderMembers();
  else if (state.view === 'setup') renderSetup();
  // Keep dialog nodes intact, including unsaved fields in task details.
}

// ---------------------------------------------------------------------------
// DOM + formatting helpers
// ---------------------------------------------------------------------------

function appendChildren(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) appendChildren(parent, child);
    else if (child instanceof Node) parent.appendChild(child);
    else parent.appendChild(document.createTextNode(String(child)));
  }
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'on') {
      for (const [eventName, handler] of Object.entries(value)) node.addEventListener(eventName, handler);
    } else if (key === 'dataset') {
      for (const [dataKey, dataValue] of Object.entries(value)) {
        if (dataValue !== undefined && dataValue !== null) node.dataset[dataKey] = String(dataValue);
      }
    } else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'multiple' || key === 'hidden' || key === 'required') {
      node[key] = Boolean(value);
    } else if (key === 'value') {
      node.value = value;
    } else if (key in node && !key.startsWith('aria-') && !key.includes('-')) {
      try {
        node[key] = value;
      } catch {
        node.setAttribute(key, String(value));
      }
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  appendChildren(node, children);
  return node;
}

function clearNode(node) {
  if (node) node.replaceChildren();
}

function shortId(id) {
  if (!id) return '';
  return id.length > 15 ? `${id.slice(0, 4)}…${id.slice(-5)}` : id;
}

function relativeTime(isoString) {
  return formatRelativeTime(state.locale, isoString);
}

function fullTime(isoString) {
  return formatDateTime(state.locale, isoString);
}

function initials(name) {
  const parts = String(name || '?').trim().split(/[\s._-]+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function avatarTone(name) {
  let hash = 0;
  for (const ch of String(name || '')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return hash % 5;
}

function avatar(name, large = false) {
  return el('span', {
    class: `avatar avatar-${avatarTone(name)}${large ? ' avatar-large' : ''}`,
    'aria-hidden': 'true',
    text: initials(name),
  });
}

function statusBadge(status) {
  return el('span', { class: `status-badge status-${status}`, text: statusLabel(status) });
}

function kindBadge(kind) {
  return el('span', { class: `badge kind-${kind}`, text: tr(kind === 'goal' ? 'kind.goal' : 'kind.task') });
}

function priorityBadge(priority) {
  return el('span', { class: `badge priority-${priority}`, text: tr('priority.badge', { label: priorityLabel(priority) }) });
}

function pill(text, cls = 'pill-neutral') {
  return el('span', { class: `pill ${cls}`, text });
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number') return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(ms) {
  return formatDurationForLocale(state.locale, ms);
}

function leaseRemaining(task) {
  if (!task.leaseActive || !task.leaseExpiresAt) return null;
  return formatDuration(Date.parse(task.leaseExpiresAt) - Date.now());
}

function taskById(taskId) {
  return state.tasks.find((task) => task.id === taskId) || null;
}

function agentById(agentId) {
  return state.agents.find((agent) => agent.id === agentId) || null;
}

function makeIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function setButtonBusy(button, busy) {
  if (!button) return;
  button.disabled = busy;
  button.classList.toggle('is-busy', busy);
}

async function withBusy(button, fn) {
  setButtonBusy(button, true);
  pendingActions += 1;
  for (const control of document.querySelectorAll('[data-locale]')) control.disabled = true;
  try {
    return await fn();
  } finally {
    pendingActions -= 1;
    for (const control of document.querySelectorAll('[data-locale]')) control.disabled = pendingActions > 0;
    setButtonBusy(button, false);
  }
}

function inlineErrorNode() {
  return el('p', { class: 'form-error', role: 'alert', hidden: true });
}

function setInlineError(node, message) {
  if (!node) return;
  if (message) {
    node.textContent = message;
    node.hidden = false;
  } else {
    node.textContent = '';
    node.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Toast, copy, modal
// ---------------------------------------------------------------------------

function toast(message, type = 'info') {
  const region = document.getElementById('toast-region');
  if (!region) return;
  while (region.children.length >= 3) region.firstElementChild?.remove();
  const node = el('div', { class: `toast toast-${type}`, role: 'status' }, message);
  region.appendChild(node);
  window.setTimeout(() => node.remove(), 4500);
}

async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text);
    toast(successMessage || tr('common.copied'), 'success');
  } catch {
    const helper = el('textarea', { class: 'clipboard-fallback', readonly: true, value: text });
    document.body.appendChild(helper);
    helper.select();
    try {
      if (!document.execCommand('copy')) throw new Error('Copy unavailable');
      toast(successMessage || tr('common.copied'), 'success');
    } catch {
      toast(tr('common.copyFailed'), 'error');
    } finally {
      helper.remove();
    }
  }
}

let lastFocusedElement = null;

function openModal({ title, body, className = '', kind = 'generic', entityId = null, onClose = null }) {
  lastFocusedElement = document.activeElement;
  state.modal = { kind, entityId, onClose };
  const root = document.getElementById('modal-root');
  const panel = document.getElementById('modal-panel');
  const titleNode = document.getElementById('modal-title');
  const bodyNode = document.getElementById('modal-body');
  titleNode.textContent = title;
  panel.className = `modal-panel${className ? ` ${className}` : ''}`;
  clearNode(bodyNode);
  appendChildren(bodyNode, Array.isArray(body) ? body : [body]);
  root.hidden = false;
  document.body.classList.add('modal-open');
  const focusTarget =
    bodyNode.querySelector('input:not([type="hidden"]), textarea, select, button') ||
    document.getElementById('modal-close');
  if (focusTarget) focusTarget.focus({ preventScroll: true });
}

function closeModal() {
  const root = document.getElementById('modal-root');
  if (!root || root.hidden) return;
  const callback = state.modal?.onClose;
  state.modal = null;
  root.hidden = true;
  document.getElementById('modal-panel').className = 'modal-panel';
  clearNode(document.getElementById('modal-body'));
  document.body.classList.remove('modal-open');
  if (typeof callback === 'function') {
    try {
      callback();
    } catch {
      // Ignore close callback failures.
    }
  }
  if (lastFocusedElement && document.contains(lastFocusedElement) && typeof lastFocusedElement.focus === 'function') {
    lastFocusedElement.focus({ preventScroll: true });
  }
  lastFocusedElement = null;
}

function modalIs(kind, entityId) {
  return Boolean(state.modal && state.modal.kind === kind && state.modal.entityId === entityId);
}

// ---------------------------------------------------------------------------
// API + session
// ---------------------------------------------------------------------------

function updateInbox(inbox) {
  if (!inbox || typeof inbox !== 'object') return;
  state.inbox = inbox;
  renderInboxBadge();
  renderInboxCallout();
}

async function api(method, path, options = {}) {
  const {
    body,
    idempotencyKey,
    suppressAuthRedirect = false,
    sessionHeader = true,
    credentials,
    headers: extraHeaders = {},
  } = options;
  const headers = { Accept: 'application/json', ...extraHeaders };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  if (sessionHeader && state.sessionId) headers['X-Offclock-Session'] = state.sessionId;
  if (state.workspaceId && state.workspaceId !== DEFAULT_WORKSPACE_ID) {
    headers['X-Offclock-Workspace'] = state.workspaceId;
  }
  let response;
  try {
    const fetchOptions = {
      method,
      headers,
      credentials: 'same-origin',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    };
    if (credentials === 'omit') fetchOptions.credentials = 'omit';
    response = await fetch(path, fetchOptions);
  } catch {
    throw new Error(tr('common.serverUnreachable'));
  }
  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (data && data.inbox) updateInbox(data.inbox);
  if (!response.ok) {
    const error = new Error(data?.error?.message || tr('common.requestFailed', { status: response.status }));
    error.status = response.status;
    error.code = data?.error?.code;
    error.details = data?.error?.details;
    if (response.status === 401 && !suppressAuthRedirect) handleAuthFailure(error.code);
    throw error;
  }
  return data;
}


// ---------------------------------------------------------------------------
// Workspaces (V2 Step A): one isolated board per workspace id. The selected
// id is sent as X-Offclock-Workspace on every api() call; the default
// workspace sends no header (legacy V1 behaviour). Human accounts, sessions,
// and agent tokens are per workspace, so switching always re-runs the auth
// flow for the newly selected workspace.
// ---------------------------------------------------------------------------

function syncWorkspaceSelectors() {
  let list;
  if (Array.isArray(state.workspaces) && state.workspaces.length > 0) {
    list = [...state.workspaces];
    // A just-created workspace may not be in the cached catalog yet; make
    // sure the selector always shows the workspace the API will target.
    if (!list.some((workspace) => workspace.id === state.workspaceId)) {
      list.push({ id: state.workspaceId, name: state.workspaceId, isDefault: state.workspaceId === DEFAULT_WORKSPACE_ID });
    }
  } else {
    // Before sign-in the catalog is not public; keep the default reachable
    // plus the locally remembered workspace so a stored non-default choice
    // never traps the sign-in screen.
    list = [{ id: DEFAULT_WORKSPACE_ID, name: 'Default', isDefault: true }];
    if (state.workspaceId !== DEFAULT_WORKSPACE_ID) {
      list.push({ id: state.workspaceId, name: state.workspaceId, isDefault: false });
    }
  }
  for (const selectId of ['workspace-select', 'login-workspace-select']) {
    const select = document.getElementById(selectId);
    if (!select) continue;
    select.replaceChildren(...list.map((workspace) => el('option', { value: workspace.id }, workspace.name)));
    select.value = state.workspaceId;
  }
  const newButton = document.getElementById('new-workspace-btn');
  if (newButton) {
    // Workspace creation is a default-workspace admin operation.
    newButton.hidden = !(state.actor?.kind === 'admin' && state.workspaceId === DEFAULT_WORKSPACE_ID);
  }
}

async function loadWorkspaces() {
  try {
    const data = await api('GET', '/api/workspaces', { suppressAuthRedirect: true });
    if (Array.isArray(data.workspaces)) {
      state.workspaces = data.workspaces;
      syncWorkspaceSelectors();
    }
  } catch {
    // Keep the current selection; the selector still shows the active workspace.
    syncWorkspaceSelectors();
  }
}

function switchWorkspace(workspaceId) {
  if (!workspaceId || !WORKSPACE_ID_PATTERN.test(workspaceId) || workspaceId === state.workspaceId) return;
  state.workspaceId = workspaceId;
  try {
    // Always drop the legacy key too, otherwise a stored legacy
    // selection would resurface as the active space after refresh.
    localStorage.removeItem(LEGACY_WORKSPACE_STORAGE_KEY);
    if (workspaceId === DEFAULT_WORKSPACE_ID) localStorage.removeItem(WORKSPACE_STORAGE_KEY);
    else localStorage.setItem(WORKSPACE_STORAGE_KEY, workspaceId);
  } catch {
    // Storage may be unavailable; the choice still applies to this tab session.
  }
  syncWorkspaceSelectors();
  // Per-workspace sessions/human accounts: drop all state and re-run the
  // boot auth flow (session check, then onboarding/login) for the new space.
  clearSession();
  void boot();
}

function openCreateWorkspaceModal() {
  const nameInput = el('input', {
    class: 'input',
    name: 'name',
    type: 'text',
    placeholder: tr('workspace.namePlaceholder'),
    required: true,
    maxlength: '80',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const errorNode = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const form = el('form', { class: 'modal-form' },
    el('label', { class: 'field-label', for: 'new-workspace-name' }, tr('workspace.nameLabel')),
    nameInput,
    errorNode,
    el('div', { class: 'modal-actions' },
      el('button', { type: 'submit', class: 'btn btn-primary' }, tr('workspace.createSubmit')),
    ),
  );
  nameInput.id = 'new-workspace-name';
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorNode.hidden = true;
    try {
      const data = await api('POST', '/api/workspaces', { body: { name: nameInput.value } });
      const created = data.workspace;
      const createdId = created?.id;
      closeModal();
      if (createdId) {
        if (!Array.isArray(state.workspaces)) state.workspaces = [];
        if (!state.workspaces.some((workspace) => workspace.id === createdId)) {
          state.workspaces.push(created);
        }
        toast(tr('workspace.created'));
        switchWorkspace(createdId);
      } else {
        await loadWorkspaces();
      }
    } catch (error) {
      errorNode.textContent = error.message || tr('common.requestFailed', { status: error.status || '' });
      errorNode.hidden = false;
    }
  });
  openModal({ title: tr('workspace.createTitle'), body: form, className: 'modal-narrow', kind: 'workspace-new' });
  nameInput.focus();
}

function stopTimers() {
  if (state.refreshTimer) {
    clearInterval(state.refreshTimer);
    state.refreshTimer = null;
  }
  if (state.chatTimer) {
    clearInterval(state.chatTimer);
    state.chatTimer = null;
  }
  if (state.weixinTimer) {
    clearInterval(state.weixinTimer);
    state.weixinTimer = null;
  }
}

function clearSession(message = '') {
  stopTimers();
  closeModal();
  state.token = null;
  state.sessionId = null;
  state.session = null;
  state.actor = null;
  state.capabilities = {};
  state.setup = null;
  state.tasks = [];
  state.agents = [];
  state.members = [];
  state.messages = [];
  state.inbox = null;
  state.leaseTokens = new Map();
  state.offclock = { active: false, briefing: null, serverTime: null };
  state.weixin = {
    data: null,
    selectedConversationId: '',
    loading: false,
    polling: false,
    actionPending: false,
    pinDraft: '',
  };
  state.weixinTimer = null;
  state.offclockRequest += 1;
  state.offclockMutationRequest += 1;
  state.board = { search: '', status: 'all' };
  state.mail = { box: null, pendingOnly: false };
  state.context = {
    agentId: null,
    states: [],
    pathInput: '',
    forceFull: false,
    readResult: null,
    readError: null,
  };
  state.view = 'board';
  state.chat = {
    conversations: [],
    activeId: null,
    messages: [],
    nextCursor: 0,
    prevCursor: 0,
    hasMore: false,
    hasBefore: false,
    drafts: {},
    taskLinks: {},
    sendKeys: {},
    sending: {},
    historyEpoch: 0,
    initialRequest: null,
    readPending: null,
    polling: false,
    loading: false,
    loadingOlder: false,
    loaded: false,
  };
  state.refreshing = false;
  state.authMode = 'login';
  state.registerPending = false;
  // Clear every rendered account view in the DOM, not just `state`: the
  // previous account's chat draft/history/badges and other views must not
  // remain rendered (or flash) for the next account. Clearing
  // chat-pane-body removes the draft composer and rendered history;
  // chat-list removes conversation previews and unread badges.
  const searchInput = document.getElementById('board-search');
  if (searchInput) searchInput.value = '';
  const statusFilter = document.getElementById('board-status-filter');
  if (statusFilter) statusFilter.value = 'all';
  const actorChip = document.getElementById('actor-chip');
  if (actorChip) {
    clearNode(actorChip);
    actorChip.title = '';
  }
  const inboxButton = document.getElementById('inbox-button');
  if (inboxButton) {
    inboxButton.hidden = true;
    inboxButton.classList.remove('has-mail');
  }
  const inboxCount = document.getElementById('inbox-count');
  if (inboxCount) inboxCount.textContent = '';
  const inboxCallout = document.getElementById('agent-inbox-callout');
  if (inboxCallout) {
    inboxCallout.hidden = true;
    clearNode(inboxCallout);
  }
  const boardToolbar = document.getElementById('board-toolbar');
  if (boardToolbar) boardToolbar.hidden = true;
  const boardResultCount = document.getElementById('board-result-count');
  if (boardResultCount) boardResultCount.textContent = '';
  for (const id of ['board-empty', 'board-columns', 'board-no-results', 'mail-notice']) {
    const node = document.getElementById(id);
    if (node) node.hidden = true;
  }
  for (const id of [
    'board-stats',
    'board-empty',
    'board-columns',
    'board-no-results',
    'agents-list',
    'agents-count',
    'mail-controls',
    'messages-list',
    'chat-list',
    'chat-pane-body',
    'weixin-panel',
    'members-list',
    'members-count',
    'context-view-content',
    'setup-view-content',
    'toast-region',
  ]) {
    clearNode(document.getElementById(id));
  }
  const resetCount = (id) => {
    const node = document.getElementById(id);
    if (node) node.textContent = '0';
  };
  resetCount('agents-count');
  resetCount('members-count');
  const membersPendingCount = document.getElementById('members-pending-count');
  if (membersPendingCount) {
    membersPendingCount.hidden = true;
    membersPendingCount.textContent = '';
  }
  const chatTotalUnread = document.getElementById('chat-total-unread');
  if (chatTotalUnread) {
    chatTotalUnread.hidden = true;
    chatTotalUnread.textContent = '';
  }
  const weixinPanel = document.getElementById('weixin-panel');
  if (weixinPanel) {
    weixinPanel.hidden = true;
    weixinPanel.dataset.weixinSignature = '';
  }
  // Select the board view (nav + sections) while the app shell is hidden,
  // so the next account is never revealed on the previous account's view.
  for (const button of document.querySelectorAll('.nav-btn')) {
    button.classList.toggle('is-active', button.dataset.view === 'board');
    if (button.dataset.view === 'chat') {
      button.classList.remove('has-unread');
      delete button.dataset.unread;
      button.setAttribute('aria-label', tr('nav.chat'));
    }
  }
  for (const section of document.querySelectorAll('.view')) {
    section.hidden = section.id !== 'view-board';
  }
  renderOffclock();
  if (typeof syncWorkspaceSelectors === 'function') syncWorkspaceSelectors();
  showLogin(message);
}

function handleAuthFailure(code = '') {
  if (!state.actor) return;
  clearSession(tr(code === 'session_changed' ? 'login.sessionChanged' : 'login.sessionExpired'));
}

async function handleLogout() {
  try {
    await api('POST', '/api/auth/logout', { suppressAuthRedirect: true });
  } catch (error) {
    if (error?.status === 401) {
      // The server confirmed this session is invalid/changed, so the local
      // session cannot be used: reset to the login view.
      clearSession(tr(error.code === 'session_changed' ? 'login.sessionChanged' : 'login.sessionExpired'));
      return;
    }
    // Network/server failure: stay signed in (session, timers, and rendered
    // views are untouched) so the user can retry sign-out.
    toast(tr('header.signOutFailed'), 'error');
    return;
  }
  clearSession();
}

function showLogin(message = '') {
  const bootEl = document.getElementById('boot-screen');
  const app = document.getElementById('app-view');
  const login = document.getElementById('login-view');
  if (bootEl) bootEl.hidden = true;
  if (app) app.hidden = true;
  if (login) login.hidden = false;
  state.authMode = 'login';
  state.registerPending = false;
  const errorNode = document.getElementById('login-error');
  if (errorNode) {
    if (message) {
      errorNode.textContent = message;
      errorNode.hidden = false;
    } else {
      errorNode.textContent = '';
      errorNode.hidden = true;
    }
  }
  const usernameInput = document.getElementById('login-username');
  if (usernameInput) usernameInput.value = '';
  const passwordInput = document.getElementById('login-password');
  if (passwordInput) passwordInput.value = '';
  const submit = document.getElementById('login-submit');
  if (submit) submit.disabled = false;
  for (const id of ['first-admin-username', 'first-admin-password', 'first-admin-confirm', 'register-username', 'register-password', 'register-confirm']) {
    const input = document.getElementById(id);
    if (input) input.value = '';
  }
  for (const id of ['first-admin-error', 'register-error']) {
    const node = document.getElementById(id);
    if (node) {
      node.textContent = '';
      node.hidden = true;
    }
  }
  const firstSubmit = document.getElementById('first-admin-submit');
  if (firstSubmit) firstSubmit.disabled = false;
  const registerSubmit = document.getElementById('register-submit');
  if (registerSubmit) registerSubmit.disabled = false;
  renderAuthPanels();
  if (typeof syncWorkspaceSelectors === 'function') syncWorkspaceSelectors();
  const onboarding = state.onboarding || {};
  const hasAdmin = onboarding.hasAdmin !== false;
  const firstAdminVisible = !hasAdmin && onboarding.canBootstrapAdmin !== false;
  const firstUsername = document.getElementById('first-admin-username');
  if (firstAdminVisible && firstUsername) firstUsername.focus();
  else if (hasAdmin && usernameInput) usernameInput.focus();
}

// Auth view state: first-run admin setup, remote setup fallback, or the
// existing-admin Sign in / Register tabs. Kept here so the showLogin slice is
// self-contained for session teardown tests.
function renderAuthPanels() {
  const onboarding = state.onboarding || {};
  const hasAdmin = onboarding.hasAdmin !== false;
  const canBootstrap = onboarding.canBootstrapAdmin !== false;
  const mode = state.authMode === 'register' ? 'register' : 'login';
  const show = (id, visible) => {
    const node = document.getElementById(id);
    if (node) node.hidden = !visible;
  };
  const tabs = document.getElementById('auth-tabs');
  if (tabs) tabs.hidden = !hasAdmin;
  show('first-admin-panel', !hasAdmin && canBootstrap);
  show('remote-setup-panel', !hasAdmin && !canBootstrap);
  show('login-panel', hasAdmin && mode === 'login');
  show('register-panel', hasAdmin && mode === 'register');
  const loginTab = document.getElementById('auth-tab-login');
  if (loginTab) {
    loginTab.classList.toggle('is-active', mode === 'login');
    loginTab.setAttribute('aria-selected', mode === 'login' ? 'true' : 'false');
  }
  const registerTab = document.getElementById('auth-tab-register');
  if (registerTab) {
    registerTab.classList.toggle('is-active', mode === 'register');
    registerTab.setAttribute('aria-selected', mode === 'register' ? 'true' : 'false');
  }
  const registerForm = document.getElementById('register-form');
  if (registerForm) registerForm.hidden = hasAdmin && mode === 'register' && Boolean(state.registerPending);
  const pending = document.getElementById('register-pending');
  if (pending) pending.hidden = !(hasAdmin && mode === 'register' && Boolean(state.registerPending));
}

function setAuthMode(mode) {
  if (mode !== 'login' && mode !== 'register') return;
  state.authMode = mode;
  if (mode === 'login') state.registerPending = false;
  renderAuthPanels();
  const target = document.getElementById(mode === 'register' ? 'register-username' : 'login-username');
  if (target) target.focus();
}

function showRegisterPending() {
  state.registerPending = true;
  renderAuthPanels();
  const button = document.getElementById('register-pending-login');
  if (button) button.focus();
}

async function loadOnboardingState() {
  const data = await api('GET', '/api/auth/session', {
    suppressAuthRedirect: true,
    sessionHeader: false,
    credentials: 'omit',
  });
  state.onboarding = {
    loaded: true,
    hasAdmin: Boolean(data.hasAdmin),
    canBootstrapAdmin: Boolean(data.canBootstrapAdmin),
    registrationOpen: Boolean(data.registrationOpen),
  };
  return state.onboarding;
}

async function boot() {
  bindStaticEvents();
  try {
    const data = await api('GET', '/api/me', { suppressAuthRedirect: true, sessionHeader: false });
    state.actor = data.actor;
    state.capabilities = data.capabilities || {};
    state.session = data.session || null;
    state.sessionId = data.session?.id || null;
    state.token = state.sessionId;
    state.onboarding = { loaded: true, hasAdmin: true, canBootstrapAdmin: false, registrationOpen: true };
    if (data.inbox) state.inbox = data.inbox;
    await enterApp();
    return;
  } catch {
    state.token = null;
    state.sessionId = null;
    state.session = null;
    state.actor = null;
  }
  try {
    await loadOnboardingState();
  } catch {
    state.onboarding = { loaded: true, hasAdmin: true, canBootstrapAdmin: false, registrationOpen: false };
  }
  showLogin();
}

async function enterApp() {
  // Select the board view before revealing the app shell, so the previous
  // account's rendered view never flashes for the next account while the
  // board data is still loading.
  state.view = 'board';
  for (const button of document.querySelectorAll('.nav-btn')) {
    button.classList.toggle('is-active', button.dataset.view === 'board');
  }
  for (const section of document.querySelectorAll('.view')) {
    section.hidden = section.id !== 'view-board';
  }
  document.getElementById('boot-screen').hidden = true;
  document.getElementById('login-view').hidden = true;
  document.getElementById('app-view').hidden = false;
  state.mail.box = state.actor.kind === 'admin' ? 'all' : 'inbox';
  renderActorChip();
  if (typeof syncWorkspaceSelectors === 'function') syncWorkspaceSelectors();
  if (typeof loadWorkspaces === 'function') void loadWorkspaces();
  updateNavForRole();
  renderOffclock();
  renderInboxBadge();
  renderInboxCallout();
  if (state.actor.kind === 'admin') loadSetup({ silent: true });
  await Promise.all([loadAgents({ silent: true }), loadMembers({ silent: true })]);
  await switchView('board', { silent: true });
  startTimers();
}

function startTimers() {
  stopTimers();
  state.refreshTimer = setInterval(async () => {
    if (document.hidden || state.refreshing) return;
    const modalOpen = !document.getElementById('modal-root').hidden;
    if (modalOpen) return;
    state.refreshing = true;
    try {
      if (state.actor?.kind === 'agent') {
        await api('GET', '/api/me');
      }
      if (state.view === 'board') {
        await loadTasks({ silent: true });
        if (state.actor?.kind === 'admin') await loadOffclock({ silent: true });
      } else if (state.view === 'agents') {
        await loadAgents({ silent: true });
        await loadMessages({ silent: true });
      } else if (state.view === 'members') {
        await loadMembers({ silent: true });
      } else if (state.view === 'setup' && state.actor?.kind === 'admin') {
        await loadSetup({ silent: true });
      }
    } catch {
      // Timers stay quiet; user-triggered actions surface errors.
    } finally {
      state.refreshing = false;
    }
  }, REFRESH_INTERVAL_MS);
  state.chatTimer = setInterval(async () => {
    if (document.hidden || state.chat.polling || !state.actor) return;
    try {
      await pollChat();
    } catch {
      // Chat polling stays quiet; explicit actions surface errors.
    }
  }, CHAT_POLL_MS);
  state.weixinTimer = setInterval(async () => {
    if (document.hidden || !state.actor || state.actor.kind !== 'admin' || state.view !== 'chat') return;
    if (state.weixin.polling) return;
    try {
      await loadWeixinStatus({ silent: true });
    } catch {
      // WeChat bridge polling stays quiet; explicit actions surface errors.
    }
  }, WEIXIN_POLL_MS);
}

function renderActorChip() {
  const chip = document.getElementById('actor-chip');
  clearNode(chip);
  if (!state.actor) return;
  const isAdmin = state.actor.kind === 'admin';
  const isMember = state.actor.kind === 'member';
  const label = isAdmin ? tr('actor.boardOwner') : (isMember ? tr('actor.member') : (state.actor.role || tr('actor.agent')));
  chip.append(
    avatar(state.actor.name),
    el('span', { text: isAdmin ? tr('actor.admin') : state.actor.name }),
    el('small', { text: label }),
  );
  chip.title = isAdmin
    ? tr('actor.adminTitle')
    : (isMember ? tr('actor.memberTitle', { name: state.actor.name }) : tr('actor.agentTitle', { name: state.actor.name }));
}

function updateNavForRole() {
  const isAdmin = state.actor?.kind === 'admin';
  const isMember = state.actor?.kind === 'member';
  const setupBtn = document.getElementById('nav-setup');
  if (setupBtn) setupBtn.hidden = !isAdmin;
  const registerBtn = document.getElementById('register-agent-btn');
  if (registerBtn) registerBtn.hidden = !isAdmin;
  const inviteMemberBtn = document.getElementById('invite-member-btn');
  if (inviteMemberBtn) inviteMemberBtn.hidden = !isAdmin;
  const contextBtn = document.getElementById('nav-context');
  if (contextBtn) contextBtn.hidden = isMember;
  const offclockStart = document.getElementById('offclock-start-btn');
  if (offclockStart && !isAdmin) offclockStart.hidden = true;
}

function renderInboxBadge() {
  const button = document.getElementById('inbox-button');
  if (!button) return;
  if (state.actor?.kind !== 'agent') {
    button.hidden = true;
    return;
  }
  button.hidden = false;
  const count = state.inbox?.pendingCount ?? 0;
  document.getElementById('inbox-count').textContent = count > 0 ? `${tr('inbox.label')} · ${count}` : tr('inbox.label');
  button.classList.toggle('has-mail', count > 0);
  button.setAttribute('aria-label', count > 0 ? tr('inbox.openPending', { count }) : tr('inbox.open'));
}

function renderInboxCallout() {
  const callout = document.getElementById('agent-inbox-callout');
  if (!callout) return;
  if (state.actor?.kind !== 'agent' || !(state.inbox?.pendingCount > 0)) {
    callout.hidden = true;
    clearNode(callout);
    return;
  }
  const count = state.inbox.pendingCount;
  clearNode(callout);
  callout.hidden = false;
  callout.append(
    el('span', {}, el('strong', { text: tr(pluralKey('mail.inboxCallout', count), { count }) })),
    el('div', { class: 'callout-actions' }, el('button', {
      type: 'button',
      class: 'btn btn-secondary btn-small',
      on: {
        click: () => {
          state.mail.box = 'inbox';
          state.mail.pendingOnly = false;
          switchView('agents');
        },
      },
    }, tr('mail.openInbox'))),
  );
}

// ---------------------------------------------------------------------------
// Navigation + refresh
// ---------------------------------------------------------------------------

async function switchView(view, { silent = false } = {}) {
  if (view === 'setup' && state.actor?.kind !== 'admin') view = 'board';
  if (view === 'context' && state.actor?.kind === 'member') view = 'board';
  state.view = view;
  for (const button of document.querySelectorAll('.nav-btn')) {
    button.classList.toggle('is-active', button.dataset.view === view);
  }
  for (const section of document.querySelectorAll('.view')) {
    section.hidden = section.id !== `view-${view}`;
  }
  if (view === 'board') {
    if (state.actor?.kind === 'admin') {
      await Promise.all([loadTasks({ silent }), loadOffclock({ silent })]);
    } else {
      await loadTasks({ silent });
    }
  } else if (view === 'chat') {
    await loadChat({ silent });
    if (state.actor?.kind === 'admin') {
      try {
        await loadWeixinStatus({ silent: true });
      } catch {
        // The bridge panel stays hidden/unchanged; chat remains usable.
      }
    }
  } else if (view === 'agents') {
    await Promise.all([loadAgents({ silent }), loadMessages({ silent })]);
  } else if (view === 'members') {
    await loadMembers({ silent });
  } else if (view === 'context') {
    await loadContext({ silent });
  } else if (view === 'setup') {
    await loadSetup({ silent });
  }
}

async function refreshNow() {
  const button = document.getElementById('refresh-button');
  if (state.refreshing) return;
  button.textContent = tr('refresh.refreshing');
  button.disabled = true;
  state.refreshing = true;
  try {
    if (state.actor?.kind === 'agent') await api('GET', '/api/me');
    if (state.actor?.kind === 'admin' && !state.setup) await loadSetup({ silent: true });
    await switchView(state.view, { silent: false });
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    state.refreshing = false;
    button.disabled = false;
    button.textContent = `↻ ${tr('refresh.label')}`;
  }
}

// ---------------------------------------------------------------------------
// Chat (member-only direct/group; polling preserves drafts and scroll)
// ---------------------------------------------------------------------------

function chatMemberKey(member) {
  if (!member) return '';
  if (member.kind === 'admin') return 'admin';
  if (member.kind === 'member') return `member:${member.userId ?? member.name}`;
  return member.agentId ?? member.name;
}

function chatSelfKey() {
  if (!state.actor) return '';
  if (state.actor.kind === 'admin') return 'admin';
  if (state.actor.kind === 'member') return `member:${state.actor.userId ?? state.actor.name}`;
  return state.actor.id ?? state.actor.name;
}

function chatIsSelf(member) {
  return chatMemberKey(member) === chatSelfKey();
}

function chatOtherMember(conversation) {
  if (!conversation) return null;
  return conversation.members.find((member) => !chatIsSelf(member)) || null;
}

function chatTitleFor(conversation) {
  if (!conversation) return '';
  if (conversation.kind === 'group') return conversation.name || '';
  const other = chatOtherMember(conversation);
  return other ? other.name : '';
}

function chatTotalUnread() {
  return state.chat.conversations.reduce((sum, conversation) => sum + (conversation.unreadCount || 0), 0);
}

function renderChatBadge() {
  const button = document.querySelector('.nav-btn[data-view="chat"]');
  const total = chatTotalUnread();
  const mentions = state.chat.conversations.reduce((sum, conversation) => sum + (conversation.mentionCount || 0), 0);
  if (button) {
    button.classList.toggle('has-unread', total > 0);
    if (total > 0) button.dataset.unread = String(total);
    else delete button.dataset.unread;
    button.setAttribute('aria-label', mentions > 0 ? tr('chat.mentionsOther', { count: mentions }) : tr('nav.chat'));
  }
  const pillNode = document.getElementById('chat-total-unread');
  if (pillNode) {
    if (total > 0) {
      pillNode.hidden = false;
      pillNode.textContent = tr(pluralKey('chat.unread', total), { count: total });
    } else {
      pillNode.hidden = true;
      pillNode.textContent = '';
    }
  }
}

function isChatCurrent(chat, token) {
  return state.chat === chat && state.token === token;
}

function resetChatHistory(chat) {
  chat.messages = [];
  chat.nextCursor = 0;
  chat.prevCursor = 0;
  chat.hasMore = false;
  chat.hasBefore = false;
  chat.loaded = false;
  chat.loadingOlder = false;
  chat.initialRequest = null;
  chat.historyEpoch = (Number(chat.historyEpoch) || 0) + 1;
}

function syncChatMarkReadButton() {
  const button = document.getElementById('chat-mark-read');
  if (!button) return;
  const conversation = chatActiveConversation();
  button.hidden = !(conversation && conversation.unreadCount > 0);
}

async function loadChat({ silent = false } = {}) {
  const chat = state.chat;
  const token = state.token;
  try {
    chat.loading = true;
    const data = await api('GET', '/api/chat/conversations');
    if (!isChatCurrent(chat, token)) return;
    chat.conversations = data.conversations || [];
    chat.loaded = true;
    let activeChanged = false;
    if (!chat.activeId && chat.conversations.length > 0) {
      chat.activeId = chat.conversations[0].id;
      activeChanged = true;
    }
    if (chat.activeId && !chat.conversations.some((item) => item.id === chat.activeId)) {
      chat.activeId = chat.conversations[0]?.id || null;
      activeChanged = true;
    }
    if (activeChanged) resetChatHistory(chat);
    if (!state.tasks || state.tasks.length === 0) {
      try {
        await loadTasks({ silent: true });
      } catch {
        // Task linking is optional; chat works without the task list.
      }
      if (!isChatCurrent(chat, token)) return;
    }
    if (chat.activeId) {
      await loadChatHistory(chat.activeId, { initial: true });
      if (!isChatCurrent(chat, token)) return;
    }
    if (state.view === 'chat') {
      renderChat();
      const scroller = document.getElementById('chat-messages');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
      if (chat.activeId) await maybeAutoMarkChatRead(chat.activeId, { atBottom: true, chat, token });
    } else {
      renderChatBadge();
    }
  } catch (error) {
    if (!isChatCurrent(chat, token)) return;
    if (!silent) toast(error.message, 'error');
    if (state.view === 'chat') renderChat();
  } finally {
    chat.loading = false;
  }
}

async function loadChatHistory(conversationId, { initial = false } = {}) {
  const chat = state.chat;
  const token = state.token;
  const epoch = chat.historyEpoch;
  const cached = initial
    && Array.isArray(chat.messages)
    && chat.messages.length > 0
    && Number(chat.nextCursor) > 0;
  const cursor = initial && !cached ? 0 : Number(chat.nextCursor) || 0;
  const request = initial ? { conversationId, epoch } : null;
  const isCurrent = () => isChatCurrent(chat, token)
    && chat.activeId === conversationId
    && chat.historyEpoch === epoch
    && (!request || chat.initialRequest === request);
  if (request) chat.initialRequest = request;
  try {
    if (initial && !cached) {
      const page = await api(
        'GET',
        `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages?before=${Number.MAX_SAFE_INTEGER}&limit=${CHAT_INITIAL_PAGE_SIZE}`,
      );
      if (!isCurrent()) return { applied: false, incoming: [] };
      const incoming = Array.isArray(page.messages) ? page.messages : [];
      mergeChatHistory(chat, page, 'initial');
      return { applied: true, incoming };
    }
    if (!initial && chat.nextCursor !== cursor) return { applied: false, incoming: [] };
    if (cached) {
      // Reopening a conversation with cached history catches up forward from
      // its populated cursor, reading every forward page instead of merging
      // the latest page over an unseen gap.
      const fetched = await fetchChatHistoryThrough(
        async (afterCursor, limit) => {
          if (!isCurrent()) return { messages: [], nextCursor: afterCursor, hasMore: false };
          return api(
            'GET',
            `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages?after=${afterCursor}&limit=${limit}`,
          );
        },
        { afterSeq: cursor, limit: CHAT_FORWARD_PAGE_SIZE },
      );
      if (!isCurrent()) return { applied: false, incoming: [] };
      mergeChatHistory(chat, {
        messages: fetched.messages,
        nextCursor: fetched.nextCursor,
        hasMore: fetched.hasMore,
      }, 'forward');
      return { applied: true, incoming: fetched.messages };
    }
    const page = await api(
      'GET',
      `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages?after=${cursor}&limit=${CHAT_FORWARD_PAGE_SIZE}`,
    );
    if (!isCurrent()) return { applied: false, incoming: [] };
    if (!initial && chat.nextCursor !== cursor) return { applied: false, incoming: [] };
    const incoming = Array.isArray(page.messages) ? page.messages : [];
    mergeChatHistory(chat, page, 'forward');
    return { applied: true, incoming };
  } finally {
    if (request && chat.initialRequest === request) chat.initialRequest = null;
  }
}

async function loadOlderChatMessages() {
  const chat = state.chat;
  const token = state.token;
  const conversationId = chat.activeId;
  if (!conversationId || chat.loadingOlder) return;
  const epoch = chat.historyEpoch;
  const before = chat.prevCursor;
  chat.loadingOlder = true;
  try {
    const page = await api(
      'GET',
      `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages?before=${before}&limit=${CHAT_OLDER_PAGE_SIZE}`,
    );
    if (!isChatCurrent(chat, token) || chat.activeId !== conversationId || chat.historyEpoch !== epoch) return;
    mergeChatHistory(chat, page, 'older');
    if (state.view !== 'chat' || chat.activeId !== conversationId) return;
    renderChatMessages({ keepScroll: true });
    const scroller = document.getElementById('chat-messages');
    if (scroller && chatIsNearBottom({ scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight })) {
      await maybeAutoMarkChatRead(conversationId, { atBottom: true, chat, token });
    }
  } catch (error) {
    if (isChatCurrent(chat, token) && chat.activeId === conversationId) toast(error.message, 'error');
  } finally {
    chat.loadingOlder = false;
  }
}

async function markChatRead(conversationId, seq, { chat = state.chat, token = state.token, silent = true } = {}) {
  try {
    const result = await api('POST', `/api/chat/conversations/${encodeURIComponent(conversationId)}/read`, {
      body: { seq },
    });
    if (!isChatCurrent(chat, token)) return null;
    const conversation = chat.conversations.find((item) => item.id === conversationId);
    if (conversation) {
      conversation.lastReadSeq = result.lastReadSeq;
      conversation.unreadCount = result.unreadCount;
      conversation.mentionCount = result.mentionCount;
    }
    renderChatBadge();
    if (state.view === 'chat') {
      renderChatList();
      syncChatMarkReadButton();
    }
    return result;
  } catch (error) {
    if (!silent && isChatCurrent(chat, token)) toast(error.message, 'error');
    return null;
  }
}

async function maybeAutoMarkChatRead(conversationId, { atBottom = true, chat = state.chat, token = state.token } = {}) {
  if (!isChatCurrent(chat, token)) return;
  if (state.view !== 'chat' || document.hidden) return;
  if (chat.activeId !== conversationId) return;
  const conversation = chat.conversations.find((item) => item.id === conversationId);
  if (!conversation) return;
  const target = chatAutoReadSeq({
    messages: chat.messages,
    lastReadSeq: Number(conversation.lastReadSeq) || 0,
    atBottom,
  });
  if (target === null) return;
  const pending = chat.readPending;
  if (pending && pending.conversationId === conversationId && pending.target === target) return;
  const record = { conversationId, target };
  chat.readPending = record;
  try {
    await markChatRead(conversationId, target, { chat, token, silent: true });
  } finally {
    if (chat.readPending === record) chat.readPending = null;
  }
}

async function markActiveChatRead(conversationId) {
  const chat = state.chat;
  const token = state.token;
  const conversation = chat.conversations.find((item) => item.id === conversationId);
  if (!conversation) return;
  const seq = Math.max(
    Number(conversation.lastReadSeq) || 0,
    Number(conversation.lastMessage?.seq ?? chat.nextCursor) || 0,
  );
  await markChatRead(conversationId, seq, { chat, token, silent: false });
}

async function selectChatConversation(conversationId) {
  const chat = state.chat;
  const token = state.token;
  if (chat.activeId === conversationId) return;
  chat.activeId = conversationId;
  resetChatHistory(chat);
  closeMentionPicker();
  renderChat();
  try {
    await loadChatHistory(conversationId, { initial: true });
  } catch (error) {
    if (!isChatCurrent(chat, token) || chat.activeId !== conversationId) return;
    toast(error.message, 'error');
  }
  if (!isChatCurrent(chat, token) || chat.activeId !== conversationId || state.view !== 'chat') return;
  renderChat();
  const scroller = document.getElementById('chat-messages');
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
  await maybeAutoMarkChatRead(conversationId, { atBottom: true, chat, token });
}

async function pollChat() {
  const chat = state.chat;
  const token = state.token;
  if (chat.polling) return;
  chat.polling = true;
  try {
    const data = await api('GET', '/api/chat/conversations');
    if (!isChatCurrent(chat, token)) return;
    chat.conversations = data.conversations || [];
    renderChatBadge();
    if (state.view !== 'chat') return;
    if (!chat.activeId) {
      if (chat.conversations.length > 0) {
        chat.activeId = chat.conversations[0].id;
        resetChatHistory(chat);
        renderChat();
        await loadChatHistory(chat.activeId, { initial: true });
        if (!isChatCurrent(chat, token) || state.view !== 'chat') return;
        renderChat();
        const scroller = document.getElementById('chat-messages');
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        await maybeAutoMarkChatRead(chat.activeId, { atBottom: true, chat, token });
      } else {
        renderChat();
      }
      return;
    }
    if (!chat.conversations.some((item) => item.id === chat.activeId)) {
      const fallbackId = chat.conversations[0]?.id || null;
      chat.activeId = fallbackId;
      resetChatHistory(chat);
      renderChat();
      if (fallbackId) {
        await loadChatHistory(fallbackId, { initial: true });
        if (!isChatCurrent(chat, token) || chat.activeId !== fallbackId || state.view !== 'chat') return;
        renderChat();
        const scroller = document.getElementById('chat-messages');
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        await maybeAutoMarkChatRead(fallbackId, { atBottom: true, chat, token });
      }
      return;
    }
    if (chat.initialRequest || chat.loading) return;
    const activeId = chat.activeId;
    const scroller = document.getElementById('chat-messages');
    const wasNearBottom = scroller
      ? chatIsNearBottom({ scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight })
      : true;
    const result = await loadChatHistory(activeId, { initial: false });
    if (!isChatCurrent(chat, token) || chat.activeId !== activeId || state.view !== 'chat') return;
    renderChatList();
    if (result.incoming.length > 0) {
      renderChatMessages({ keepScroll: true });
      if (wasNearBottom) {
        const nextScroller = document.getElementById('chat-messages');
        if (nextScroller && chatIsNearBottom({ scrollTop: nextScroller.scrollTop, scrollHeight: nextScroller.scrollHeight, clientHeight: nextScroller.clientHeight })) {
          await maybeAutoMarkChatRead(activeId, { atBottom: true, chat, token });
        }
      }
    }
  } finally {
    chat.polling = false;
  }
}

function chatMessageBodyNode(message, conversation) {
  const membersByName = new Map();
  for (const member of conversation?.members || []) membersByName.set(member.name.toLowerCase(), member);
  const mentionedKeys = new Set((message.mentions || []).map((member) => chatMemberKey(member)));
  const parts = [];
  for (const part of chatMentionParts(message.body)) {
    if (part.type !== 'mention') {
      parts.push(document.createTextNode(part.text));
      continue;
    }
    const member = membersByName.get(part.name);
    if (!member) {
      parts.push(document.createTextNode(part.text));
      continue;
    }
    const isSelf = mentionedKeys.has(chatMemberKey(member)) && chatMemberKey(member) === chatSelfKey();
    parts.push(el('span', { class: `chat-mention${isSelf ? ' is-self' : ''}`, text: part.text }));
  }
  return el('span', { class: 'chat-body' }, parts);
}

function renderChatMessage(message, conversation) {
  const isSelf = chatIsSelf(message.sender);
  const node = el('article', { class: `chat-message${isSelf ? ' is-self' : ''}`, dataset: { messageId: message.id } },
    avatar(message.sender.name),
    el('div', { class: 'chat-message-main' },
      el('div', { class: 'chat-message-meta' },
        el('span', { class: 'chat-sender', text: isSelf ? `${message.sender.name}${tr('chat.youSuffix')}` : `${message.sender.name}${message.sender.kind === 'member' ? ` · ${tr('actor.member')}` : ''}` }),
        el('time', { class: 'chat-time', text: relativeTime(message.createdAt), title: fullTime(message.createdAt) }),
      ),
      chatMessageBodyNode(message, conversation),
      message.task ? el('div', { class: 'chat-task-row' },
        el('button', {
          type: 'button',
          class: 'chat-task-chip',
          title: tr('chat.openTaskTitle'),
          on: { click: () => openTaskDetail(message.task.id) },
        }, tr('chat.taskRef', { title: message.task.title })),
      ) : null,
    ),
  );
  return node;
}

function renderChatList() {
  const list = document.getElementById('chat-list');
  if (!list) return;
  renderChatBadge();
  clearNode(list);
  if (state.chat.conversations.length === 0) {
    list.appendChild(el('div', { class: 'agents-empty' }, tr('chat.emptyList')));
    return;
  }
  for (const conversation of state.chat.conversations) {
    const title = chatTitleFor(conversation);
    const last = conversation.lastMessage;
    const lastPreview = last
      ? chatIsSelf(last.sender)
        ? tr('chat.youPrefix', { preview: last.preview })
        : last.preview
      : '';
    const item = el('button', {
      type: 'button',
      class: `chat-list-item${conversation.id === state.chat.activeId ? ' is-active' : ''}${conversation.unreadCount > 0 ? ' has-unread' : ''}`,
      on: { click: () => selectChatConversation(conversation.id) },
    },
      el('span', { class: 'chat-list-main' },
        el('span', { class: 'chat-list-title-row' },
          el('span', { class: 'chat-list-title', text: title }),
          last ? el('time', { class: 'chat-list-time', text: relativeTime(last.createdAt) }) : null,
        ),
        el('span', { class: 'chat-list-preview', text: lastPreview }),
        el('span', { class: 'chat-list-sub', text: tr(pluralKey('chat.members', conversation.members.length), { count: conversation.members.length }) }),
      ),
      conversation.unreadCount > 0 ? el('span', { class: 'chat-unread-badge' },
        tr(pluralKey('chat.unread', conversation.unreadCount), { count: conversation.unreadCount }),
      ) : null,
      conversation.mentionCount > 0 ? el('span', { class: 'chat-mention-badge' },
        tr(pluralKey('chat.mentions', conversation.mentionCount), { count: conversation.mentionCount }),
      ) : null,
    );
    list.appendChild(item);
  }
}

function chatActiveConversation() {
  return state.chat.conversations.find((item) => item.id === state.chat.activeId) || null;
}

function renderChatMessages({ keepScroll = false } = {}) {
  const scroller = document.getElementById('chat-messages');
  if (!scroller) return;
  const wasNearBottom = chatIsNearBottom({
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
  });
  const previousScrollTop = scroller.scrollTop;
  const conversation = chatActiveConversation();
  clearNode(scroller);
  if (!conversation) {
    scroller.appendChild(el('div', { class: 'agents-empty' }, tr('chat.emptyText')));
    return;
  }
  if (state.chat.hasBefore) {
    scroller.appendChild(el('div', { class: 'chat-older-row' },
      el('button', { type: 'button', class: 'btn btn-ghost btn-small', on: { click: loadOlderChatMessages } }, tr('chat.loadOlder')),
    ));
  }
  if (state.chat.messages.length === 0) {
    scroller.appendChild(el('div', { class: 'agents-empty' }, tr('chat.noMessages')));
  } else {
    for (const message of state.chat.messages) scroller.appendChild(renderChatMessage(message, conversation));
  }
  if (!keepScroll || wasNearBottom) scroller.scrollTop = scroller.scrollHeight;
  else scroller.scrollTop = previousScrollTop;
}

function chatMentionCandidates(conversation) {
  if (!conversation) return [];
  return conversation.members.filter((member) => !chatIsSelf(member));
}

function closeMentionPicker() {
  const picker = document.getElementById('chat-mention-picker');
  if (picker) {
    picker.hidden = true;
    clearNode(picker);
  }
}

function updateMentionPicker(textarea, conversation) {
  const picker = document.getElementById('chat-mention-picker');
  if (!picker || !textarea || !conversation) return;
  const caret = textarea.selectionStart ?? textarea.value.length;
  const prefix = chatMentionPrefix(textarea.value, caret);
  if (prefix === null) {
    closeMentionPicker();
    return;
  }
  const candidates = chatMentionCandidates(conversation)
    .filter((member) => member.name.toLowerCase().startsWith(prefix))
    .slice(0, 8);
  if (candidates.length === 0) {
    closeMentionPicker();
    return;
  }
  picker.hidden = false;
  picker.dataset.activeIndex = '0';
  clearNode(picker);
  picker.setAttribute('role', 'listbox');
  for (const [index, member] of candidates.entries()) {
    const item = el('button', {
      type: 'button',
      class: `chat-mention-item${index === 0 ? ' is-active' : ''}`,
      role: 'option',
      'aria-selected': index === 0 ? 'true' : 'false',
      dataset: { name: member.name },
      on: { click: () => insertChatMention(textarea, member.name) },
    }, member.name);
    picker.appendChild(item);
  }
}

function insertChatMention(textarea, name) {
  const caret = textarea.selectionStart ?? textarea.value.length;
  const beforeCaret = textarea.value.slice(0, caret);
  const afterCaret = textarea.value.slice(caret);
  const replaced = beforeCaret.replace(/@([A-Za-z0-9._-]*)$/, `@${name} `);
  textarea.value = `${replaced}${afterCaret}`;
  const nextCaret = replaced.length;
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(nextCaret, nextCaret);
  const conversationId = textarea.dataset.conversationId || state.chat.activeId;
  if (conversationId) state.chat.drafts[conversationId] = textarea.value;
  closeMentionPicker();
}

async function sendChatMessage(button) {
  const chat = state.chat;
  const token = state.token;
  const textarea = document.getElementById('chat-input');
  const taskSelect = document.getElementById('chat-task-link');
  if (!textarea) return;
  const conversationId = textarea.dataset.conversationId || button?.dataset?.conversationId || chat.activeId;
  if (!conversationId || chat.activeId !== conversationId) return;
  const conversation = chat.conversations.find((item) => item.id === conversationId);
  if (!conversation) return;
  const body = textarea.value;
  if (!body.trim()) return;
  if (chat.sending[conversationId]) return;
  const payload = chatPayload(body, taskSelect?.value || '');
  const sendRecord = chatSendRequestState(chat.sendKeys, conversationId, payload, makeIdempotencyKey);
  const startCursor = chat.nextCursor;
  const epoch = chat.historyEpoch;
  chat.sending[conversationId] = sendRecord.key;
  setButtonBusy(button, true);
  pendingActions += 1;
  try {
    const result = await api('POST', `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`, {
      body: payload,
      idempotencyKey: sendRecord.key,
    });
    if (!isChatCurrent(chat, token)) return;
    if (chat.sendKeys[conversationId] === sendRecord) delete chat.sendKeys[conversationId];
    const nextDraft = chatDraftAfterSend(chat.drafts[conversationId], body);
    if (nextDraft === undefined) delete chat.drafts[conversationId];
    else chat.drafts[conversationId] = nextDraft;
    if (chat.activeId === conversationId) {
      const activeTextarea = document.getElementById('chat-input');
      if (activeTextarea && activeTextarea.dataset.conversationId === conversationId && activeTextarea.value === body) {
        activeTextarea.value = '';
        closeMentionPicker();
      }
    }
    if (chat.activeId === conversationId && chat.historyEpoch === epoch) {
      try {
        const fetched = await fetchChatHistoryThrough(
          async (afterCursor, limit) => api(
            'GET',
            `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages?after=${afterCursor}&limit=${limit}`,
          ),
          { afterSeq: startCursor, throughSeq: result.message.seq, limit: CHAT_FORWARD_PAGE_SIZE },
        );
        if (isChatCurrent(chat, token) && chat.activeId === conversationId && chat.historyEpoch === epoch) {
          mergeChatHistory(chat, {
            messages: fetched.messages,
            nextCursor: fetched.nextCursor,
            hasMore: fetched.hasMore,
          }, 'forward');
        }
      } catch {
        // The next poll catches up from the unchanged cursor.
      }
    }
    if (!isChatCurrent(chat, token)) return;
    const listData = await api('GET', '/api/chat/conversations');
    if (!isChatCurrent(chat, token)) return;
    chat.conversations = listData.conversations || [];
    if (state.view === 'chat') {
      renderChatList();
      if (chat.activeId === conversationId) {
        renderChatMessages({ keepScroll: true });
        const scroller = document.getElementById('chat-messages');
        if (scroller && chatIsNearBottom({
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
        })) {
          await maybeAutoMarkChatRead(conversationId, { atBottom: true, chat, token });
        }
      }
    }
    if (isChatCurrent(chat, token)) toast(tr('chat.sentToast'), 'success');
  } catch (error) {
    if (isChatCurrent(chat, token)) toast(error.message, 'error');
  } finally {
    delete chat.sending[conversationId];
    pendingActions -= 1;
    setButtonBusy(button, false);
    if (isChatCurrent(chat, token)) {
      const currentButton = document.getElementById('chat-send');
      if (currentButton && currentButton !== button
        && (!currentButton.dataset?.conversationId || currentButton.dataset.conversationId === conversationId)) {
        setButtonBusy(currentButton, false);
      }
    }
  }
}

function renderChat() {
  const body = document.getElementById('chat-pane-body');
  if (!body) return;
  const chat = state.chat;
  const token = state.token;
  renderChatList();
  if (typeof renderWeixinPanel === 'function') renderWeixinPanel();
  const conversation = chatActiveConversation();
  clearNode(body);
  if (!conversation) {
    body.appendChild(el('div', { class: 'empty-panel' },
      el('div', { class: 'empty-title', text: tr('chat.emptyTitle') }),
      el('p', { class: 'empty-text', text: tr('chat.emptyText') }),
    ));
    return;
  }
  const title = chatTitleFor(conversation);
  const memberLine = conversation.members.map((member) => member.name).join(', ');
  const header = el('div', { class: 'chat-pane-head' },
    el('div', { class: 'chat-pane-title' },
      el('h2', { text: title }),
      el('p', { class: 'panel-subtitle', text: memberLine }),
    ),
    el('div', { class: 'chat-pane-actions' },
      el('span', { class: 'pill pill-neutral', text: tr(pluralKey('chat.members', conversation.members.length), { count: conversation.members.length }) }),
      el('button', {
        id: 'chat-mark-read',
        type: 'button',
        class: 'btn btn-ghost btn-small',
        hidden: !(conversation.unreadCount > 0),
        on: { click: () => markActiveChatRead(conversation.id) },
      }, tr('chat.markRead')),
    ),
  );
  const scroller = el('div', { id: 'chat-messages', class: 'chat-messages', 'aria-live': 'polite' });
  const taskOptions = [el('option', { value: '' }, tr('chat.noTaskLink'))];
  for (const task of state.tasks || []) {
    taskOptions.push(el('option', { value: task.id }, task.title));
  }
  const taskSelect = el('select', {
    id: 'chat-task-link',
    class: 'select chat-task-select',
    'aria-label': tr('chat.taskLinkLabel'),
  }, taskOptions);
  taskSelect.value = chat.taskLinks[conversation.id] || '';
  taskSelect.addEventListener('change', () => {
    if (!isChatCurrent(chat, token)) return;
    chat.taskLinks[conversation.id] = taskSelect.value;
  });
  const textarea = el('textarea', {
    id: 'chat-input',
    class: 'input chat-input',
    rows: '2',
    placeholder: tr('chat.placeholder'),
    'aria-label': tr('chat.placeholder'),
    dataset: { conversationId: conversation.id },
  });
  textarea.value = chat.drafts[conversation.id] || '';
  const sendButton = el('button', {
    id: 'chat-send',
    type: 'button',
    class: 'btn btn-primary',
    dataset: { conversationId: conversation.id },
    on: { click: (event) => sendChatMessage(event.currentTarget) },
  }, tr('chat.send'));
  if (chat.sending[conversation.id]) setButtonBusy(sendButton, true);
  const composer = el('div', { class: 'chat-composer' },
    el('div', { class: 'chat-composer-row' },
      el('label', { class: 'chat-task-label' },
        el('span', { text: tr('chat.taskLinkLabel') }),
        taskSelect,
      ),
    ),
    el('div', { class: 'chat-composer-row chat-input-row' },
      textarea,
      sendButton,
    ),
    el('div', { id: 'chat-mention-picker', class: 'chat-mention-picker', hidden: true }),
    el('p', { class: 'field-help', text: tr('chat.mentionHint') }),
  );
  textarea.addEventListener('input', () => {
    if (!isChatCurrent(chat, token)) return;
    chat.drafts[conversation.id] = textarea.value;
    updateMentionPicker(textarea, conversation);
  });
  textarea.addEventListener('keydown', (event) => {
    const picker = document.getElementById('chat-mention-picker');
    const pickerOpen = picker && !picker.hidden && picker.children.length > 0;
    if (pickerOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const items = [...picker.children];
      let index = Number(picker.dataset.activeIndex || 0);
      index = event.key === 'ArrowDown' ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1);
      picker.dataset.activeIndex = String(index);
      items.forEach((item, itemIndex) => {
        item.classList.toggle('is-active', itemIndex === index);
        item.setAttribute('aria-selected', itemIndex === index ? 'true' : 'false');
      });
      return;
    }
    if (pickerOpen && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault();
      const items = [...picker.children];
      const active = items[Number(picker.dataset.activeIndex || 0)] || items[0];
      if (active) insertChatMention(textarea, active.dataset.name);
      return;
    }
    if (event.key === 'Escape') {
      closeMentionPicker();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendChatMessage(sendButton);
    }
  });
  textarea.addEventListener('blur', () => {
    window.setTimeout(closeMentionPicker, 120);
  });
  scroller.addEventListener('scroll', () => {
    if (!isChatCurrent(chat, token) || chat.activeId !== conversation.id) return;
    if (!chatIsNearBottom({ scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight })) return;
    void maybeAutoMarkChatRead(conversation.id, { atBottom: true, chat, token });
  });
  body.append(header, scroller, composer);
  renderChatMessages();
  const messagesNode = document.getElementById('chat-messages');
  if (messagesNode) messagesNode.scrollTop = messagesNode.scrollHeight;
}

function openNewChatModal() {
  const isDirectKind = (kind) => kind === 'direct';
  let kind = 'direct';
  const candidates = [];
  if (state.actor?.kind !== 'admin') {
    candidates.push({ kind: 'admin', agentId: null, userId: null, name: 'admin', label: tr('chat.adminMember') });
  }
  for (const agent of state.agents || []) {
    if (state.actor?.kind === 'agent' && agent.id === state.actor.id) continue;
    candidates.push({ kind: 'agent', agentId: agent.id, userId: null, name: agent.name, label: agent.name });
  }
  for (const member of state.members || []) {
    if (member.role !== 'member' || member.status !== 'active') continue;
    if (state.actor?.kind === 'member' && member.id === state.actor.userId) continue;
    candidates.push({
      kind: 'member',
      agentId: null,
      userId: member.id,
      name: member.username,
      label: `${member.username} · ${tr('actor.member')}`,
    });
  }
  const nameInput = el('input', { class: 'input', placeholder: tr('chat.namePlaceholder'), 'aria-label': tr('chat.nameLabel') });
  const nameField = el('label', { class: 'field-block', hidden: true },
    el('span', { class: 'field-label', text: tr('chat.nameLabel') }),
    nameInput,
  );
  const memberList = el('div', { class: 'chat-member-list' });
  const checkboxes = [];
  for (const candidate of candidates) {
    const input = el('input', { type: 'checkbox', value: candidate.name });
    input.dataset.kind = candidate.kind;
    input.dataset.agentId = candidate.agentId || '';
    input.dataset.userId = candidate.userId || '';
    input.dataset.name = candidate.name;
    const row = el('label', { class: 'chat-member-row' },
      input,
      el('span', { text: candidate.label }),
    );
    checkboxes.push(input);
    memberList.appendChild(row);
  }
  const directRadio = el('input', { type: 'radio', name: 'chat-kind', value: 'direct', checked: true });
  const groupRadio = el('input', { type: 'radio', name: 'chat-kind', value: 'group' });
  const kindField = el('fieldset', { class: 'field-block' },
    el('legend', { class: 'field-label', text: tr('chat.kindLabel') }),
    el('label', { class: 'chat-member-row' }, directRadio, el('span', { text: tr('chat.directLabel') })),
    el('label', { class: 'chat-member-row' }, groupRadio, el('span', { text: tr('chat.groupLabel') })),
  );
  const errorNode = inlineErrorNode();
  const submit = el('button', { type: 'button', class: 'btn btn-primary btn-block' }, tr('chat.create'));
  const syncKind = () => {
    kind = groupRadio.checked ? 'group' : 'direct';
    nameField.hidden = isDirectKind(kind);
    if (isDirectKind(kind)) {
      let kept = false;
      for (const box of checkboxes) {
        if (box.checked && !kept) kept = true;
        else if (box.checked) box.checked = false;
      }
    }
  };
  directRadio.addEventListener('change', syncKind);
  groupRadio.addEventListener('change', syncKind);
  for (const box of checkboxes) {
    box.addEventListener('change', () => {
      if (isDirectKind(kind)) {
        for (const other of checkboxes) {
          if (other !== box && other.checked) other.checked = false;
        }
      }
    });
  }
  submit.addEventListener('click', async () => {
    const selected = checkboxes.filter((box) => box.checked).map((box) => chatMemberPayload({
      kind: box.dataset.kind,
      agentId: box.dataset.agentId || null,
      userId: box.dataset.userId || null,
    }));
    if (isDirectKind(kind) && selected.length !== 1) {
      setInlineError(errorNode, tr('chat.selectOne'));
      return;
    }
    if (!isDirectKind(kind) && selected.length < 1) {
      setInlineError(errorNode, tr('chat.selectAtLeastOne'));
      return;
    }
    const name = nameInput.value.trim();
    if (!isDirectKind(kind) && !name) {
      setInlineError(errorNode, tr('chat.nameRequired'));
      return;
    }
    setInlineError(errorNode, '');
    await withBusy(submit, async () => {
      try {
        const result = await api('POST', '/api/chat/conversations', {
          body: { kind, name: isDirectKind(kind) ? undefined : name, members: selected },
        });
        toast(tr(result.replayed ? 'chat.existingToast' : 'chat.createdToast'), 'success');
        closeModal();
        await loadChat({ silent: true });
        if (result.conversation?.id) await selectChatConversation(result.conversation.id);
      } catch (error) {
        setInlineError(errorNode, error.message);
      }
    });
  });
  const body = el('div', { class: 'modal-form' },
    kindField,
    nameField,
    el('span', { class: 'field-label', text: tr('chat.membersLabel') }),
    memberList,
    errorNode,
    submit,
  );
  syncKind();
  openModal({ title: tr('chat.createTitle'), body, kind: 'chat-new' });
}

// ---------------------------------------------------------------------------
// Personal WeChat ClawBot bridge (admin-only)
// ---------------------------------------------------------------------------

const WEIXIN_ERROR_CODES = new Set([
  'qr_request_failed',
  'qr_invalid_response',
  'qr_render_failed',
  'untrusted_destination',
  'qr_expired_limit',
  'qr_timeout',
  'already_bound',
  'confirm_invalid',
  'updates_failed',
  'inbound_failed',
  'relay_failed',
  'session_paused',
  'resume_failed',
]);

function weixinErrorText(code) {
  if (!code) return '';
  return tr(WEIXIN_ERROR_CODES.has(code) ? `weixin.error.${code}` : 'weixin.error.generic');
}

async function loadWeixinStatus({ silent = true } = {}) {
  if (state.actor?.kind !== 'admin') return null;
  const wx = state.weixin;
  if (!wx || wx.polling || wx.actionPending) return null;
  wx.polling = true;
  try {
    const data = await api('GET', '/api/weixin/status');
    if (state.actor?.kind !== 'admin') return null;
    wx.data = data;
    if (data.conversationId && data.state !== 'disconnected') {
      if (!wx.selectedConversationId) wx.selectedConversationId = data.conversationId;
    }
    if (state.view === 'chat') renderWeixinPanel();
    return data;
  } catch (error) {
    if (!silent) toast(error.message, 'error');
    return null;
  } finally {
    wx.polling = false;
  }
}

function weixinConversationOptions(conversations) {
  const items = (Array.isArray(conversations) ? conversations : []).map((conversation) => ({
    id: conversation.id,
    title: chatTitleFor(conversation) || conversation.id,
    members: Array.isArray(conversation.members)
      ? conversation.members
          .map((member) => (member && typeof member.name === 'string' ? member.name.trim() : ''))
          .filter((name) => name.length > 0)
      : [],
  }));
  const titleCounts = new Map();
  for (const item of items) titleCounts.set(item.title, (titleCounts.get(item.title) || 0) + 1);
  return items.map((item) => {
    if ((titleCounts.get(item.title) || 0) <= 1) {
      return { id: item.id, title: item.title, label: item.title };
    }
    // Duplicate group names are not distinguishable by title alone; include
    // the member list and conversation id so the bridge target is unambiguous.
    const memberText = item.members.length > 0 ? ` — ${item.members.join(', ')}` : '';
    return { id: item.id, title: item.title, label: `${item.title}${memberText} (${item.id})` };
  });
}

function renderWeixinPanel({ force = false } = {}) {
  const panel = document.getElementById('weixin-panel');
  if (!panel) return;
  if (state.actor?.kind !== 'admin') {
    panel.hidden = true;
    panel.dataset.weixinSignature = '';
    clearNode(panel);
    return;
  }
  if (!state.weixin) {
    state.weixin = { data: null, selectedConversationId: '', loading: false, polling: false, actionPending: false, pinDraft: '' };
  }
  const wx = state.weixin;
  const data = wx.data || {
    connected: false,
    state: 'disconnected',
    conversationId: null,
    conversationTitle: null,
    qrImage: null,
    needsVerifyCode: false,
    error: null,
  };
  const conversations = weixinConversationOptions(state.chat.conversations || []);
  const active = Boolean(data.connected || (data.state && data.state !== 'disconnected' && data.state !== 'error'));
  const selectedId = active && data.conversationId
    ? data.conversationId
    : (wx.selectedConversationId || '');
  const signature = JSON.stringify([
    state.locale,
    data.connected,
    data.state,
    data.conversationId,
    data.conversationTitle,
    data.qrImage,
    data.needsVerifyCode,
    data.error,
    selectedId,
    conversations,
    wx.actionPending,
  ]);
  if (!force && panel.dataset.weixinSignature === signature && panel.children.length > 0) return;
  panel.dataset.weixinSignature = signature;
  panel.hidden = false;
  clearNode(panel);

  const stateKey = `weixin.state.${data.state || 'disconnected'}`;
  const header = el('div', { class: 'weixin-panel-head' },
    el('div', {},
      el('p', { class: 'eyebrow', text: tr('weixin.panelLabel') }),
      el('h2', { text: tr('weixin.heading') }),
      el('p', { class: 'panel-subtitle', text: tr('weixin.subtitle') }),
    ),
    el('div', { class: 'weixin-status-wrap' },
      el('span', { class: 'field-label', text: tr('weixin.statusLabel') }),
      el('span', {
        id: 'weixin-status',
        class: `pill weixin-status weixin-status-${data.state || 'disconnected'}`,
        text: tr(stateKey),
      }),
    ),
  );

  const warning = el('p', { id: 'weixin-warning', class: 'callout weixin-warning', text: tr('weixin.sharedWarning') });
  const errorNode = el('p', {
    id: 'weixin-error',
    class: 'form-error weixin-error',
    role: 'alert',
    hidden: !data.error,
    text: weixinErrorText(data.error),
  });

  const selectOptions = [el('option', { value: '' }, tr('weixin.conversationPlaceholder'))];
  for (const conversation of conversations) {
    selectOptions.push(el('option', { value: conversation.id }, conversation.label));
  }
  if (active && data.conversationId && !conversations.some((conversation) => conversation.id === data.conversationId)) {
    selectOptions.push(el('option', { value: data.conversationId }, data.conversationTitle || data.conversationId));
  }
  const select = el('select', {
    id: 'weixin-conversation-select',
    class: 'select weixin-conversation-select',
    'aria-label': tr('weixin.conversationLabel'),
    disabled: active || Boolean(wx.actionPending),
    on: {
      change: (event) => {
        if (!state.weixin) return;
        state.weixin.selectedConversationId = event.currentTarget.value || '';
        renderWeixinPanel({ force: true });
      },
    },
  }, selectOptions);
  select.value = selectedId;

  const validSelection = Boolean(selectedId) && conversations.some((conversation) => conversation.id === selectedId);
  const connectButton = el('button', {
    id: 'weixin-connect-btn',
    type: 'button',
    class: 'btn btn-primary',
    disabled: active || Boolean(wx.actionPending) || !validSelection,
    on: { click: (event) => connectWeixin(event.currentTarget) },
  }, tr('weixin.connect'));
  const disconnectButton = el('button', {
    id: 'weixin-disconnect-btn',
    type: 'button',
    class: 'btn btn-secondary',
    hidden: !(active || data.state === 'error'),
    disabled: Boolean(wx.actionPending),
    on: { click: (event) => disconnectWeixin(event.currentTarget) },
  }, tr('weixin.disconnect'));

  const controls = el('div', { class: 'weixin-controls' },
    el('label', { class: 'field-block weixin-conversation-field' },
      el('span', { class: 'field-label', text: tr('weixin.conversationLabel') }),
      select,
    ),
    el('div', { class: 'weixin-actions' }, connectButton, disconnectButton),
  );
  const hints = [
    el('p', { class: 'field-help', text: tr('weixin.conversationHint') }),
    conversations.length === 0 ? el('p', { class: 'field-help weixin-empty', text: tr('weixin.noConversations') }) : null,
  ];

  const parts = [header, warning, errorNode, controls, ...hints];

  if (data.connected) {
    const title = data.conversationTitle
      || conversations.find((conversation) => conversation.id === data.conversationId)?.title
      || data.conversationId
      || '';
    parts.push(el('div', { id: 'weixin-connected', class: 'weixin-connected' },
      el('span', { class: 'pill pill-good weixin-owner-pill', text: tr('weixin.ownerConfirmed') }),
      el('span', { id: 'weixin-connected-title', text: tr('weixin.connectedTo', { title }) }),
    ));
  }

  if (
    data.qrImage
    && ['awaiting_scan', 'scanned', 'pin_required', 'refreshing'].includes(data.state)
  ) {
    parts.push(el('div', { id: 'weixin-setup', class: 'weixin-setup' },
      el('img', {
        id: 'weixin-qr',
        class: 'weixin-qr',
        src: data.qrImage,
        alt: tr('weixin.qrAlt'),
        width: '240',
        height: '240',
      }),
      el('p', { id: 'weixin-qr-hint', class: 'field-help', text: tr('weixin.qrHint') }),
    ));
  }

  if (data.needsVerifyCode) {
    const pinInput = el('input', {
      id: 'weixin-pin-input',
      class: 'input',
      type: 'text',
      inputmode: 'numeric',
      autocomplete: 'one-time-code',
      placeholder: tr('weixin.pinPlaceholder'),
      'aria-label': tr('weixin.pinLabel'),
      value: wx.pinDraft || '',
    });
    pinInput.addEventListener('input', () => {
      if (state.weixin) state.weixin.pinDraft = pinInput.value;
    });
    const pinButton = el('button', {
      id: 'weixin-pin-submit',
      type: 'button',
      class: 'btn btn-primary',
      disabled: Boolean(wx.actionPending),
      on: { click: (event) => submitWeixinPin(event.currentTarget) },
    }, tr('weixin.pinSubmit'));
    parts.push(el('div', { id: 'weixin-pin-block', class: 'weixin-pin' },
      el('label', { class: 'field-label', for: 'weixin-pin-input', text: tr('weixin.pinLabel') }),
      el('p', { class: 'field-help', text: tr('weixin.pinHint') }),
      el('div', { class: 'weixin-pin-row' }, pinInput, pinButton),
    ));
  }

  appendChildren(panel, parts);
}

async function connectWeixin(button) {
  const wx = state.weixin;
  if (!wx || wx.actionPending) return;
  const select = document.getElementById('weixin-conversation-select');
  const conversationId = select?.value || wx.selectedConversationId || '';
  if (!conversationId) return;
  wx.actionPending = true;
  pendingActions += 1;
  setButtonBusy(button, true);
  try {
    const data = await api('POST', '/api/weixin/connect', { body: { conversationId } });
    wx.data = data;
    if (data.conversationId) wx.selectedConversationId = data.conversationId;
    wx.pinDraft = '';
    if (data.state === 'error' && data.error) toast(weixinErrorText(data.error), 'error');
    else toast(tr('weixin.connectStarted'), 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    wx.actionPending = false;
    pendingActions -= 1;
    setButtonBusy(button, false);
    if (state.view === 'chat') renderWeixinPanel({ force: true });
  }
}

async function disconnectWeixin(button) {
  const wx = state.weixin;
  if (!wx || wx.actionPending) return;
  wx.actionPending = true;
  pendingActions += 1;
  setButtonBusy(button, true);
  try {
    const data = await api('POST', '/api/weixin/disconnect');
    wx.data = data;
    wx.selectedConversationId = '';
    wx.pinDraft = '';
    toast(tr('weixin.disconnectedToast'), 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    wx.actionPending = false;
    pendingActions -= 1;
    setButtonBusy(button, false);
    if (state.view === 'chat') renderWeixinPanel({ force: true });
  }
}

async function submitWeixinPin(button) {
  const wx = state.weixin;
  if (!wx || wx.actionPending) return;
  const input = document.getElementById('weixin-pin-input');
  const code = (input?.value || wx.pinDraft || '').trim();
  if (!code) return;
  wx.actionPending = true;
  pendingActions += 1;
  setButtonBusy(button, true);
  try {
    const data = await api('POST', '/api/weixin/verify-code', { body: { code } });
    wx.data = data;
    wx.pinDraft = '';
    toast(tr('weixin.pinSubmitted'), 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    wx.actionPending = false;
    pendingActions -= 1;
    setButtonBusy(button, false);
    if (state.view === 'chat') renderWeixinPanel({ force: true });
  }
}

// ---------------------------------------------------------------------------
// Offclock (admin-only return briefing)
// ---------------------------------------------------------------------------

function setOffclockState(data) {
  state.offclockRequest += 1;
  const active = Boolean(data?.active && data?.offclock);
  state.offclock = {
    active,
    briefing: active ? data.offclock : null,
    serverTime: data?.serverTime || null,
  };
  renderOffclock();
}

async function loadOffclock({ silent = false } = {}) {
  if (state.actor?.kind !== 'admin') return;
  const requestId = ++state.offclockRequest;
  const mutationId = state.offclockMutationRequest;
  const token = state.token;
  const isCurrent = () => requestId === state.offclockRequest && mutationId === state.offclockMutationRequest && token === state.token;
  try {
    const data = await api('GET', '/api/offclock');
    if (!isCurrent()) return;
    setOffclockState(data);
  } catch (error) {
    if (!isCurrent()) return;
    if (!silent) toast(error.message, 'error');
  }
}

async function startOffclock(button) {
  await withBusy(button, async () => {
    const mutationId = ++state.offclockMutationRequest;
    const token = state.token;
    const isCurrent = () => mutationId === state.offclockMutationRequest && token === state.token && state.actor?.kind === 'admin';
    try {
      const data = await api('POST', '/api/offclock/start');
      if (!isCurrent()) return;
      await loadOffclock();
      if (!isCurrent() || state.offclock.briefing?.id !== data.offclock.id) return;
      toast(tr('offclock.startedToast'), 'success');
    } catch (error) {
      if (!isCurrent()) return;
      if (error.code === 'offclock_already_active') {
        toast(tr('offclock.alreadyActiveToast'), 'info');
        await loadOffclock({ silent: true });
      } else {
        toast(error.message, 'error');
      }
    }
  });
}

async function endOffclock(button) {
  const briefing = state.offclock.briefing;
  if (!briefing) return;
  await withBusy(button, async () => {
    const mutationId = ++state.offclockMutationRequest;
    const token = state.token;
    const isCurrent = () => mutationId === state.offclockMutationRequest && token === state.token && state.actor?.kind === 'admin';
    try {
      const data = await api('POST', '/api/offclock/end', { body: { id: briefing.id } });
      if (!isCurrent() || state.offclock.briefing?.id !== briefing.id) return;
      const counts = data.ended?.counts;
      await loadOffclock();
      if (!isCurrent() || state.offclock.active) return;
      const summary = counts
        ? tr('offclock.endedSummary', { submitted: counts.submittedDuringAbsence, reviews: counts.pendingReviews, blocked: counts.blockedTasks })
        : '';
      toast(tr('offclock.endedToast', { summary }), 'success');
      await loadTasks({ silent: true });
    } catch (error) {
      if (!isCurrent()) return;
      if (error.code === 'offclock_stale_end' || error.code === 'offclock_not_active') {
        toast(tr('offclock.staleEndToast'), 'info');
        await loadOffclock({ silent: true });
      } else {
        toast(error.message, 'error');
      }
    }
  });
}

function offclockStat(label, value, hint) {
  return el('div', { class: 'offclock-stat' },
    el('span', { class: 'stat-label', text: label }),
    el('span', { class: 'stat-value', text: String(value) }),
    el('span', { class: 'stat-hint', text: hint }),
  );
}

function offclockTaskCard(task, mode) {
  const badges = el('div', { class: 'offclock-task-badges' },
    kindBadge(task.kind),
    statusBadge(task.status),
    priorityBadge(task.priority),
  );
  if (mode === 'submitted') {
    badges.append(pill(tr(task.stillInReview ? 'offclock.stillInReview' : 'offclock.noLongerInReview'), task.stillInReview ? 'pill-accent' : 'pill-neutral'));
  } else {
    badges.append(pill(tr(task.duringAbsence ? 'offclock.newWhileAway' : 'offclock.preExisting'), task.duringAbsence ? 'pill-accent' : 'pill-neutral'));
  }
  // Historical submissions keep the absence-event time (absenceChangedAt):
  // reopen/edit clears or moves submittedAt/updatedAt, so it would mislabel them.
  const activityAt = mode === 'blocked' ? task.updatedAt : (task.absenceChangedAt || task.submittedAt || task.updatedAt);
  const timeLabel = mode === 'blocked' ? tr('offclock.updatedAt', { time: relativeTime(task.updatedAt) }) : tr('offclock.submittedAt', { time: relativeTime(activityAt) });
  return el('article', { class: `offclock-task${task.duringAbsence ? ' is-new' : ''}` },
    el('button', {
      type: 'button',
      class: 'offclock-task-title',
      title: tr('offclock.openExistingTitle'),
      on: { click: () => openTaskDetail(task.id) },
    }, task.title),
    badges,
    el('div', { class: 'offclock-task-meta' },
      el('span', { class: 'chip mono', title: tr('task.idTitle'), text: shortId(task.id) }),
      el('span', { text: task.assignee ? tr('offclock.assignedTo', { name: task.assignee.name }) : tr('task.unassigned') }),
      el('span', { title: fullTime(activityAt), text: timeLabel }),
    ),
    el('div', { class: 'offclock-task-footer' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-small',
        on: { click: () => openTaskDetail(task.id) },
      }, tr(mode === 'review' ? 'offclock.reviewInDetail' : 'offclock.openDetail')),
    ),
  );
}

function offclockSection({ title, hint, tasks, mode, empty }) {
  const section = el('section', { class: 'offclock-section' },
    el('div', { class: 'offclock-section-head' },
      el('h3', { text: title }),
      el('span', { class: 'column-count', text: String(tasks.length) }),
    ),
    el('p', { class: 'offclock-section-hint', text: hint }),
  );
  if (tasks.length === 0) {
    section.append(el('div', { class: 'offclock-empty', text: empty }));
  } else {
    const list = el('div', { class: 'offclock-task-list' });
    for (const task of tasks) list.append(offclockTaskCard(task, mode));
    section.append(list);
  }
  return section;
}

function renderOffclock() {
  const panel = document.getElementById('offclock-panel');
  const startButton = document.getElementById('offclock-start-btn');
  const isAdmin = state.actor?.kind === 'admin';
  if (startButton) startButton.hidden = !isAdmin || state.offclock.active;
  if (!panel) return;
  if (!isAdmin || !state.offclock.active || !state.offclock.briefing) {
    panel.hidden = true;
    clearNode(panel);
    return;
  }
  const briefing = state.offclock.briefing;
  const counts = briefing.counts;
  panel.hidden = false;
  clearNode(panel);
  panel.append(
    el('div', { class: 'offclock-head' },
      el('div', { class: 'offclock-heading' },
        el('p', { class: 'eyebrow', text: tr('offclock.activeEyebrow') }),
        el('h2', { text: tr('offclock.heading') }),
        el('p', {
          class: 'offclock-meta',
          text: tr('offclock.meta', { started: fullTime(briefing.startedAt), startedRelative: relativeTime(briefing.startedAt), updated: fullTime(briefing.generatedAt) }),
        }),
      ),
      el('div', { class: 'offclock-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          on: { click: (event) => endOffclock(event.currentTarget) },
        }, tr('offclock.end')),
      ),
    ),
    el('p', {
      class: 'offclock-note',
      text: tr('offclock.note'),
    }),
    el('div', { class: 'offclock-stats' },
      offclockStat(tr('offclock.statSubmitted'), counts.submittedDuringAbsence, tr('offclock.statSubmittedHint')),
      offclockStat(tr('offclock.statReview'), counts.pendingReviews, tr('offclock.statReviewHint', { preexisting: counts.preexistingPendingReviews, created: counts.newPendingReviews })),
      offclockStat(tr('offclock.statBlocked'), counts.blockedTasks, tr('offclock.statBlockedHint', { preexisting: counts.preexistingBlockedTasks, created: counts.newBlockedTasks })),
    ),
    el('div', { class: 'offclock-sections' },
      offclockSection({
        title: tr('offclock.sectionSubmitted'),
        hint: tr('offclock.sectionSubmittedHint'),
        tasks: briefing.submittedDuringAbsence,
        mode: 'submitted',
        empty: tr('offclock.sectionSubmittedEmpty'),
      }),
      offclockSection({
        title: tr('offclock.sectionReview'),
        hint: tr('offclock.sectionReviewHint'),
        tasks: briefing.pendingReviews,
        mode: 'review',
        empty: tr('offclock.sectionReviewEmpty'),
      }),
      offclockSection({
        title: tr('offclock.sectionBlocked'),
        hint: tr('offclock.sectionBlockedHint'),
        tasks: briefing.blockedTasks,
        mode: 'blocked',
        empty: tr('offclock.sectionBlockedEmpty'),
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Tasks + board
// ---------------------------------------------------------------------------

async function fetchAllTasks() {
  return fetchAllBoardTasks((path) => api('GET', path));
}

async function loadTasks({ silent = false } = {}) {
  try {
    const tasks = await fetchAllTasks();
    state.tasks = tasks;
    renderBoard();
  } catch (error) {
    if (!silent) toast(error.message, 'error');
  }
}

function taskAgentName(task) {
  return task.assignee?.name || '';
}

function sortTasksForColumn(tasks) {
  return [...tasks].sort((a, b) => {
    const aRoot = a.parentId ? 1 : 0;
    const bRoot = b.parentId ? 1 : 0;
    if (aRoot !== bRoot) return aRoot - bRoot;
    const p = (PRIORITY_WEIGHT[a.priority] ?? 1) - (PRIORITY_WEIGHT[b.priority] ?? 1);
    if (p !== 0) return p;
    const u = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (u !== 0) return u;
    return a.id.localeCompare(b.id);
  });
}

function boardFiltersActive() {
  return state.board.search.trim() !== '' || state.board.status !== 'all';
}

function renderBoard() {
  const statsNode = document.getElementById('board-stats');
  const toolbar = document.getElementById('board-toolbar');
  const emptyNode = document.getElementById('board-empty');
  const columnsNode = document.getElementById('board-columns');
  const noResults = document.getElementById('board-no-results');
  const resultCount = document.getElementById('board-result-count');

  const tasks = state.tasks;
  const counts = {
    goals: tasks.filter((t) => t.kind === 'goal').length,
    open: tasks.filter((t) => t.status === 'open').length,
    inProgress: tasks.filter((t) => t.status === 'in_progress').length,
    blocked: tasks.filter((t) => t.status === 'blocked').length,
    review: tasks.filter((t) => t.status === 'review').length,
    done: tasks.filter((t) => t.status === 'done').length,
    cancelled: tasks.filter((t) => t.status === 'cancelled').length,
  };

  clearNode(statsNode);
  const statDefs = [
    { label: tr('stats.goals'), value: counts.goals, hint: tr('stats.goalsHint', { count: tasks.length }), accent: true },
    { label: tr('stats.open'), value: counts.open, hint: tr('stats.openHint') },
    { label: tr('stats.inProgress'), value: counts.inProgress, hint: counts.blocked ? tr('stats.blockedHint', { count: counts.blocked }) : tr('stats.activeLeasesHint') },
    { label: tr('stats.review'), value: counts.review, hint: tr('stats.reviewHint') },
    { label: tr('stats.done'), value: counts.done, hint: counts.cancelled ? tr('stats.cancelledHint', { count: counts.cancelled }) : tr('stats.approvedHint') },
  ];
  for (const def of statDefs) {
    statsNode.appendChild(
      el('div', { class: `stat-card${def.accent ? ' stat-card-accent' : ''}` },
        el('span', { class: 'stat-label', text: def.label }),
        el('span', { class: 'stat-value', text: String(def.value) }),
        el('span', { class: 'stat-hint', text: def.hint }),
      ),
    );
  }

  renderInboxCallout();

  if (tasks.length === 0) {
    toolbar.hidden = true;
    columnsNode.hidden = true;
    noResults.hidden = true;
    emptyNode.hidden = false;
    clearNode(emptyNode);
    const isAdmin = state.actor?.kind === 'admin';
    const isMember = state.actor?.kind === 'member';
    const hasAgents = state.agents.length > 0;
    emptyNode.append(
      el('div', { class: 'empty-icon', 'aria-hidden': 'true', text: '◎' }),
      el('div', { class: 'empty-title', text: tr('empty.title') }),
      el('p', { class: 'empty-text' }, tr(isAdmin ? 'empty.adminText' : (isMember ? 'empty.memberText' : 'empty.agentText'))),
      el('div', { class: 'empty-actions' },
        el('button', { type: 'button', class: 'btn btn-primary', on: { click: () => openCreateTaskModal({ kind: 'goal' }) } }, tr('empty.publishFirst')),
        el('button', { type: 'button', class: 'btn btn-secondary', on: { click: () => switchView('agents') } }, hasAgents ? tr('empty.openAgents') : tr(isAdmin ? 'empty.registerAgent' : 'empty.openAgents')),
      ),
      el('ul', { class: 'empty-steps' },
        el('li', {}, el('strong', { text: '1. ' }), tr('empty.step1')),
        el('li', {}, el('strong', { text: '2. ' }), tr(hasAgents ? 'empty.step2Agents' : (isAdmin ? 'empty.step2Register' : 'empty.step2Connect'))),
        el('li', {}, el('strong', { text: '3. ' }), tr('empty.step3')),
        el('li', {}, el('strong', { text: '4. ' }), tr('empty.step4')),
      ),
    );
    return;
  }

  emptyNode.hidden = true;
  toolbar.hidden = false;
  const filtered = filterTasks(tasks);
  resultCount.textContent = boardFiltersActive()
    ? tr('board.resultsMatch', { shown: filtered.length, total: tasks.length })
    : tr(pluralKey('board.results', tasks.length), { count: tasks.length });

  if (filtered.length === 0) {
    columnsNode.hidden = true;
    noResults.hidden = false;
    clearNode(noResults);
    noResults.append(
      el('div', { class: 'empty-title', text: tr('board.noResultsTitle') }),
      el('p', { class: 'empty-text', text: tr('board.noResultsText') }),
      el('div', { class: 'empty-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-small',
          on: {
            click: () => {
              state.board.search = '';
              state.board.status = 'all';
              document.getElementById('board-search').value = '';
              document.getElementById('board-status-filter').value = 'all';
              renderBoard();
            },
          },
        }, tr('board.clearFilters')),
      ),
    );
    return;
  }

  noResults.hidden = true;
  columnsNode.hidden = false;
  clearNode(columnsNode);

  const childrenByParent = new Map();
  for (const task of tasks) {
    if (task.parentId) {
      if (!childrenByParent.has(task.parentId)) childrenByParent.set(task.parentId, []);
      childrenByParent.get(task.parentId).push(task);
    }
  }

  for (const column of COLUMNS) {
    const columnTasks = sortTasksForColumn(filtered.filter((task) => column.statuses.includes(task.status)));
    const body = el('div', { class: 'column-body' });
    if (columnTasks.length === 0) {
      body.appendChild(el('div', { class: 'column-empty', text: tr('board.columnEmpty') }));
    } else {
      for (const task of columnTasks) {
        body.appendChild(renderTaskCard(task, childrenByParent));
      }
    }
    columnsNode.appendChild(
      el('section', { class: `board-column col-${column.key}`, 'aria-label': tr(column.titleKey) },
        el('div', { class: 'column-head' },
          el('div', { class: 'column-title-wrap' },
            el('span', { class: 'column-dot', 'aria-hidden': 'true' }),
            el('h2', { class: 'column-title', text: tr(column.titleKey) }),
          ),
          el('span', { class: 'column-count', text: String(columnTasks.length) }),
        ),
        body,
      ),
    );
  }
}

function filterTasks(tasks) {
  const search = state.board.search.trim().toLowerCase();
  const status = state.board.status;
  return tasks.filter((task) => {
    if (status !== 'all' && task.status !== status) return false;
    if (!search) return true;
    const parent = task.parentId ? taskById(task.parentId) : null;
    const haystack = [
      task.title,
      task.description,
      task.id,
      task.kind,
      task.status,
      task.assignee?.name || '',
      task.createdBy?.name || '',
      parent?.title || '',
    ].join(' ').toLowerCase();
    return haystack.includes(search);
  });
}

function renderTaskCard(task, childrenByParent) {
  const isGoal = task.kind === 'goal';
  const children = childrenByParent.get(task.id) || [];
  const parent = task.parentId ? taskById(task.parentId) : null;
  const lease = leaseRemaining(task);
  const doneChildren = children.filter((c) => c.status === 'done' || c.status === 'cancelled').length;

  const badges = [kindBadge(task.kind)];
  if (task.priority === 'high') badges.push(priorityBadge(task.priority));

  const top = el('div', { class: 'task-card-top' },
    el('div', { class: 'task-badges' }, badges),
    statusBadge(task.status),
  );

  const titleBtn = el('button', {
    type: 'button',
    class: 'task-title-btn',
    title: task.title,
    on: { click: () => openTaskDetail(task.id) },
  }, task.title);

  const nodes = [top];
  if (parent) {
    nodes.push(el('div', { class: 'task-parent', title: parent.title }, `↳ ${parent.title}`));
  }
  nodes.push(titleBtn);
  if (task.description) {
    nodes.push(el('div', { class: 'task-desc', text: task.description }));
  }

  const assigneeRow = el('div', { class: 'task-assignee-row' },
    task.assignee
      ? el('span', { class: 'assignee-chip' }, avatar(task.assignee.name), el('span', { text: task.assignee.name }))
      : el('span', { class: 'assignee-chip' }, el('span', { class: 'unassigned', text: tr('task.unassigned') })),
    lease ? el('span', { class: 'lease-chip', title: tr('task.leaseExpiresTitle', { time: fullTime(task.leaseExpiresAt) }), text: tr('task.leaseLeft', { time: lease }) }) : null,
  );
  nodes.push(assigneeRow);

  nodes.push(
    el('div', { class: 'task-progress-line' },
      el('progress', { value: task.progress, max: 100, 'aria-label': tr('task.progressLabel', { percent: task.progress }) }),
      el('span', { class: 'progress-percent', text: `${task.progress}%` }),
    ),
  );

  const chips = [];
  if (children.length > 0) {
    chips.push(el('span', { class: `chip${doneChildren === children.length ? ' chip-ready' : ''}`, text: tr('task.subtasksChip', { done: doneChildren, total: children.length }) }));
  }
  if (task.unfinishedDependencyCount > 0) {
    chips.push(el('span', { class: 'chip chip-warn', text: tr(pluralKey('task.blockedBy', task.unfinishedDependencyCount), { count: task.unfinishedDependencyCount }) }));
  } else if (task.dependenciesReady && task.status === 'open' && task.parentId) {
    chips.push(el('span', { class: 'chip chip-ready', text: tr('task.ready') }));
  }
  if (chips.length > 0) nodes.push(el('div', { class: 'task-meta-row' }, chips));

  if (children.length > 0) {
    const mini = el('div', { class: 'subtask-mini-list' });
    for (const child of children.slice(0, 4)) {
      mini.appendChild(
        el('button', {
          type: 'button',
          class: 'subtask-mini',
          title: `${child.title} — ${statusLabel(child.status)}`,
          on: {
            click: (event) => {
              event.stopPropagation();
              openTaskDetail(child.id);
            },
          },
        },
        el('span', { class: `subtask-dot s-${child.status}`, 'aria-hidden': 'true' }),
        el('span', { class: 'subtask-mini-title', text: child.title }),
        el('span', { class: 'progress-percent', text: `${child.progress}%` }),
        ),
      );
    }
    if (children.length > 4) {
      mini.appendChild(el('div', { class: 'task-parent', text: tr('task.moreSubtasks', { count: children.length - 4 }) }));
    }
    nodes.push(mini);
  }

  const footer = el('div', { class: 'task-card-footer' },
    el('span', { class: 'task-card-date', title: fullTime(task.createdAt), text: tr('task.created', { time: relativeTime(task.createdAt) }) }),
    (() => {
      if (state.actor?.kind === 'agent' && task.status === 'open') {
        return el('button', {
          type: 'button',
          class: 'btn btn-primary',
          on: {
            click: async (event) => {
              event.stopPropagation();
              const button = event.currentTarget;
              await withBusy(button, async () => {
                try {
                  const data = await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/claim`, { body: {} });
                  rememberLease(task.id, data.lease);
                  toast(tr('task.claimedToast', { title: task.title }), 'success');
                  await loadTasks({ silent: true });
                } catch (error) {
                  toast(error.message, 'error');
                }
              });
            },
          },
        }, tr('task.claim'));
      }
      if (state.actor?.kind === 'admin' && task.status === 'review') {
        return el('button', { type: 'button', class: 'btn btn-secondary', on: { click: () => openTaskDetail(task.id) } }, tr('task.review'));
      }
      return el('button', { type: 'button', class: 'btn btn-ghost', on: { click: () => openTaskDetail(task.id) } }, tr('task.open'));
    })(),
  );
  nodes.push(footer);

  return el('article', {
    class: `task-card${isGoal ? ' task-card-goal' : (task.parentId ? ' task-card-subtask' : '')}`,
    dataset: { status: task.status, taskId: task.id },
  }, nodes);
}

function rememberLease(taskId, lease) {
  if (lease && typeof lease.token === 'string') {
    state.leaseTokens.set(taskId, {
      token: lease.token,
      expiresAt: lease.expiresAt,
      generation: lease.generation,
      leaseSeconds: lease.leaseSeconds,
    });
  }
}

function forgetLease(taskId) {
  state.leaseTokens.delete(taskId);
}

function openCreateTaskModal({ kind = 'goal', parentId = null, parentTitle = '', onCreated = null } = {}) {
  const fixedParent = Boolean(parentId);
  const idempotencyKey = makeIdempotencyKey();
  const titleInput = el('input', { type: 'text', class: 'input', name: 'title', maxlength: 200, placeholder: tr('create.titlePlaceholder'), required: true });
  const descriptionInput = el('textarea', { class: 'textarea', name: 'description', maxlength: 20000, placeholder: tr('create.descriptionPlaceholder') });
  const kindSelect = el('select', { class: 'select', name: 'kind' },
    el('option', { value: 'goal' }, tr('create.kindGoal')),
    el('option', { value: 'task' }, tr('create.kindTask')),
  );
  if (!fixedParent) kindSelect.value = kind;
  const eligibleParents = state.tasks.filter((task) => ['open', 'in_progress', 'blocked'].includes(task.status));
  const parentSelect = el('select', { class: 'select', name: 'parentId' },
    el('option', { value: '' }, tr('create.noParent')),
    ...eligibleParents.map((task) => el('option', { value: task.id }, `${tr(task.kind === 'goal' ? 'create.goalPrefix' : 'create.taskPrefix')}: ${task.title}`)),
  );
  const prioritySelect = el('select', { class: 'select', name: 'priority' },
    el('option', { value: 'normal' }, tr('priority.normal')),
    el('option', { value: 'high' }, tr('priority.high')),
    el('option', { value: 'low' }, tr('priority.low')),
  );
  const errorNode = inlineErrorNode();

  const parentField = fixedParent
    ? el('div', { class: 'form-row' },
        el('span', { class: 'field-label', text: tr('create.parentTask') }),
        el('div', { class: 'form-hint' }, parentTitle || parentId),
      )
    : el('div', { class: 'form-row', id: 'create-parent-row' },
        el('label', { class: 'field-label', for: 'create-parent-select', text: tr('create.parentOptional') }),
        parentSelect,
      );

  function syncKindVisibility() {
    if (fixedParent) return;
    const isGoal = kindSelect.value === 'goal';
    parentField.hidden = isGoal;
    if (isGoal) parentSelect.value = '';
  }
  if (!fixedParent) kindSelect.addEventListener('change', syncKindVisibility);
  syncKindVisibility();

  titleInput.id = 'create-title';
  kindSelect.id = 'create-kind';
  parentSelect.id = 'create-parent-select';
  prioritySelect.id = 'create-priority';
  descriptionInput.id = 'create-description';
  const priorityField = el('div', { class: 'form-row' },
    el('label', { class: 'field-label', for: 'create-priority', text: tr('create.priorityLabel') }),
    prioritySelect,
  );
  const form = el('form', { class: 'create-task-form', autocomplete: 'off' },
    el('div', { class: 'form-grid' },
      el('div', { class: 'form-row span-2' },
        el('label', { class: 'field-label', for: 'create-title', text: tr('create.titleLabel') }),
        titleInput,
      ),
      fixedParent
        ? el('div', { class: 'form-row' },
            el('span', { class: 'field-label', text: tr('create.subtaskOf') }),
            el('div', { class: 'form-hint' }, parentTitle || parentId),
          )
        : el('div', { class: 'form-row' },
            el('label', { class: 'field-label', for: 'create-kind', text: tr('create.kindLabel') }),
            kindSelect,
          ),
      !fixedParent ? parentField : null,
      priorityField,
      el('div', { class: 'form-row span-2' },
        el('label', { class: 'field-label', for: 'create-description', text: tr('create.descriptionLabel') }),
        descriptionInput,
      ),
    ),
    el('p', { class: 'form-hint' }, tr('create.hint')),
    errorNode,
    el('div', { class: 'form-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary', on: { click: closeModal } }, tr('common.cancel')),
      el('button', { type: 'submit', class: 'btn btn-primary', id: 'create-task-submit' }, fixedParent ? tr('create.submitSubtask') : tr(kind === 'goal' ? 'create.submitGoal' : 'create.submitTask')),
    ),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setInlineError(errorNode, '');
    const title = titleInput.value.trim();
    if (!title) {
      setInlineError(errorNode, tr('create.titleRequired'));
      titleInput.focus();
      return;
    }
    const chosenKind = fixedParent ? 'task' : kindSelect.value;
    const chosenParent = fixedParent ? parentId : (chosenKind === 'goal' ? null : (parentSelect.value || null));
    const body = {
      kind: chosenKind,
      title,
      description: descriptionInput.value.trim(),
      priority: prioritySelect.value,
    };
    if (chosenParent) body.parentId = chosenParent;
    const submitBtn = document.getElementById('create-task-submit');
    await withBusy(submitBtn, async () => {
      try {
        const data = await api('POST', '/api/tasks', { body, idempotencyKey });
        closeModal();
        toast(tr(chosenKind === 'goal' ? 'create.toastGoal' : 'create.toastTask'), 'success');
        await loadTasks({ silent: true });
        if (typeof onCreated === 'function') await onCreated(data.task);
      } catch (error) {
        setInlineError(errorNode, error.message);
      }
    });
  });

  const modalTitle = fixedParent ? tr('create.titleSubtask') : tr(kind === 'goal' ? 'create.titleGoal' : 'create.titleTask');
  openModal({ title: modalTitle, body: form, kind: 'create-task' });
}

// ---------------------------------------------------------------------------
// Task detail modal
// ---------------------------------------------------------------------------

async function openTaskDetail(taskId, { refreshOnly = false } = {}) {
  if (!refreshOnly) {
    openModal({
      title: tr('task.open'),
      body: el('p', { class: 'form-hint', text: tr('common.loadingTask') }),
      className: 'modal-drawer',
      kind: 'task',
      entityId: taskId,
    });
  }
  try {
    const data = await api('GET', `/api/tasks/${encodeURIComponent(taskId)}`);
    if (!modalIs('task', taskId)) return;
    renderTaskDetail(data.task);
  } catch (error) {
    if (modalIs('task', taskId)) closeModal();
    toast(error.message, 'error');
  }
}

async function refreshTaskAfterMutation(taskId) {
  const refreshOffclock = state.actor?.kind === 'admin' ? loadOffclock({ silent: true }) : Promise.resolve();
  await Promise.all([loadTasks({ silent: true }), refreshOffclock]);
  if (modalIs('task', taskId)) await openTaskDetail(taskId, { refreshOnly: true });
}

function renderTaskDetail(task) {
  if (!modalIs('task', task.id)) return;
  const actor = state.actor;
  const isAdmin = actor.kind === 'admin';
  const isAssignee = actor.kind === 'agent' && task.assignee?.id === actor.id;
  const isCreator = actor.kind === 'member'
    ? task.createdBy?.kind === 'member' && task.createdBy?.userId === actor.userId
    : actor.kind === 'agent' && task.createdBy?.agentId === actor.id;
  // Agents cannot edit submitted requirements while a task is in review; an admin
  // can still edit details in review as an explicit exception, or reopen the task.
  const canEditMeta = isAdmin || (isCreator && task.status !== 'review');
  const canEditDeps = (isAdmin || isCreator) && ['open', 'in_progress', 'blocked'].includes(task.status);
  const canAddSubtask = ['open', 'in_progress', 'blocked'].includes(task.status);
  const leaseEntry = state.leaseTokens.get(task.id) || null;
  const activeLeaseForMe = isAssignee && (task.status === 'in_progress' || task.status === 'blocked') && task.leaseActive;
  const lease = leaseRemaining(task);
  const completed = task.status === 'done' || task.status === 'cancelled';

  document.getElementById('modal-title').textContent = task.title;
  const body = document.getElementById('modal-body');
  clearNode(body);

  // Hero
  const hero = el('div', { class: 'detail-hero' },
    el('div', { class: 'detail-badges' },
      kindBadge(task.kind),
      statusBadge(task.status),
      priorityBadge(task.priority),
      el('span', { class: 'chip mono', title: tr('task.idTitle'), text: shortId(task.id) }),
    ),
    task.description
      ? el('div', { class: 'detail-desc', text: task.description })
      : el('div', { class: 'form-hint', text: tr('detail.noDescription') }),
  );
  body.appendChild(hero);

  // Detail meta grid. Status codes and names stay verbatim; only the fixed
  // labels around them are translated.
  const metaGrid = el('div', { class: 'detail-grid' },
    detailMeta(tr('detail.assignee'), task.assignee ? task.assignee.name : tr('task.unassigned')),
    detailMeta(tr('detail.createdBy'), task.createdBy.kind === 'admin'
      ? tr('detail.createdByAdmin', { name: task.createdBy.name })
      : task.createdBy.kind === 'member'
        ? tr('detail.createdByMember', { name: task.createdBy.name })
        : task.createdBy.name),
    detailMeta(tr('detail.created'), fullTime(task.createdAt)),
    detailMeta(tr('detail.lastUpdated'), `${relativeTime(task.updatedAt)} · ${fullTime(task.updatedAt)}`),
    detailMeta(tr('detail.lease'), task.leaseExpiresAt ? `${task.leaseActive ? tr('detail.leaseActive', { time: lease }) : tr('detail.leaseInactive')} · ${tr('detail.leaseGeneration', { generation: task.leaseGeneration })}` : tr('detail.leaseNone')),
    detailMeta(tr('detail.reviewCompletion'), task.completedAt ? tr('detail.completedBy', { status: statusLabel(task.status), name: task.completedByName || tr('actor.admin'), time: fullTime(task.completedAt) }) : task.submittedAt ? tr('detail.submitted', { time: relativeTime(task.submittedAt) }) : tr('detail.notSubmitted')),
  );
  body.appendChild(metaGrid);

  // Actions + lease state
  const actionsSection = el('div', { class: 'modal-section' });
  actionsSection.appendChild(el('div', { class: 'section-title' }, tr('detail.actions')));
  const actionRow = el('div', { class: 'action-row' });
  const detailError = inlineErrorNode();
  actionsSection.appendChild(detailError);

  async function runAction(button, fn, successMessage) {
    setInlineError(detailError, '');
    await withBusy(button, async () => {
      try {
        await fn();
        if (successMessage) toast(successMessage, 'success');
      } catch (error) {
        setInlineError(detailError, error.message);
        toast(error.message, 'error');
      }
    });
  }

  if (isAdmin) {
    if (task.status === 'review') {
      actionRow.append(
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          disabled: !task.completionReady,
          title: task.completionReady ? tr('detail.approveTitle') : tr('detail.approveBlockedTitle'),
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, { body: { status: 'done', expectedLeaseGeneration: task.leaseGeneration } });
              await refreshTaskAfterMutation(task.id);
            }, tr('detail.approvedToast')),
          },
        }, tr('detail.approveDone')),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, { body: { status: 'open' } });
              forgetLease(task.id);
              await refreshTaskAfterMutation(task.id);
            }, tr('detail.reopenedToast')),
          },
        }, tr('detail.requestChanges')),
        el('button', {
          type: 'button',
          class: 'btn btn-danger',
          on: {
            click: (event) => {
              if (!window.confirm(tr('detail.cancelConfirm', { title: task.title }))) return;
              runAction(event.currentTarget, async () => {
                await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, { body: { status: 'cancelled' } });
                forgetLease(task.id);
                await refreshTaskAfterMutation(task.id);
              }, tr('detail.cancelledToast'));
            },
          },
        }, tr('detail.cancelTask')),
      );
    } else if (task.status === 'open') {
      actionRow.append(
        el('button', {
          type: 'button',
          class: 'btn btn-danger',
          on: {
            click: (event) => {
              if (!window.confirm(tr('detail.cancelConfirm', { title: task.title }))) return;
              runAction(event.currentTarget, async () => {
                await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, { body: { status: 'cancelled' } });
                await refreshTaskAfterMutation(task.id);
              }, tr('detail.cancelledToast'));
            },
          },
        }, tr('detail.cancelTask')),
      );
    } else if (task.status === 'in_progress' || task.status === 'blocked') {
      actionRow.append(
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              const next = task.status === 'in_progress' ? 'blocked' : 'in_progress';
              await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, { body: { status: next } });
              await refreshTaskAfterMutation(task.id);
            }, tr(task.status === 'in_progress' ? 'detail.blockedToast' : 'detail.resumedToast')),
          },
        }, tr(task.status === 'in_progress' ? 'detail.markBlocked' : 'detail.resume')),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/release`, { body: {} });
              forgetLease(task.id);
              await refreshTaskAfterMutation(task.id);
            }, tr('detail.releasedToast')),
          },
        }, tr('detail.releaseClaim')),
        el('button', {
          type: 'button',
          class: 'btn btn-danger',
          on: {
            click: (event) => {
              if (!window.confirm(tr('detail.cancelConfirm', { title: task.title }))) return;
              runAction(event.currentTarget, async () => {
                await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, { body: { status: 'cancelled' } });
                forgetLease(task.id);
                await refreshTaskAfterMutation(task.id);
              }, tr('detail.cancelledToast'));
            },
          },
        }, tr('detail.cancelTask')),
      );
    } else {
      actionRow.append(el('p', { class: 'form-hint', text: tr(completed ? 'detail.closedImmutable' : 'detail.noAdminActions') }));
    }
  } else if (actor.kind === 'agent') {
    if (task.status === 'open') {
      actionRow.append(
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              const data = await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/claim`, { body: {} });
              rememberLease(task.id, data.lease);
              await refreshTaskAfterMutation(task.id);
            }, tr('detail.claimedDetailToast')),
          },
        }, tr('detail.claimTask')),
      );
    } else if (activeLeaseForMe && leaseEntry) {
      // Agent lease actions continue below.
      actionRow.append(
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          disabled: !task.completionReady,
          title: task.completionReady ? tr('detail.submitReviewTitle') : tr('detail.submitReviewBlockedTitle'),
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, {
                body: { leaseToken: leaseEntry.token, status: 'review' },
              });
              forgetLease(task.id);
              await refreshTaskAfterMutation(task.id);
            }, tr('detail.submittedToast')),
          },
        }, tr('detail.submitReview')),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              const next = task.status === 'in_progress' ? 'blocked' : 'in_progress';
              await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, {
                body: { leaseToken: leaseEntry.token, status: next },
              });
              await refreshTaskAfterMutation(task.id);
            }, tr(task.status === 'in_progress' ? 'detail.blockedToast' : 'detail.resumedToast')),
          },
        }, tr(task.status === 'in_progress' ? 'detail.markBlocked' : 'detail.resume')),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          title: tr('detail.renewLeaseTitle'),
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              const data = await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/renew`, {
                body: { leaseToken: leaseEntry.token },
              });
              rememberLease(task.id, data.lease);
              await refreshTaskAfterMutation(task.id);
            }, tr('detail.renewedToast')),
          },
        }, tr('detail.renewLease')),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          on: {
            click: (event) => runAction(event.currentTarget, async () => {
              await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/release`, {
                body: { leaseToken: leaseEntry.token },
              });
              forgetLease(task.id);
              await refreshTaskAfterMutation(task.id);
            }, tr('detail.releasedToast')),
          },
        }, tr('detail.releaseClaim')),
      );
    } else if (task.status === 'review' && isAssignee) {
      actionRow.append(el('p', { class: 'form-hint', text: tr('detail.reviewWaitingAssignee') }));
    } else if (task.status === 'review') {
      actionRow.append(el('p', { class: 'form-hint', text: tr('detail.reviewWaitingOther') }));
    } else if (isAssignee && task.status !== 'done' && task.status !== 'cancelled') {
      actionRow.append(el('p', { class: 'form-hint', text: tr('detail.leaseNotHeld') }));
    } else if (task.status === 'blocked' || task.status === 'in_progress') {
      actionRow.append(el('p', { class: 'form-hint', text: tr('detail.assignedToOther', { name: task.assignee?.name || tr('actor.agent') }) }));
    } else if (!completed) {
      actionRow.append(el('p', { class: 'form-hint', text: tr('detail.noAgentActions') }));
    }
  } else if (actor.kind === 'member') {
    actionRow.append(el('p', { class: 'form-hint', text: tr('detail.memberActionsHint') }));
  }
  if (actionRow.childNodes.length > 0) actionsSection.appendChild(actionRow);

  if (activeLeaseForMe && leaseEntry) {
    actionsSection.appendChild(
      el('div', { class: 'lease-box', style: null },
        el('strong', { text: tr('detail.leaseHeld', { generation: leaseEntry.generation, remaining: lease || tr('detail.leaseHeldExpiring') }) }),
        el('span', {}, tr('detail.leaseHeldNote')),
        el('code', { text: leaseEntry.token }),
      ),
    );
  } else if (isAssignee && task.status === 'review') {
    actionsSection.appendChild(
      el('div', { class: 'lease-box is-warn' },
        el('strong', { text: tr('detail.leaseClearedReview') }),
        el('span', { text: tr('detail.leaseClearedReviewNote') }),
      ),
    );
  } else if (isAssignee && activeLeaseForMe && !leaseEntry) {
    actionsSection.appendChild(
      el('div', { class: 'lease-box is-warn' },
        el('strong', { text: tr('detail.leaseNotHeldBox') }),
        el('span', { text: tr('detail.leaseNotHeldBoxNote') }),
      ),
    );
  } else if (isAssignee && ['in_progress', 'blocked'].includes(task.status) && !task.leaseActive) {
    actionsSection.appendChild(
      el('div', { class: 'lease-box is-warn' },
        el('strong', { text: tr('detail.leaseInactiveBox') }),
        el('span', { text: tr('detail.leaseInactiveBoxNote') }),
      ),
    );
  }
  body.appendChild(actionsSection);

  // Completion gate
  const blockerTotal = task.blockers.children.length + task.blockers.dependencies.length;
  const blockersBox = el('div', { class: `blockers-box${blockerTotal === 0 ? ' is-clear' : ''}` });
  if (blockerTotal === 0) {
    blockersBox.append(el('strong', { text: tr('detail.gatesClear') }), el('span', { text: tr('detail.gatesClearNote') }));
  } else {
    blockersBox.append(el('strong', { text: tr('detail.gatesBlocked') }));
    const list = el('ul', { class: 'blocker-list' });
    for (const blocker of [...task.blockers.children, ...task.blockers.dependencies]) {
      list.appendChild(
        el('li', { class: 'blocker-item' },
          statusBadge(blocker.status),
          el('button', { type: 'button', on: { click: () => openTaskDetail(blocker.id) } }, blocker.title),
        ),
      );
    }
    blockersBox.append(list);
  }
  body.appendChild(el('div', { class: 'modal-section' }, blockersBox));

  // Progress + notes
  const progressSection = el('div', { class: 'modal-section' });
  progressSection.appendChild(el('div', { class: 'section-title' }, el('span', { text: tr('detail.progress') }), el('span', { class: 'progress-percent', text: `${task.progress}%` })));
  progressSection.appendChild(el('progress', { value: task.progress, max: 100, 'aria-label': tr('task.progressLabel', { percent: task.progress }) }));
  const canPostProgress = !completed && (isAdmin || (activeLeaseForMe && leaseEntry));
  if (canPostProgress) {
    const noteArea = el('textarea', { class: 'textarea', rows: 2, maxlength: 4000, placeholder: tr('detail.progressNotePlaceholder'), 'aria-label': tr('detail.progressNoteLabel') });
    const progressInput = el('input', { type: 'number', class: 'input', min: 0, max: 100, step: 1, value: String(task.progress), 'aria-label': tr('detail.progressPercentLabel') });
    progressInput.disabled = task.status === 'review';
    const progressError = inlineErrorNode();
    const progressForm = el('form', { class: 'progress-form', autocomplete: 'off' },
      el('div', { class: 'form-grid' },
        el('div', { class: 'form-row span-2' },
          el('label', { class: 'field-label', text: tr(task.status === 'review' ? 'detail.reviewNoteLabel' : 'detail.progressNoteLabel') }),
          noteArea,
        ),
        task.status !== 'review'
          ? el('div', { class: 'form-row' },
              el('label', { class: 'field-label', text: tr('detail.progressPercentLabel') }),
              progressInput,
            )
          : null,
      ),
      progressError,
      el('div', { class: 'form-actions' },
        el('button', { type: 'submit', class: 'btn btn-secondary btn-small' }, tr('detail.addUpdate')),
      ),
    );
    progressForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      setInlineError(progressError, '');
      const message = noteArea.value.trim();
      if (!message) {
        setInlineError(progressError, tr('detail.progressNoteRequired'));
        noteArea.focus();
        return;
      }
      const percent = Number(progressInput.value);
      if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
        setInlineError(progressError, tr('detail.progressPercentInvalid'));
        return;
      }
      const submit = progressForm.querySelector('button[type="submit"]');
      await withBusy(submit, async () => {
        try {
          if (isAdmin) {
            await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, {
              body: { note: message, progress: task.status === 'review' ? 100 : percent },
            });
          } else {
            await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/progress`, {
              body: { leaseToken: leaseEntry.token, message, ...(task.status === 'review' ? {} : { progress: percent }) },
            });
          }
          toast(tr('detail.progressUpdatedToast'), 'success');
          await refreshTaskAfterMutation(task.id);
        } catch (error) {
          setInlineError(progressError, error.message);
        }
      });
    });
    progressSection.appendChild(el('div', { class: 'modal-section' }, progressForm));
  } else if (!completed) {
    progressSection.appendChild(el('p', { class: 'form-hint', text: isAdmin ? '' : tr('detail.progressHint') }));
  }
  if (task.progressLog.length === 0) {
    progressSection.appendChild(el('p', { class: 'form-hint', text: tr('detail.noProgressNotes') }));
  } else {
    const log = el('div', { class: 'progress-log' });
    for (const entry of task.progressLog) {
      log.appendChild(
        el('div', { class: 'log-item' },
          el('div', { class: 'log-head' },
            el('strong', { text: entry.actor.name }),
            entry.progress !== null ? pill(`${entry.progress}%`, 'pill-accent') : null,
            el('span', { title: fullTime(entry.createdAt), text: relativeTime(entry.createdAt) }),
          ),
          el('div', { class: 'log-body', text: entry.message }),
        ),
      );
    }
    progressSection.appendChild(log);
  }
  body.appendChild(progressSection);

  // Subtasks
  const subtaskSection = el('div', { class: 'modal-section' });
  subtaskSection.appendChild(el('div', { class: 'section-title' }, el('span', { text: tr('detail.subtasks', { count: task.children.length }) })));
  if (task.children.length === 0) {
    subtaskSection.appendChild(el('p', { class: 'form-hint', text: tr('detail.noSubtasks') }));
  } else {
    const list = el('div', { class: 'sublist' });
    for (const child of task.children) {
      list.appendChild(
        el('div', { class: 'subitem' },
          el('div', { class: 'subitem-main' },
            el('button', { type: 'button', class: 'subitem-title-btn', on: { click: () => openTaskDetail(child.id) } }, child.title),
            el('span', { class: 'subitem-sub', text: tr('detail.subtaskMeta', { assignee: child.assignee ? child.assignee.name : tr('task.unassigned'), percent: child.progress, blocked: child.unfinishedDependencyCount ? tr(pluralKey('detail.subtaskMetaBlocked', child.unfinishedDependencyCount), { count: child.unfinishedDependencyCount }) : '' }) }),
          ),
          el('div', { class: 'subitem-side' }, statusBadge(child.status)),
        ),
      );
    }
    subtaskSection.appendChild(list);
  }
  if (canAddSubtask) {
    const subTitle = el('input', { type: 'text', class: 'input', placeholder: tr('detail.newSubtaskPlaceholder'), maxlength: 200, 'aria-label': tr('detail.newSubtaskLabel') });
    const subError = inlineErrorNode();
    const subForm = el('form', { class: 'inline-form', autocomplete: 'off' },
      subTitle,
      el('button', { type: 'submit', class: 'btn btn-secondary btn-small' }, tr('detail.addSubtask')),
    );
    subForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      setInlineError(subError, '');
      const title = subTitle.value.trim();
      if (!title) {
        setInlineError(subError, tr('detail.subtaskTitleRequired'));
        subTitle.focus();
        return;
      }
      const submit = subForm.querySelector('button[type="submit"]');
      await withBusy(submit, async () => {
        try {
          await api('POST', '/api/tasks', {
            body: { kind: 'task', parentId: task.id, title },
            idempotencyKey: makeIdempotencyKey(),
          });
          toast(tr('detail.subtaskAddedToast'), 'success');
          await refreshTaskAfterMutation(task.id);
        } catch (error) {
          setInlineError(subError, error.message);
        }
      });
    });
    subtaskSection.appendChild(subForm);
    subtaskSection.appendChild(subError);
  } else if (!completed) {
    subtaskSection.appendChild(el('p', { class: 'form-hint', text: tr('detail.subtaskLockedHint') }));
  }
  body.appendChild(subtaskSection);

  // Dependencies
  const depSection = el('div', { class: 'modal-section' });
  depSection.appendChild(el('div', { class: 'section-title' }, el('span', { text: tr('detail.dependencies', { count: task.dependencies.length }) })));
  if (task.dependencies.length === 0) {
    depSection.appendChild(el('p', { class: 'form-hint', text: tr('detail.noDependencies') }));
  } else {
    const list = el('div', { class: 'sublist' });
    for (const dep of task.dependencies) {
      list.appendChild(
        el('div', { class: 'subitem' },
          el('div', { class: 'subitem-main' },
            el('button', { type: 'button', class: 'subitem-title-btn', on: { click: () => openTaskDetail(dep.id) } }, dep.title),
            el('span', { class: 'subitem-sub', text: tr(dep.status === 'done' || dep.status === 'cancelled' ? 'detail.dependencyFinished' : 'detail.dependencyUnfinished') }),
          ),
          el('div', { class: 'subitem-side' },
            statusBadge(dep.status),
            canEditDeps
              ? el('button', {
                  type: 'button',
                  class: 'btn btn-ghost btn-small',
                  title: tr('detail.removeDependency'),
                  on: {
                    click: async (event) => {
                      const button = event.currentTarget;
                      setInlineError(detailError, '');
                      await withBusy(button, async () => {
                        try {
                          await api('DELETE', `/api/tasks/${encodeURIComponent(task.id)}/dependencies/${encodeURIComponent(dep.id)}`);
                          toast(tr('detail.dependencyRemovedToast'), 'success');
                          await refreshTaskAfterMutation(task.id);
                        } catch (error) {
                          setInlineError(detailError, error.message);
                        }
                      });
                    },
                  },
                }, tr('detail.remove'))
              : null,
          ),
        ),
      );
    }
    depSection.appendChild(list);
  }
  if (canEditDeps) {
    const existingIds = new Set(task.dependencies.map((dep) => dep.id));
    const candidates = state.tasks.filter((candidate) => candidate.id !== task.id && !existingIds.has(candidate.id));
    if (candidates.length > 0) {
      const depSelect = el('select', { class: 'select', 'aria-label': tr('detail.dependOnLabel') },
        el('option', { value: '' }, tr('detail.chooseDependency')),
        ...candidates.map((candidate) => el('option', { value: candidate.id }, `${statusLabel(candidate.status)} · ${candidate.title}`)),
      );
      const depError = inlineErrorNode();
      const depForm = el('form', { class: 'inline-form', autocomplete: 'off' },
        depSelect,
        el('button', { type: 'submit', class: 'btn btn-secondary btn-small' }, tr('detail.addDependency')),
      );
      depForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        setInlineError(depError, '');
        if (!depSelect.value) {
          setInlineError(depError, tr('detail.chooseTaskFirst'));
          return;
        }
        const submit = depForm.querySelector('button[type="submit"]');
        await withBusy(submit, async () => {
          try {
            await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/dependencies`, { body: { dependsOn: [depSelect.value] } });
            toast(tr('detail.dependencyAddedToast'), 'success');
            await refreshTaskAfterMutation(task.id);
          } catch (error) {
            setInlineError(depError, error.message);
          }
        });
      });
      depSection.appendChild(depForm);
      depSection.appendChild(depError);
    } else {
      depSection.appendChild(el('p', { class: 'form-hint', text: tr('detail.noDependencyCandidates') }));
    }
  } else if (!completed && task.status === 'review') {
    depSection.appendChild(el('p', { class: 'form-hint', text: tr('detail.dependenciesLocked') }));
  } else if (!isAdmin && !isCreator) {
    depSection.appendChild(el('p', { class: 'form-hint', text: tr('detail.dependenciesCreatorOnly') }));
  }
  body.appendChild(depSection);

  // Linked mail
  if (task.messages.length > 0) {
    const mailSection = el('div', { class: 'modal-section' });
    mailSection.appendChild(el('div', { class: 'section-title' }, el('span', { text: tr('detail.linkedMail', { count: task.messages.length }) })));
    const miniList = el('div', { class: 'mini-message-list' });
    for (const msg of task.messages) {
      miniList.appendChild(
        el('button', { type: 'button', class: 'mini-message', on: { click: () => openMessageModal(msg.id) } },
          el('span', { text: `${msg.from.name} → ${msg.to.name}: ${msg.subject}` }),
          msg.status === 'pending' ? pill(tr('detail.pendingAck'), 'pill-warn') : pill(tr('detail.acked'), 'pill-good'),
        ),
      );
    }
    mailSection.appendChild(miniList);
    body.appendChild(mailSection);
  }

  // Metadata editor
  if (canEditMeta && !completed) {
    const editTitle = el('input', { type: 'text', class: 'input', maxlength: 200, value: task.title, 'aria-label': tr('detail.titleLabel') });
    const editDesc = el('textarea', { class: 'textarea', maxlength: 20000, rows: 3, 'aria-label': tr('detail.descriptionLabel') }, task.description);
    const editPriority = el('select', { class: 'select', 'aria-label': tr('detail.priorityLabel') },
      el('option', { value: 'low' }, tr('priority.low')),
      el('option', { value: 'normal' }, tr('priority.normal')),
      el('option', { value: 'high' }, tr('priority.high')),
    );
    editPriority.value = task.priority;
    const editError = inlineErrorNode();
    const editForm = el('form', { autocomplete: 'off' },
      el('div', { class: 'form-row' },
        el('label', { class: 'field-label', text: tr('detail.titleLabel') }),
        editTitle,
      ),
      el('div', { class: 'form-row' },
        el('label', { class: 'field-label', text: tr('detail.descriptionLabel') }),
        editDesc,
      ),
      el('div', { class: 'form-row' },
        el('label', { class: 'field-label', text: tr('detail.priorityLabel') }),
        editPriority,
      ),
      editError,
      el('div', { class: 'form-actions' },
        el('button', { type: 'submit', class: 'btn btn-secondary btn-small' }, tr('detail.saveDetails')),
      ),
    );
    editForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      setInlineError(editError, '');
      const submit = editForm.querySelector('button[type="submit"]');
      await withBusy(submit, async () => {
        try {
          await api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, {
            body: { title: editTitle.value.trim(), description: editDesc.value, priority: editPriority.value },
          });
          toast(tr('detail.updatedToast'), 'success');
          await refreshTaskAfterMutation(task.id);
        } catch (error) {
          setInlineError(editError, error.message);
        }
      });
    });
    const details = el('details', { class: 'details-panel' },
      el('summary', { text: tr('detail.editDetails') }),
      el('div', { class: 'details-panel-body' }, editForm),
    );
    body.appendChild(el('div', { class: 'modal-section' }, details));
  }
}

function detailMeta(label, value) {
  return el('div', { class: 'detail-meta-item' },
    el('div', { class: 'detail-meta-label', text: label }),
    el('div', { class: 'detail-meta-value', text: value }),
  );
}

// ---------------------------------------------------------------------------
// Human members (admin-only invite/create/registration decisions)
// ---------------------------------------------------------------------------

async function loadMembers({ silent = false } = {}) {
  try {
    const data = await api('GET', '/api/members');
    state.members = data.members || [];
    renderMembers();
  } catch (error) {
    if (!silent) toast(error.message, 'error');
  }
}

async function decideMember(member, action, button) {
  if (state.actor?.kind !== 'admin') return;
  if (action !== 'approve' && action !== 'reject') return;
  await withBusy(button, async () => {
    try {
      await api('POST', `/api/members/${encodeURIComponent(member.id)}/${action}`);
      await loadMembers({ silent: true });
      toast(
        tr(action === 'approve' ? 'members.approvedToast' : 'members.rejectedToast', { name: member.username }),
        action === 'approve' ? 'success' : 'info',
      );
    } catch (error) {
      toast(error.message, 'error');
    }
  });
}

function renderMembers() {
  const list = document.getElementById('members-list');
  const count = document.getElementById('members-count');
  if (!list || !count) return;
  const members = state.members || [];
  count.textContent = String(members.length);
  const pendingCount = members.filter((member) => member.status === 'pending').length;
  const pendingNode = document.getElementById('members-pending-count');
  if (pendingNode) {
    pendingNode.hidden = pendingCount === 0;
    pendingNode.textContent = pendingCount > 0 ? tr('members.pendingBadge', { count: pendingCount }) : '';
  }
  clearNode(list);
  if (members.length === 0) {
    list.appendChild(el('div', { class: 'agents-empty' }, tr('members.empty')));
    return;
  }
  const statusRank = { pending: 0, active: 1, invited: 2, disabled: 3 };
  const ordered = [...members].sort((a, b) => {
    const rank = (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9);
    if (rank !== 0) return rank;
    return a.username.localeCompare(b.username, undefined, { sensitivity: 'base' });
  });
  const sessionUsername = (state.session?.username || (state.actor?.kind === 'member' ? state.actor.name : '') || '').toLowerCase();
  for (const member of ordered) {
    const isSelf = member.username.toLowerCase() === sessionUsername;
    const roleLabel = tr(member.role === 'admin' ? 'members.roleAdmin' : 'members.roleMember');
    const statusKey = {
      active: 'members.statusActive',
      invited: 'members.statusInvited',
      pending: 'members.statusPending',
      disabled: 'members.statusRejected',
    }[member.status] || 'members.statusDisabled';
    const canDecide = state.actor?.kind === 'admin' && member.status === 'pending';
    list.appendChild(
      el('article', {
        class: `member-card${member.role === 'member' ? ' member-card-regular' : ''}${member.status === 'pending' ? ' member-card-pending' : ''}`,
        dataset: { username: member.username, role: member.role, status: member.status, userId: member.id },
      },
        avatar(member.username),
        el('div', { class: 'member-info' },
          el('div', { class: 'member-name-row' },
            el('span', { class: 'member-name', text: member.username }),
            pill(roleLabel, member.role === 'admin' ? 'pill-accent' : 'pill-neutral'),
            isSelf ? pill(tr('members.you'), 'pill-good') : null,
            member.status !== 'active' ? pill(tr(statusKey), member.status === 'pending' ? 'pill-warn' : 'pill-neutral') : null,
          ),
          el('div', { class: 'member-meta' },
            el('span', { title: fullTime(member.createdAt), text: tr('members.createdAt', { time: relativeTime(member.createdAt) }) }),
            member.displayName && member.displayName !== member.username ? el('span', { text: member.displayName }) : null,
          ),
        ),
        canDecide
          ? el('div', { class: 'member-actions' },
              el('button', {
                id: `member-approve-${member.id}`,
                type: 'button',
                class: 'btn btn-primary btn-small member-approve',
                dataset: { action: 'approve', userId: member.id },
                'aria-label': `${tr('members.approve')} ${member.username}`,
                on: { click: (event) => { void decideMember(member, 'approve', event.currentTarget); } },
              }, tr('members.approve')),
              el('button', {
                id: `member-reject-${member.id}`,
                type: 'button',
                class: 'btn btn-secondary btn-small member-reject',
                dataset: { action: 'reject', userId: member.id },
                'aria-label': `${tr('members.reject')} ${member.username}`,
                on: { click: (event) => { void decideMember(member, 'reject', event.currentTarget); } },
              }, tr('members.reject')),
            )
          : null,
      ),
    );
  }
}

function openInviteCodeModal(member, invite) {
  let tokenRef = invite.token;
  const close = () => {
    tokenRef = '';
    closeModal();
  };
  const body = [
    el('div', { class: 'token-warning' },
      el('strong', { text: tr('members.inviteCreatedWarning', { name: member.username }) }),
    ),
    el('div', { class: 'section-title' }, tr('members.inviteTokenTitle')),
    el('div', { class: 'token-box' },
      el('code', { id: 'invite-token', text: invite.token }),
      el('button', { type: 'button', class: 'btn btn-small', on: { click: () => copyText(tokenRef, tr('members.inviteCopied')) } }, tr('common.copy')),
    ),
    el('p', { class: 'form-hint' }, tr('members.inviteAcceptHint')),
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', class: 'btn btn-primary', on: { click: () => copyText(tokenRef, tr('members.inviteCopied')) } }, tr('members.copyInvite')),
      el('button', { type: 'button', class: 'btn btn-secondary', on: { click: close } }, tr('members.close')),
    ),
  ];
  openModal({ title: tr('members.inviteCreatedTitle'), body, kind: 'invite-code', onClose: () => { tokenRef = ''; } });
}

function openInviteMemberModal() {
  if (state.actor?.kind !== 'admin') return;
  const usernameInput = el('input', {
    id: 'invite-username',
    type: 'text',
    class: 'input',
    maxlength: 64,
    placeholder: tr('members.inviteUsernamePlaceholder'),
    autocomplete: 'off',
    spellcheck: 'false',
    required: true,
  });
  const passwordInput = el('input', {
    id: 'invite-password',
    type: 'password',
    class: 'input',
    placeholder: tr('members.invitePasswordPlaceholder'),
    autocomplete: 'new-password',
  });
  const errorNode = inlineErrorNode();
  const form = el('form', { id: 'invite-form', autocomplete: 'off' },
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('members.inviteUsernameLabel') }),
      usernameInput,
      el('p', { class: 'field-help' }, tr('members.inviteUsernameHelp')),
    ),
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('members.invitePasswordLabel') }),
      passwordInput,
      el('p', { class: 'field-help' }, tr('members.invitePasswordHelp')),
    ),
    errorNode,
    el('div', { class: 'form-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary', on: { click: closeModal } }, tr('common.cancel')),
      el('button', { id: 'invite-submit', type: 'submit', class: 'btn btn-primary' }, tr('members.inviteSubmit')),
    ),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setInlineError(errorNode, '');
    const username = usernameInput.value.trim();
    if (!username) {
      setInlineError(errorNode, tr('members.usernameRequired'));
      usernameInput.focus();
      return;
    }
    const body = { username };
    if (passwordInput.value) body.password = passwordInput.value;
    const submit = form.querySelector('button[type="submit"]');
    await withBusy(submit, async () => {
      try {
        const data = await api('POST', '/api/members', { body });
        passwordInput.value = '';
        closeModal();
        await loadMembers({ silent: true });
        if (data.invite) openInviteCodeModal(data.member, data.invite);
        else toast(tr('members.createdToast', { name: data.member.username }), 'success');
      } catch (error) {
        setInlineError(errorNode, error.message);
      }
    });
  });
  openModal({ title: tr('members.inviteTitle'), body: form, className: 'modal-narrow', kind: 'invite-member' });
}

// ---------------------------------------------------------------------------
// Agents + mail
// ---------------------------------------------------------------------------

async function loadAgents({ silent = false } = {}) {
  try {
    const data = await api('GET', '/api/agents');
    state.agents = data.agents || [];
    renderAgents();
    renderInboxBadge();
  } catch (error) {
    if (!silent) toast(error.message, 'error');
  }
}

function renderAgents() {
  const list = document.getElementById('agents-list');
  const count = document.getElementById('agents-count');
  if (!list || !count) return;
  count.textContent = String(state.agents.length);
  clearNode(list);
  if (state.agents.length === 0) {
    const empty = el('div', { class: 'agents-empty' },
      el('span', { class: 'empty-icon', 'aria-hidden': 'true', text: '☺' }),
      el('span', { text: tr(state.actor?.kind === 'admin' ? 'agents.emptyAdmin' : 'agents.emptyOther') }),
    );
    if (state.actor?.kind === 'admin') {
      empty.appendChild(el('button', { type: 'button', class: 'btn btn-primary btn-small', on: { click: openRegisterModal } }, tr('agents.registerFirst')));
    }
    list.appendChild(empty);
    return;
  }
  const isAdmin = state.actor?.kind === 'admin';
  for (const agent of state.agents) {
    const activeCount = state.tasks.filter((task) => task.assignee?.id === agent.id && !['done', 'cancelled'].includes(task.status)).length;
    const isSelf = state.actor?.kind === 'agent' && state.actor.id === agent.id;
    const seenText = agent.lastSeenAt ? `${agent.online ? tr('agents.online') : tr('agents.lastSeen')} · ${relativeTime(agent.lastSeenAt)}` : tr('agents.noCheckIn');
    const card = el('article', { class: `agent-card${isSelf ? ' agent-self' : ''}` },
      el('div', { class: 'agent-top' },
        avatar(agent.name, true),
        el('div', { class: 'agent-info' },
          el('div', { class: 'agent-name-row' },
            el('span', { class: 'agent-name', text: agent.name }),
            isSelf ? pill(tr('agents.you'), 'pill-accent') : null,
            el('span', { class: `status-dot${agent.online ? ' is-online' : ''}`, title: tr(agent.online ? 'agents.checkedInTitle' : 'agents.noRecentCheckIn') }),
          ),
          el('div', { class: 'agent-role', text: agent.role }),
        ),
      ),
      agent.description ? el('div', { class: 'agent-desc', text: agent.description }) : null,
      el('div', { class: 'agent-meta' },
        el('span', { text: tr(pluralKey('agents.activeTasks', activeCount), { count: activeCount }) }),
        el('span', { text: seenText, title: fullTime(agent.lastSeenAt) }),
        el('span', { class: 'mono', title: agent.id, text: shortId(agent.id) }),
      ),
      isAdmin
        ? el('div', { class: 'agent-actions' },
            el('button', {
              type: 'button',
              class: 'btn btn-ghost btn-small',
              on: {
                click: async (event) => {
                  if (!window.confirm(tr('agents.rotateConfirm', { name: agent.name }))) return;
                  const button = event.currentTarget;
                  await withBusy(button, async () => {
                    try {
                      const data = await api('POST', `/api/agents/${encodeURIComponent(agent.id)}/rotate-token`, { body: {} });
                      await loadAgents({ silent: true });
                      await openTokenModal({ agent: data.agent, token: data.token, mode: 'rotated' });
                    } catch (error) {
                      toast(error.message, 'error');
                    }
                  });
                },
              },
            }, tr('agents.rotateToken')),
          )
        : null,
    );
    list.appendChild(card);
  }
}

function openRegisterModal() {
  if (state.actor?.kind !== 'admin') return;
  const nameInput = el('input', { type: 'text', class: 'input', maxlength: 40, placeholder: tr('register.namePlaceholder'), required: true });
  const roleInput = el('input', { type: 'text', class: 'input', maxlength: 80, value: 'worker' });
  const descInput = el('textarea', { class: 'textarea', maxlength: 500, rows: 2, placeholder: tr('register.descriptionPlaceholder') });
  const errorNode = inlineErrorNode();
  const form = el('form', { autocomplete: 'off' },
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('register.nameLabel') }),
      nameInput,
      el('p', { class: 'field-help' }, tr('register.nameHelp')),
    ),
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('register.roleLabel') }),
      roleInput,
    ),
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('register.descriptionLabel') }),
      descInput,
    ),
    errorNode,
    el('div', { class: 'form-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary', on: { click: closeModal } }, tr('common.cancel')),
      el('button', { type: 'submit', class: 'btn btn-primary' }, tr('register.submit')),
    ),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setInlineError(errorNode, '');
    const name = nameInput.value.trim();
    if (!name) {
      setInlineError(errorNode, tr('register.nameRequired'));
      nameInput.focus();
      return;
    }
    const submit = form.querySelector('button[type="submit"]');
    await withBusy(submit, async () => {
      try {
        const data = await api('POST', '/api/agents/register', {
          body: { name, role: roleInput.value.trim() || 'worker', description: descInput.value.trim() },
        });
        closeModal();
        await loadAgents({ silent: true });
        await openTokenModal({ agent: data.agent, token: data.token, mode: 'created' });
      } catch (error) {
        setInlineError(errorNode, error.message);
      }
    });
  });
  openModal({ title: tr('register.title'), body: form, className: 'modal-narrow', kind: 'register-agent' });
}

function buildMcpConfig(token) {
  const env = {
    OFFCLOCK_BOARD_URL: window.location.origin,
    OFFCLOCK_AGENT_TOKEN: token,
  };
  if (state.workspaceId && state.workspaceId !== DEFAULT_WORKSPACE_ID) {
    env.OFFCLOCK_WORKSPACE = state.workspaceId;
  }
  return {
    mcpServers: {
      offclock: {
        command: 'node',
        args: [state.setup?.mcpServerPath || 'src/mcp-server.ts'],
        env,
      },
    },
  };
}

async function ensureSetup() {
  if (state.setup) return state.setup;
  if (state.actor?.kind === 'admin') await loadSetup({ silent: true });
  return state.setup;
}

async function openTokenModal({ agent, token, mode }) {
  await ensureSetup();
  const config = buildMcpConfig(token);
  const configText = JSON.stringify(config, null, 2);
  const warningText = tr(mode === 'rotated' ? 'token.warningRotated' : 'token.warningCreated', { name: agent.name });

  let tokenRef = token;
  const close = () => {
    tokenRef = '';
    closeModal();
  };
  const tokenCode = el('code', { text: token });
  const configPre = el('pre', { class: 'config-block', text: configText });
  const body = [
    el('div', { class: 'token-warning' },
      el('strong', { text: warningText }),
      el('br'),
      tr('token.warningNote'),
    ),
    el('div', { class: 'section-title' }, tr('token.tokenTitle')),
    el('div', { class: 'token-box' },
      tokenCode,
      el('button', { type: 'button', class: 'btn btn-small', on: { click: () => copyText(tokenRef, tr('token.copied')) } }, tr('token.copy')),
    ),
    el('div', { class: 'section-title' }, tr('token.configTitle')),
    configPre,
    el('p', { class: 'form-hint' }, tr('token.configHint')),
    el('div', { class: 'modal-actions' },
      el('button', { type: 'button', class: 'btn btn-primary', on: { click: () => copyText(configText, tr('token.configCopied')) } }, tr('token.copyConfig')),
      el('button', { type: 'button', class: 'btn btn-secondary', on: { click: close } }, tr('token.close')),
    ),
  ];
  openModal({ title: tr(mode === 'rotated' ? 'token.titleRotated' : 'token.titleCreated'), body, kind: 'token', onClose: () => { tokenRef = ''; } });
}

function effectiveMailBox() {
  if (state.actor?.kind === 'admin') return 'all';
  return state.mail.box || 'inbox';
}

async function loadMessages({ silent = false } = {}) {
  try {
    const box = effectiveMailBox();
    state.mail.box = box;
    const params = new URLSearchParams();
    params.set('box', box);
    if (state.mail.pendingOnly) params.set('unacknowledged', 'true');
    params.set('limit', '200');
    const data = await api('GET', `/api/messages?${params.toString()}`);
    state.messages = data.messages || [];
    renderMessages();
  } catch (error) {
    if (!silent) toast(error.message, 'error');
  }
}

function renderMailControls() {
  const controls = document.getElementById('mail-controls');
  clearNode(controls);
  const tabs = state.actor?.kind === 'admin'
    ? [{ id: 'all', label: tr('mail.tabAll') }]
    : [{ id: 'inbox', label: tr('mail.tabInbox') }, { id: 'sent', label: tr('mail.tabSent') }, { id: 'all', label: tr('mail.tabAllShort') }];
  const activeBox = effectiveMailBox();
  const tabGroup = el('div', { class: 'mail-tabs', role: 'tablist', 'aria-label': tr('mail.mailboxLabel') });
  for (const tab of tabs) {
    tabGroup.appendChild(
      el('button', {
        type: 'button',
        class: `tab-btn${tab.id === activeBox ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': tab.id === activeBox ? 'true' : 'false',
        on: {
          click: () => {
            state.mail.box = tab.id;
            loadMessages();
          },
        },
      }, tab.label),
    );
  }
  const pendingCheckbox = el('input', { type: 'checkbox', class: 'checkbox', checked: state.mail.pendingOnly });
  pendingCheckbox.addEventListener('change', () => {
    state.mail.pendingOnly = pendingCheckbox.checked;
    loadMessages();
  });
  controls.append(
    tabGroup,
    el('label', { class: 'checkbox-label' }, pendingCheckbox, tr('mail.pendingOnly')),
  );
}

function renderMessages() {
  renderMailControls();
  const list = document.getElementById('messages-list');
  const notice = document.getElementById('mail-notice');
  clearNode(list);
  clearNode(notice);
  notice.hidden = true;

  if (state.actor?.kind === 'agent' && state.inbox?.pendingCount > 0) {
    notice.hidden = false;
    notice.className = 'callout callout-warn';
    notice.textContent = tr(pluralKey('mail.noticePending', state.inbox.pendingCount), { count: state.inbox.pendingCount });
  } else if (state.actor?.kind === 'admin') {
    notice.hidden = false;
    notice.className = 'callout callout-info';
    notice.textContent = tr('mail.noticeAdmin');
  }

  if (state.messages.length === 0) {
    const box = effectiveMailBox();
    let text = tr('mail.emptyDefault');
    if (state.mail.pendingOnly) text = tr('mail.emptyPending');
    else if (box === 'inbox') text = tr('mail.emptyInbox');
    else if (box === 'sent') text = tr('mail.emptySent');
    list.appendChild(el('div', { class: 'messages-empty', text }));
    return;
  }

  const selfId = state.actor?.kind === 'agent' ? state.actor.id : null;
  for (const msg of state.messages) {
    const pending = msg.status === 'pending';
    const task = msg.taskId ? taskById(msg.taskId) : null;
    const snippet = msg.body.replace(/\s+/g, ' ').trim().slice(0, 170);
    const card = el('button', {
      type: 'button',
      class: `message-card${pending ? ' is-pending' : ''}`,
      on: { click: () => openMessageModal(msg.id) },
    },
    el('div', { class: 'message-top' },
      el('div', {},
        el('div', { class: 'message-route' },
          el('strong', { text: `${msg.from.name}${msg.from.kind === 'admin' ? tr('mail.adminSuffix') : ''}` }),
          '→',
          el('strong', { text: `${msg.to.name}${selfId && msg.to.agentId === selfId ? tr('mail.youSuffix') : ''}` }),
        ),
        el('div', { class: 'message-subject', text: msg.subject }),
      ),
      pending ? pill(tr('mail.awaitingAck'), 'pill-warn') : pill(tr('mail.acknowledged'), 'pill-good'),
    ),
    el('div', { class: 'message-snippet', text: snippet || tr('mail.noBody') }),
    el('div', { class: 'message-meta' },
      el('span', { title: fullTime(msg.createdAt), text: relativeTime(msg.createdAt) }),
      el('span', { class: 'mono', title: msg.threadId, text: tr('mail.thread', { id: shortId(msg.threadId) }) }),
      task ? el('span', { class: 'chip', text: tr('mail.taskRef', { title: task.title }) }) : (msg.taskId ? el('span', { class: 'chip', text: tr('mail.taskRefShort', { id: shortId(msg.taskId) }) }) : null),
      msg.ackedAt ? el('span', { text: tr('mail.ackedBy', { name: msg.ackedBy?.name || tr('mail.ackedByFallback'), time: relativeTime(msg.ackedAt) }) }) : null,
    ));
    list.appendChild(card);
  }
}

async function openMessageModal(messageId) {
  openModal({
    title: tr('common.title'),
    body: el('p', { class: 'form-hint', text: tr('common.loadingMessage') }),
    kind: 'message',
    entityId: messageId,
  });
  try {
    const data = await api('GET', `/api/messages/${encodeURIComponent(messageId)}`);
    if (!modalIs('message', messageId)) return;
    renderMessageDetail(data.message);
  } catch (error) {
    if (modalIs('message', messageId)) closeModal();
    toast(error.message, 'error');
  }
}

function replyTargetFor(message) {
  if (state.actor?.kind === 'admin') {
    return message.from.kind === 'agent' ? message.from.agentId : null;
  }
  if (message.from.kind === 'agent' && message.from.agentId !== state.actor?.id) return message.from.agentId;
  return null;
}

function renderMessageDetail(message) {
  if (!modalIs('message', message.id)) return;
  document.getElementById('modal-title').textContent = message.subject;
  const body = document.getElementById('modal-body');
  clearNode(body);
  const task = message.taskId ? taskById(message.taskId) : null;
  const isRecipientAgent = state.actor?.kind === 'agent' && message.to.agentId === state.actor.id;
  const pending = message.status === 'pending';

  appendChildren(body, [
    el('div', { class: 'detail-badges' },
      pending ? pill(tr('mail.awaitingAck'), 'pill-warn') : pill(tr('mail.acknowledged'), 'pill-good'),
      task ? el('span', { class: 'chip', text: tr('mail.taskRef', { title: task.title }) }) : (message.taskId ? el('span', { class: 'chip', text: tr('mail.taskRefShort', { id: shortId(message.taskId) }) }) : null),
      message.replyToId ? el('span', { class: 'chip', text: tr('mail.replyTo', { id: shortId(message.replyToId) }) }) : null,
    ),
    el('div', { class: 'message-detail-meta' },
      el('span', {}, `${tr('mail.from')} `, el('strong', { text: `${message.from.name}${message.from.kind === 'admin' ? tr('mail.adminSuffix') : ''}` })),
      el('span', {}, `${tr('mail.to')} `, el('strong', { text: `${message.to.name}${isRecipientAgent ? tr('mail.youSuffix') : ''}` })),
      el('span', { title: fullTime(message.createdAt), text: fullTime(message.createdAt) }),
      el('span', { class: 'mono', title: message.threadId, text: tr('mail.thread', { id: message.threadId }) }),
    ),
    el('div', { class: 'message-body', text: message.body }),
  ]);

  if (!pending) {
    body.appendChild(
      el('p', { class: 'ack-note', text: tr('mail.ackNote', { name: message.ackedBy?.name || tr('mail.ackedByFallback'), time: fullTime(message.ackedAt) }) }),
    );
  } else {
    body.appendChild(
      el('p', { class: 'form-hint', text: tr('mail.readNoAck') }),
    );
  }

  const actions = el('div', { class: 'modal-actions' });
  const errorNode = inlineErrorNode();
  body.appendChild(errorNode);

  if (isRecipientAgent && pending) {
    actions.appendChild(
      el('button', {
        type: 'button',
        class: 'btn btn-primary',
        on: {
          click: async (event) => {
            const button = event.currentTarget;
            setInlineError(errorNode, '');
            await withBusy(button, async () => {
              try {
                const data = await api('POST', `/api/messages/${encodeURIComponent(message.id)}/ack`, { body: {} });
                toast(tr(data.alreadyAcked ? 'mail.ackAlreadyToast' : 'mail.ackToast'), 'success');
                await loadMessages({ silent: true });
                if (modalIs('message', message.id)) renderMessageDetail(data.message);
              } catch (error) {
                setInlineError(errorNode, error.message);
              }
            });
          },
        },
      }, tr('mail.ackButton')),
    );
  }

  const replyTarget = replyTargetFor(message);
  if (replyTarget) {
    actions.appendChild(
      el('button', {
        type: 'button',
        class: 'btn btn-secondary',
        on: {
          click: () => {
            closeModal();
            openComposeModal({
              toAgentId: replyTarget,
              subject: message.subject.startsWith('Re: ') ? message.subject : `Re: ${message.subject}`,
              threadId: message.threadId,
              replyToId: message.id,
              taskId: message.taskId || '',
            });
          },
        },
      }, tr('mail.reply')),
    );
  }
  actions.appendChild(el('button', { type: 'button', class: 'btn btn-secondary', on: { click: closeModal } }, tr('common.close')));
  body.appendChild(actions);
}

async function openComposeModal(prefill = {}) {
  if (state.agents.length === 0) await loadAgents({ silent: true });
  const selfId = state.actor?.kind === 'agent' ? state.actor.id : null;
  const recipients = state.agents.filter((agent) => agent.id !== selfId);
  if (recipients.length === 0) {
    toast(tr(state.actor?.kind === 'admin' ? 'compose.noRecipientAdmin' : 'compose.noRecipient'), 'error');
    return;
  }
  const idempotencyKey = makeIdempotencyKey();
  const toSelect = el('select', { class: 'select', required: true },
    el('option', { value: '' }, tr('compose.chooseRecipient')),
    ...recipients.map((agent) => el('option', { value: agent.id }, `${agent.name} — ${agent.role}${agent.online ? tr('compose.onlineSuffix') : ''}`)),
  );
  if (prefill.toAgentId && recipients.some((agent) => agent.id === prefill.toAgentId)) toSelect.value = prefill.toAgentId;
  const subjectInput = el('input', { type: 'text', class: 'input', maxlength: 200, placeholder: tr('compose.subjectPlaceholder'), value: prefill.subject || '', required: true });
  const bodyInput = el('textarea', { class: 'textarea', rows: 6, maxlength: 20000, placeholder: tr('compose.bodyPlaceholder'), required: true });
  const taskSelect = el('select', { class: 'select' },
    el('option', { value: '' }, tr('compose.noTaskRef')),
    ...state.tasks.map((task) => el('option', { value: task.id }, `${statusLabel(task.status)} · ${task.title}`)),
  );
  if (prefill.taskId && state.tasks.some((task) => task.id === prefill.taskId)) taskSelect.value = prefill.taskId;
  const errorNode = inlineErrorNode();
  const thread = prefill.threadId || null;
  const replyTo = prefill.replyToId || null;

  const form = el('form', { autocomplete: 'off' },
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('compose.toLabel') }),
      toSelect,
    ),
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('compose.subjectLabel') }),
      subjectInput,
    ),
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('compose.messageLabel') }),
      bodyInput,
    ),
    el('div', { class: 'form-row' },
      el('label', { class: 'field-label', text: tr('compose.taskRefLabel') }),
      taskSelect,
    ),
    thread
      ? el('p', { class: 'form-hint' }, replyTo ? tr('compose.threadHint', { thread, message: shortId(replyTo) }) : tr('compose.threadHintNoReply', { thread }))
      : null,
    errorNode,
    el('div', { class: 'form-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary', on: { click: closeModal } }, tr('common.cancel')),
      el('button', { type: 'submit', class: 'btn btn-primary' }, tr('compose.send')),
    ),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setInlineError(errorNode, '');
    const toAgentId = toSelect.value;
    const subject = subjectInput.value.trim();
    const bodyText = bodyInput.value;
    if (!toAgentId) {
      setInlineError(errorNode, tr('compose.chooseRecipientError'));
      toSelect.focus();
      return;
    }
    if (!subject) {
      setInlineError(errorNode, tr('compose.subjectRequired'));
      subjectInput.focus();
      return;
    }
    if (!bodyText.trim()) {
      setInlineError(errorNode, tr('compose.bodyRequired'));
      bodyInput.focus();
      return;
    }
    const payload = { toAgentId, subject, body: bodyText };
    if (taskSelect.value) payload.taskId = taskSelect.value;
    if (thread) payload.threadId = thread;
    if (replyTo) payload.replyToId = replyTo;
    const submit = form.querySelector('button[type="submit"]');
    await withBusy(submit, async () => {
      try {
        await api('POST', '/api/messages', { body: payload, idempotencyKey });
        closeModal();
        toast(tr('compose.sentToast'), 'success');
        state.mail.box = state.actor?.kind === 'admin' ? 'all' : 'sent';
        state.mail.pendingOnly = false;
        await loadMessages({ silent: true });
      } catch (error) {
        setInlineError(errorNode, error.message);
      }
    });
  });
  openModal({
    title: tr(thread ? 'compose.replyTitle' : 'compose.title'),
    body: form,
    kind: 'compose',
  });
}

// ---------------------------------------------------------------------------
// Context sync
// ---------------------------------------------------------------------------

function contextEnabled() {
  if (state.actor?.kind === 'admin') {
    if (state.setup && typeof state.setup.contextEnabled === 'boolean') return state.setup.contextEnabled;
  }
  return Boolean(state.capabilities?.contextEnabled);
}

async function loadContext({ silent = false } = {}) {
  try {
    if (!contextEnabled()) {
      state.context.states = [];
      renderContext();
      return;
    }
    if (state.actor?.kind === 'admin') {
      if (state.agents.length === 0) await loadAgents({ silent: true });
      if (!state.context.agentId || !agentById(state.context.agentId)) {
        state.context.agentId = state.agents[0]?.id || null;
      }
      if (!state.context.agentId) {
        state.context.states = [];
        renderContext();
        return;
      }
      const data = await api('GET', `/api/context/state?agentId=${encodeURIComponent(state.context.agentId)}`);
      state.context.states = data.states || [];
      renderContext();
    } else {
      state.context.agentId = state.actor?.id || null;
      const data = await api('GET', '/api/context/state');
      state.context.states = data.states || [];
      renderContext();
    }
  } catch (error) {
    if (!silent) toast(error.message, 'error');
  }
}

function contextDisabledCallout() {
  const command = 'OFFCLOCK_WORKSPACE_ROOT=/absolute/path/to/workspace npm start';
  const callout = el('div', { class: 'callout callout-warn' },
    el('div', {},
      el('strong', { text: tr('context.disabledTitle') }),
      el('br'),
      tr('context.disabledBody'),
      el('br'),
      tr('context.disabledExample'),
      el('code', { text: command }),
    ),
    el('button', { type: 'button', class: 'btn btn-secondary btn-small', on: { click: () => copyText(command, tr('context.commandCopied')) } }, tr('context.copyCommand')),
  );
  const notes = el('div', { class: 'context-col' },
    el('div', { class: 'context-card' },
      el('h2', { text: tr('context.whatTitle') }),
      el('p', { class: 'panel-subtitle', text: tr('context.whatBody') }),
      buildContextSteps(),
    ),
    el('div', { class: 'context-card' },
      el('h2', { text: tr('context.blockedTitle') }),
      el('p', { class: 'form-hint', text: tr('context.blockedBody') }),
    ),
  );
  return el('div', { class: 'context-col' }, callout, notes);
}

function buildContextSteps() {
  return el('ol', { class: 'info-steps' },
    el('li', {}, el('span', { class: 'step-num', text: '1' }), el('div', {}, el('strong', { text: tr('context.step1Title') }), tr('context.step1Body'))),
    el('li', {}, el('span', { class: 'step-num', text: '2' }), el('div', {}, el('strong', { text: tr('context.step2Title') }), tr('context.step2Body'))),
    el('li', {}, el('span', { class: 'step-num', text: '3' }), el('div', {}, el('strong', { text: tr('context.step3Title') }), tr('context.step3Body'))),
    el('li', {}, el('span', { class: 'step-num', text: '4' }), el('div', {}, el('strong', { text: tr('context.step4Title') }), tr('context.step4Body'))),
    el('li', {}, el('span', { class: 'step-num', text: '5' }), el('div', {}, el('strong', { text: tr('context.step5Title') }), tr('context.step5Body'))),
  );
}

function renderContextStates(states, { forAdmin = false } = {}) {
  if (!states || states.length === 0) {
    return el('div', { class: 'state-empty', text: tr(forAdmin ? 'context.statesEmptyAdmin' : 'context.statesEmpty') });
  }
  const list = el('div', { class: 'context-list' });
  for (const item of states) {
    list.appendChild(
      el('div', { class: 'state-row' },
        el('div', { class: 'state-path', text: item.path }),
        el('div', { class: 'state-meta' },
          pill(`v${item.acknowledgedVersion}`, 'pill-accent'),
          item.deleted ? pill(tr('context.deleted'), 'pill-warn') : pill(tr('context.active'), 'pill-good'),
          el('span', { text: tr(pluralKey('context.snapshots', item.snapshotCount), { count: item.snapshotCount }) }),
          el('span', { title: fullTime(item.updatedAt), text: tr('context.updated', { time: relativeTime(item.updatedAt) }) }),
        ),
        item.acknowledgedHash ? el('div', { class: 'state-hash', title: tr('context.ackHashTitle'), text: `sha256 ${item.acknowledgedHash}` }) : null,
      ),
    );
  }
  return list;
}

function renderContext() {
  const container = document.getElementById('context-view-content');
  if (!container) return;
  clearNode(container);
  if (!contextEnabled()) {
    container.appendChild(contextDisabledCallout());
    return;
  }
  const isAdmin = state.actor?.kind === 'admin';
  const leftCol = el('div', { class: 'context-col' });
  const rightCol = el('div', { class: 'context-col' });

  if (isAdmin) {
    const select = el('select', { class: 'select', 'aria-label': tr('context.agentBaselinesLabel') },
      ...state.agents.map((agent) => el('option', { value: agent.id }, `${agent.name} — ${agent.role}`)),
    );
    if (state.context.agentId) select.value = state.context.agentId;
    select.addEventListener('change', () => {
      state.context.agentId = select.value || null;
      loadContext();
    });
    const card = el('div', { class: 'context-card' },
      el('h2', { text: tr('context.baselinesTitle') }),
      el('p', { class: 'panel-subtitle', text: tr('context.baselinesAdminBody') }),
      state.agents.length === 0
        ? el('div', { class: 'state-empty' }, tr('context.registerFirst'), el('button', { type: 'button', class: 'btn btn-secondary btn-small', on: { click: () => switchView('agents') } }, tr('empty.openAgents')))
        : el('div', {},
            el('div', { class: 'agent-select-row' }, el('span', { class: 'field-label', text: tr('context.agentLabel') }), select),
            renderContextStates(state.context.states, { forAdmin: true }),
          ),
    );
    leftCol.appendChild(card);
    leftCol.appendChild(
      el('div', { class: 'context-card' },
        el('h2', { text: tr('context.storageTitle') }),
        el('p', { class: 'panel-subtitle', text: tr('context.storageBody') }),
        contextLimitsList(),
      ),
    );
  } else {
    const pathInput = el('input', { type: 'text', class: 'input', placeholder: 'src/example.ts', maxlength: 1024, value: state.context.pathInput, spellcheck: false });
    pathInput.addEventListener('input', () => { state.context.pathInput = pathInput.value; });
    const forceCheckbox = el('input', { type: 'checkbox', class: 'checkbox', checked: state.context.forceFull });
    forceCheckbox.addEventListener('change', () => { state.context.forceFull = forceCheckbox.checked; });
    const readButton = el('button', { type: 'submit', class: 'btn btn-primary' }, tr('context.readButton'));
    const readForm = el('form', { class: 'read-file-form', autocomplete: 'off' },
      el('div', { class: 'field-grow' },
        el('label', { class: 'field-label', text: tr('context.pathLabel') }),
        pathInput,
      ),
      el('label', { class: 'checkbox-label read-check', title: tr('context.forceFullTitle') },
        forceCheckbox, tr('context.forceFull')),
      readButton,
    );
    readForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const path = pathInput.value.trim();
      if (!path) {
        toast(tr('context.pathRequired'), 'error');
        pathInput.focus();
        return;
      }
      state.context.pathInput = path;
      state.context.forceFull = forceCheckbox.checked;
      state.context.readError = null;
      await withBusy(readButton, async () => {
        try {
          const data = await api('POST', '/api/context/read', {
            body: { path, ...(forceCheckbox.checked ? { forceFull: true } : {}) },
          });
          state.context.readResult = data;
          renderContext();
        } catch (error) {
          state.context.readResult = null;
          state.context.readError = error.message;
          renderContext();
          toast(error.message, 'error');
        }
      });
    });

    const readCard = el('div', { class: 'context-card' },
      el('h2', { text: tr('context.readTitle') }),
      el('p', { class: 'panel-subtitle', text: tr('context.readBody') }),
      readForm,
      state.context.readError ? el('p', { class: 'form-error', role: 'alert', text: state.context.readError }) : null,
      state.context.readResult ? renderReadResult(state.context.readResult) : null,
    );
    leftCol.appendChild(readCard);
    leftCol.appendChild(
      el('div', { class: 'context-card' },
        el('h2', { text: tr('context.baselinesTitle') }),
        el('p', { class: 'panel-subtitle', text: tr('context.baselinesBody') }),
        renderContextStates(state.context.states),
      ),
    );
  }

  rightCol.appendChild(
    el('div', { class: 'context-card' },
      el('h2', { text: tr('context.howTitle') }),
      el('p', { class: 'panel-subtitle', text: tr('context.howBody') }),
      buildContextSteps(),
    ),
  );
  rightCol.appendChild(
    el('div', { class: 'context-card' },
      el('h2', { text: tr('context.safetyTitle') }),
      el('p', { class: 'panel-subtitle', text: tr('context.safetyBody') }),
      contextLimitsList(),
    ),
  );
  container.appendChild(el('div', { class: 'context-grid' }, leftCol, rightCol));
}

function contextLimitsList() {
  return el('ul', { class: 'setup-list' },
    el('li', {}, tr('context.limit1')),
    el('li', {}, tr('context.limit2')),
    el('li', {}, tr('context.limit3')),
    el('li', {}, tr('context.limit4')),
    el('li', {}, tr('context.limit5')),
    el('li', {}, tr('context.limit6')),
  );
}

function renderReadResult(result) {
  const wrap = el('div', { class: 'read-result' });
  const statusLabel = ({ full: tr('context.statusFull'), changed: tr('context.statusChanged'), unchanged: tr('context.statusUnchanged'), deleted: tr('context.statusDeleted') })[result.status] || result.status;
  const statusClass = { full: 'pill-accent', changed: 'pill-warn', unchanged: 'pill-good', deleted: 'pill-neutral' }[result.status] || 'pill-neutral';
  const meta = el('div', { class: 'result-meta' },
    el('span', { class: 'chip mono', text: result.path }),
    result.hash ? el('span', { class: 'chip', text: `size ${formatBytes(result.size)}` }) : null,
    result.hash ? el('span', { class: 'chip mono', title: result.hash, text: `sha256 ${result.hash.slice(0, 12)}…` }) : null,
    el('span', { class: 'chip', text: tr('context.deliveredVs', { version: result.acknowledgedVersion ?? tr('context.deliveredVsNone') }) }),
    result.forced ? el('span', { class: 'chip chip-warn', text: 'forceFull' }) : null,
  );
  appendChildren(wrap, [
    el('div', { class: 'result-head' },
      pill(statusLabel, statusClass),
      result.needsAck ? pill(tr('context.ackRequired'), 'pill-warn') : pill(tr('context.acknowledged'), 'pill-good'),
    ),
    el('div', { class: 'result-message', text: result.ackMessageKey ? tr(result.ackMessageKey, { version: result.acknowledgedVersion }) : result.message || '' }),
    meta,
  ]);
  if (result.content !== undefined) {
    wrap.appendChild(el('div', { class: 'section-title' }, tr('context.deliveredContent')));
    wrap.appendChild(el('pre', { class: 'code-block', text: result.content }));
  }
  if (result.diff) {
    wrap.appendChild(el('div', { class: 'section-title' }, tr('context.unifiedDiff')));
    const pre = el('pre', { class: 'diff-pre', 'aria-label': tr('context.diffLabel') });
    for (const line of result.diff.split('\n')) {
      let cls = 'diff-line';
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('Index:') || line.startsWith('===')) cls += ' diff-meta';
      else if (line.startsWith('@@')) cls += ' diff-hunk';
      else if (line.startsWith('+')) cls += ' diff-add';
      else if (line.startsWith('-')) cls += ' diff-del';
      pre.appendChild(el('span', { class: cls, text: line.length > 0 ? line : ' ' }));
    }
    wrap.appendChild(pre);
  }
  if (result.needsAck && result.acknowledgement) {
    const isDelete = result.acknowledgement.kind === 'deleted';
    const button = el('button', { type: 'button', class: 'btn btn-primary btn-small' }, tr(isDelete ? 'context.ackDeletion' : 'context.ackHash'));
    button.addEventListener('click', async () => {
      const ack = result.acknowledgement;
      state.context.readError = null;
      await withBusy(button, async () => {
        try {
          const body = ack.kind === 'deleted'
            ? { path: ack.path, deleted: true, baseVersion: ack.baseVersion }
            : { path: ack.path, hash: ack.hash };
          const data = await api('POST', '/api/context/ack', { body });
          toast(tr(data.alreadyAcked ? 'context.alreadyAckedToast' : 'context.ackedToast', { version: data.version }), 'success');
          state.context.readResult = {
            ...result,
            needsAck: false,
            acknowledged: true,
            acknowledgement: null,
            acknowledgedVersion: data.version,
            ackMessageKey: data.alreadyAcked ? 'context.alreadyAckedMessage' : 'context.ackedMessage',
          };
          await loadContext({ silent: true });
        } catch (error) {
          state.context.readError = `${error.message}${tr('context.ackErrorSuffix')}`;
          renderContext();
          toast(error.message, 'error');
        }
      });
    });
    wrap.appendChild(
      el('div', { class: 'ack-box' },
        el('span', {}, tr(isDelete ? 'context.ackDeletionBox' : 'context.ackHashBox', { version: result.acknowledgement.baseVersion })),
        button,
      ),
    );
  } else if (!result.needsAck) {
    wrap.appendChild(el('p', { class: 'form-hint', text: tr('context.noAckNeeded') }));
  }
  return wrap;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

async function loadSetup({ silent = false } = {}) {
  if (state.actor?.kind !== 'admin') return null;
  try {
    const data = await api('GET', '/api/setup');
    state.setup = data;
    if (state.view === 'setup') renderSetup();
    return data;
  } catch (error) {
    if (!silent) toast(error.message, 'error');
    if (state.view === 'setup') renderSetup();
    return null;
  }
}

function shellQuote(value) {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function copyRow(text, copyValue = text, buttonLabel) {
  const label = buttonLabel || tr('setup.copy');
  return el('div', { class: 'code-row' },
    el('code', { text }),
    el('button', { type: 'button', class: 'btn btn-secondary btn-small', on: { click: () => copyText(copyValue) } }, label),
  );
}

function renderSetup() {
  const container = document.getElementById('setup-view-content');
  if (!container) return;
  clearNode(container);
  if (!state.setup) {
    container.appendChild(
      el('div', { class: 'empty-panel' },
        el('div', { class: 'empty-title', text: tr('setup.notLoadedTitle') }),
        el('p', { class: 'empty-text', text: tr('setup.notLoadedText') }),
        el('button', { type: 'button', class: 'btn btn-primary', on: { click: () => loadSetup({ silent: false }) } }, tr('setup.reload')),
      ),
    );
    return;
  }
  const setup = state.setup;
  const placeholderConfig = JSON.stringify(buildMcpConfig('<AGENT_TOKEN>'), null, 2);
  // The installer path is shell-quoted because it may contain spaces. Targets
  // use double-quoted "$HOME/..." so the shell expands $HOME (a single-quoted
  // "~/..." would never expand in the shell, though the installer also
  // expands a leading "~/" itself). No runnable command here has a placeholder.
  const installerCommand = `node ${shellQuote(setup.installerPath || 'scripts/install-skill.mjs')}`;
  const skillTargets = [
    { name: 'pi', dir: '~/.pi/agent/skills/offclock', shellDir: '"$HOME/.pi/agent/skills/offclock"' },
    { name: 'Claude Code', dir: '~/.claude/skills/offclock', shellDir: '"$HOME/.claude/skills/offclock"' },
    { name: 'Codex', dir: '~/.agents/skills/offclock', shellDir: '"$HOME/.agents/skills/offclock"' },
  ].map((target) => el('div', { class: 'skill-target' },
    el('div', { class: 'section-title' }, `${target.name}${tr('setup.hostSuffix', { dir: target.dir })}`),
    copyRow(`${installerCommand} --dry-run --target ${target.shellDir}`, `${installerCommand} --dry-run --target ${target.shellDir}`, tr('setup.copyPreview')),
    copyRow(`${installerCommand} --target ${target.shellDir}`, `${installerCommand} --target ${target.shellDir}`, tr('setup.copyInstall')),
  ));
  // Primary one-copy install prompt: it points at the canonical GitHub
  // guide and deliberately carries no server-local path, token, or config
  // value. The agent asks for a reachable board URL and an out-of-chat
  // token instead of assuming either.
  const installPrompt = tr('setup.installPrompt');
  const installCard = el('div', { class: 'setup-card setup-card-wide' },
    el('h2', {}, tr('setup.installTitle')),
    el('p', {}, tr('setup.installBody')),
    el('pre', { class: 'code-block install-prompt-block', text: installPrompt }),
    el('div', { class: 'setup-actions' },
      el('button', { type: 'button', class: 'btn btn-primary btn-small', on: { click: () => copyText(installPrompt, tr('setup.installPromptCopied')) } }, tr('setup.copyInstallPrompt')),
    ),
  );
  // Copyable prompt for the user's existing WeChat assistant: it must use the
  // just-installed tools to prove the connection, without ever seeing a token.
  const verifyPrompt = tr('setup.verifyPrompt');

  const connectCard = el('div', { class: 'setup-card' },
    el('h2', {}, el('span', { class: 'setup-step-num', text: '1' }), tr('setup.step1Title')),
    el('p', {}, tr('setup.step1Body')),
    el('ul', { class: 'setup-list' },
      el('li', {}, tr('setup.step1Item1')),
      el('li', {}, tr('setup.step1Item2')),
    ),
    el('div', { class: 'setup-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-small',
        on: { click: async () => { await switchView('agents'); openRegisterModal(); } },
      }, tr('setup.registerAgent')),
      el('button', { type: 'button', class: 'btn btn-secondary btn-small', on: { click: () => switchView('agents') } }, tr('setup.openAgents')),
    ),
  );

  const mcpCard = el('div', { class: 'setup-card' },
    el('h2', {}, el('span', { class: 'setup-step-num', text: '2' }), tr('setup.step2Title')),
    el('p', {}, tr('setup.step2Body')),
    el('pre', { class: 'config-block', text: placeholderConfig }),
    el('div', { class: 'setup-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary btn-small', on: { click: () => copyText(placeholderConfig, tr('setup.templateCopied')) } }, tr('setup.copyTemplate')),
    ),
    el('p', { class: 'form-hint' }, tr('setup.step2Hint')),
  );

  const skillCard = el('div', { class: 'setup-card setup-card-wide' },
    el('h2', {}, el('span', { class: 'setup-step-num', text: '3' }), tr('setup.step3Title')),
    el('p', {}, tr('setup.step3Body')),
    copyRow('node --version', 'node --version', tr('setup.copy')),
    el('p', { class: 'form-hint' }, tr('setup.step3Hint')),
    ...skillTargets,
    el('p', { class: 'form-hint' }, tr('setup.step3Hint2')),
    el('p', { class: 'form-hint' }, tr('setup.skillSource', { dir: setup.skillDir })),
  );

  const verifyCard = el('div', { class: 'setup-card' },
    el('h2', {}, el('span', { class: 'setup-step-num', text: '4' }), tr('setup.step4Title')),
    el('p', {}, tr('setup.step4Body')),
    el('pre', { class: 'code-block', text: verifyPrompt }),
    el('div', { class: 'setup-actions' },
      el('button', { type: 'button', class: 'btn btn-primary btn-small', on: { click: () => copyText(verifyPrompt, tr('setup.promptCopied')) } }, tr('setup.copyPrompt')),
    ),
  );

  const boundaryCard = el('div', { class: 'setup-card' },
    el('h2', {}, tr('setup.boundaryTitle')),
    el('ul', { class: 'setup-list' },
      el('li', {}, tr('setup.boundaryItem1')),
      el('li', {}, tr('setup.boundaryItem2')),
      el('li', {}, el('strong', { text: tr('setup.boundarySameHost') }), tr('setup.boundarySameHostText')),
      el('li', {}, el('strong', { text: tr('setup.boundaryRemote') }), tr('setup.boundaryRemoteText')),
    ),
  );

  // Existing setup facts are kept, collapsed so the onboarding stays short.
  const factsDetails = el('details', { class: 'details-panel setup-card-wide' },
    el('summary', {}, tr('setup.factsTitle')),
    el('div', { class: 'details-panel-body' },
      el('div', { class: 'limit-grid' },
        limitInfo(tr('setup.boardUrl'), setup.boardUrl || window.location.origin),
        limitInfo(tr('setup.version'), setup.version || '—'),
        limitInfo(tr('setup.contextSync'), setup.contextEnabled ? tr('setup.contextEnabled', { root: setup.workspaceRoot || '—' }) : tr('setup.contextDisabled')),
        limitInfo(tr('setup.mcpServerPath'), setup.mcpServerPath || '—'),
        limitInfo(tr('setup.contextFileCap'), formatBytes(setup.limits?.contextMaxBytes)),
        limitInfo(tr('setup.leaseSeconds'), `${setup.limits?.leaseSeconds?.min ?? 5}–${setup.limits?.leaseSeconds?.max ?? 3600} · default ${setup.limits?.leaseSeconds?.default ?? 900}`),
        limitInfo(tr('setup.longPollCap'), `${setup.limits?.longPollMaxSeconds ?? 25}s`),
        limitInfo(tr('setup.jsonBodyCap'), formatBytes(setup.limits?.maxBodyBytes)),
      ),
      el('p', { class: 'form-hint' }, tr('setup.factsHint')),
    ),
  );

  const workflowDetails = el('details', { class: 'details-panel setup-card-wide' },
    el('summary', {}, tr('setup.workflowTitle')),
    el('div', { class: 'details-panel-body' },
      el('ul', { class: 'setup-list' },
        el('li', {}, tr('setup.workflowItem1')),
        el('li', {}, tr('setup.workflowItem2')),
        el('li', {}, tr('setup.workflowItem3')),
        el('li', {}, tr('setup.workflowItem4')),
        el('li', {}, tr('setup.workflowItem5')),
      ),
    ),
  );

  // Manual same-host steps stay available but collapsed; the one-copy
  // prompt above is the primary path.
  const manualDetails = el('details', { class: 'details-panel setup-card-wide' },
    el('summary', {}, tr('setup.manualTitle')),
    el('div', { class: 'details-panel-body' },
      el('div', { class: 'setup-grid' }, connectCard, mcpCard, skillCard, verifyCard, boundaryCard, factsDetails, workflowDetails),
    ),
  );
  container.appendChild(
    el('div', { class: 'setup-grid' }, installCard, manualDetails),
  );
}

function limitInfo(label, value) {
  return el('div', { class: 'limit-item' },
    el('div', { class: 'detail-meta-label', text: label }),
    el('div', { class: 'detail-meta-value', text: value }),
  );
}

// ---------------------------------------------------------------------------
// Static event bindings + boot
// ---------------------------------------------------------------------------

function applyAuthSuccess(data) {
  state.actor = data.actor;
  state.capabilities = data.capabilities || {};
  state.session = data.session || null;
  state.sessionId = data.session?.id || null;
  state.token = state.sessionId;
  state.inbox = data.inbox || null;
  state.onboarding = { loaded: true, hasAdmin: true, canBootstrapAdmin: false, registrationOpen: true };
}

let staticEventsBound = false;

function bindStaticEvents() {
  if (staticEventsBound) return;
  staticEventsBound = true;
  document.getElementById('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const usernameInput = document.getElementById('login-username');
    const passwordInput = document.getElementById('login-password');
    const rememberInput = document.getElementById('login-remember');
    const errorNode = document.getElementById('login-error');
    const submit = document.getElementById('login-submit');
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!username || !password) {
      errorNode.textContent = tr('login.error.empty');
      errorNode.hidden = false;
      return;
    }
    errorNode.hidden = true;
    setButtonBusy(submit, true);
    try {
      const data = await api('POST', '/api/auth/login', {
        body: { username, password, rememberMe: Boolean(rememberInput?.checked) },
        suppressAuthRedirect: true,
        sessionHeader: false,
      });
      applyAuthSuccess(data);
      usernameInput.value = '';
      passwordInput.value = '';
      await enterApp();
    } catch (error) {
      errorNode.textContent = error.status === 401
        ? tr('login.error.rejected')
        : error.message;
      errorNode.hidden = false;
      passwordInput.value = '';
      passwordInput.focus();
    } finally {
      setButtonBusy(submit, false);
    }
  });

  const firstAdminForm = document.getElementById('first-admin-form');
  if (firstAdminForm) {
    firstAdminForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const usernameInput = document.getElementById('first-admin-username');
      const passwordInput = document.getElementById('first-admin-password');
      const confirmInput = document.getElementById('first-admin-confirm');
      const errorNode = document.getElementById('first-admin-error');
      const submit = document.getElementById('first-admin-submit');
      const username = usernameInput.value.trim();
      const password = passwordInput.value;
      const confirmation = confirmInput.value;
      if (!username) {
        setInlineError(errorNode, tr('auth.usernameRequired'));
        usernameInput.focus();
        return;
      }
      if (!password) {
        setInlineError(errorNode, tr('login.error.empty'));
        passwordInput.focus();
        return;
      }
      if (password.length < 8) {
        setInlineError(errorNode, tr('auth.passwordTooShort'));
        passwordInput.focus();
        return;
      }
      if (password !== confirmation) {
        setInlineError(errorNode, tr('auth.passwordMismatch'));
        confirmInput.focus();
        return;
      }
      setInlineError(errorNode, '');
      setButtonBusy(submit, true);
      try {
        const data = await api('POST', '/api/auth/bootstrap', {
          body: { username, password },
          suppressAuthRedirect: true,
          sessionHeader: false,
        });
        applyAuthSuccess(data);
        usernameInput.value = '';
        passwordInput.value = '';
        confirmInput.value = '';
        await enterApp();
      } catch (error) {
        passwordInput.value = '';
        confirmInput.value = '';
        if (error.code === 'admin_already_exists') {
          try {
            await loadOnboardingState();
          } catch {
            state.onboarding = { loaded: true, hasAdmin: true, canBootstrapAdmin: false, registrationOpen: true };
          }
          showLogin(tr('auth.setupAlreadyDone'));
        } else if (error.code === 'bootstrap_local_only') {
          try {
            await loadOnboardingState();
          } catch {
            state.onboarding = { loaded: true, hasAdmin: false, canBootstrapAdmin: false, registrationOpen: false };
          }
          showLogin();
        } else {
          setInlineError(errorNode, error.code === 'username_taken' ? tr('auth.usernameTaken') : error.message);
          passwordInput.focus();
        }
      } finally {
        setButtonBusy(submit, false);
      }
    });
  }

  const registerForm = document.getElementById('register-form');
  if (registerForm) {
    registerForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const usernameInput = document.getElementById('register-username');
      const passwordInput = document.getElementById('register-password');
      const confirmInput = document.getElementById('register-confirm');
      const errorNode = document.getElementById('register-error');
      const submit = document.getElementById('register-submit');
      const username = usernameInput.value.trim();
      const password = passwordInput.value;
      const confirmation = confirmInput.value;
      if (!username) {
        setInlineError(errorNode, tr('auth.usernameRequired'));
        usernameInput.focus();
        return;
      }
      if (!password) {
        setInlineError(errorNode, tr('login.error.empty'));
        passwordInput.focus();
        return;
      }
      if (password.length < 8) {
        setInlineError(errorNode, tr('auth.passwordTooShort'));
        passwordInput.focus();
        return;
      }
      if (password !== confirmation) {
        setInlineError(errorNode, tr('auth.passwordMismatch'));
        confirmInput.focus();
        return;
      }
      setInlineError(errorNode, '');
      setButtonBusy(submit, true);
      try {
        await api('POST', '/api/auth/register', {
          body: { username, password },
          suppressAuthRedirect: true,
          sessionHeader: false,
        });
        usernameInput.value = '';
        passwordInput.value = '';
        confirmInput.value = '';
        showRegisterPending();
      } catch (error) {
        passwordInput.value = '';
        confirmInput.value = '';
        if (error.code === 'admin_setup_required') {
          try {
            await loadOnboardingState();
          } catch {
            state.onboarding = { loaded: true, hasAdmin: false, canBootstrapAdmin: false, registrationOpen: false };
          }
          showLogin();
        } else {
          setInlineError(errorNode, error.code === 'username_taken' ? tr('auth.usernameTaken') : error.message);
          passwordInput.focus();
        }
      } finally {
        setButtonBusy(submit, false);
      }
    });
  }

  document.getElementById('auth-tab-login')?.addEventListener('click', () => setAuthMode('login'));
  document.getElementById('auth-tab-register')?.addEventListener('click', () => {
    state.registerPending = false;
    const errorNode = document.getElementById('register-error');
    if (errorNode) {
      errorNode.textContent = '';
      errorNode.hidden = true;
    }
    setAuthMode('register');
  });
  document.getElementById('register-pending-login')?.addEventListener('click', () => setAuthMode('login'));

  const acceptInviteForm = document.getElementById('accept-invite-form');
  if (acceptInviteForm) {
    acceptInviteForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const tokenInput = document.getElementById('accept-invite-token');
      const passwordInput = document.getElementById('accept-invite-password');
      const errorNode = document.getElementById('accept-invite-error');
      const submit = document.getElementById('accept-invite-submit');
      const token = tokenInput.value.trim();
      const password = passwordInput.value;
      if (!token || !password) {
        errorNode.textContent = tr('login.error.empty');
        errorNode.hidden = false;
        return;
      }
      errorNode.hidden = true;
      setButtonBusy(submit, true);
      try {
        const data = await api('POST', '/api/auth/accept-invite', {
          body: { token, password },
          suppressAuthRedirect: true,
          sessionHeader: false,
        });
        tokenInput.value = '';
        passwordInput.value = '';
        const panel = document.getElementById('accept-invite-panel');
        if (panel) panel.open = false;
        const usernameInput = document.getElementById('login-username');
        if (usernameInput && data.username) usernameInput.value = data.username;
        toast(tr('login.inviteSuccess'), 'success');
        document.getElementById('login-password')?.focus();
      } catch (error) {
        errorNode.textContent = error.status === 400 && error.code === 'invalid_invite'
          ? tr('login.inviteError')
          : error.message;
        errorNode.hidden = false;
      } finally {
        setButtonBusy(submit, false);
      }
    });
  }

  for (const button of document.querySelectorAll('.nav-btn')) {
    button.addEventListener('click', () => switchView(button.dataset.view));
  }
  document.getElementById('brand-home').addEventListener('click', () => switchView('board'));
  document.getElementById('refresh-button').addEventListener('click', refreshNow);
  for (const selectId of ['workspace-select', 'login-workspace-select']) {
    document.getElementById(selectId)?.addEventListener('change', (event) => switchWorkspace(event.target.value));
  }
  document.getElementById('new-workspace-btn')?.addEventListener('click', () => openCreateWorkspaceModal());
  document.getElementById('logout-button').addEventListener('click', () => {
    void handleLogout();
  });
  document.getElementById('inbox-button').addEventListener('click', () => {
    state.mail.box = 'inbox';
    state.mail.pendingOnly = false;
    switchView('agents');
  });
  document.getElementById('offclock-start-btn').addEventListener('click', (event) => startOffclock(event.currentTarget));
  document.getElementById('publish-goal-btn').addEventListener('click', () => openCreateTaskModal({ kind: 'goal' }));
  document.getElementById('new-task-btn').addEventListener('click', () => openCreateTaskModal({ kind: 'task' }));
  document.getElementById('register-agent-btn').addEventListener('click', () => openRegisterModal());
  document.getElementById('invite-member-btn')?.addEventListener('click', () => openInviteMemberModal());
  document.getElementById('compose-mail-btn').addEventListener('click', () => openComposeModal());
  document.getElementById('new-chat-btn')?.addEventListener('click', () => openNewChatModal());

  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-root').addEventListener('mousedown', (event) => {
    if (event.target === event.currentTarget) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !document.getElementById('modal-root').hidden) closeModal();
  });
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', () => copyText(button.dataset.copy));
  }
  for (const button of document.querySelectorAll('[data-locale]')) {
    button.addEventListener('click', () => setLocale(button.dataset.locale));
  }

  const searchInput = document.getElementById('board-search');
  searchInput.addEventListener('input', () => {
    state.board.search = searchInput.value;
    renderBoard();
  });
  const statusFilter = document.getElementById('board-status-filter');
  statusFilter.addEventListener('change', () => {
    state.board.status = statusFilter.value;
    renderBoard();
  });
}

// Apply the initial locale before the first paint of the login/app shell.
document.documentElement.lang = htmlLang(state.locale);
applyStaticStrings();
syncLanguageButtons();

boot().catch((error) => {
  console.error(error);
  showLogin(tr('boot.failed'));
});
