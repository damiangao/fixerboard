import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
// @ts-ignore -- public browser ESM modules ship without TypeScript declarations
import * as chatState from '../public/chat-state.js';
// @ts-ignore -- public browser ESM modules ship without TypeScript declarations
import * as i18n from '../public/i18n.js';
// @ts-ignore -- public browser ESM modules ship without TypeScript declarations
import { fetchAllTasks } from '../public/task-pagination.js';
import { REPO_ROOT } from './helpers.ts';

export interface BrowserActor {
  kind: 'admin' | 'agent' | 'member';
  id: string;
  name: string;
  role: string;
  userId?: string;
}

interface Listener {
  (event: Record<string, unknown>): unknown;
}

class FakeClassList {
  element: FakeElement;

  constructor(element: FakeElement) {
    this.element = element;
  }

  add(...names: string[]): void {
    for (const name of names) this.element._classes.add(name);
  }

  remove(...names: string[]): void {
    for (const name of names) this.element._classes.delete(name);
  }

  toggle(name: string, force?: boolean): boolean {
    const shouldAdd = force === undefined ? !this.element._classes.has(name) : Boolean(force);
    if (shouldAdd) this.element._classes.add(name);
    else this.element._classes.delete(name);
    return shouldAdd;
  }

  contains(name: string): boolean {
    return this.element._classes.has(name);
  }
}

function attrValue(element: FakeElement, name: string): string | undefined {
  if (name === 'type') return element.type || element._attrs.type;
  if (name === 'id') return element.id;
  if (name.startsWith('data-')) {
    const key = name.slice(5).replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
    if (key in element.dataset) return element.dataset[key];
  }
  if (name in element._attrs) return element._attrs[name];
  const value = (element as unknown as Record<string, unknown>)[name];
  return value === undefined || value === null ? undefined : String(value);
}

function matchesSimple(element: FakeElement, rawSelector: string): boolean {
  let selector = rawSelector.trim();
  if (!selector) return false;
  const notMatches = [...selector.matchAll(/:not\(([^)]+)\)/g)];
  for (const match of notMatches) {
    if (matchesSimple(element, match[1] as string)) return false;
    selector = selector.replace(match[0], '');
  }
  for (const match of selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
    const name = (match[1] as string).trim();
    const expected = match[2];
    const actual = attrValue(element, name);
    if (expected === undefined) {
      if (actual === undefined) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  selector = selector.replace(/\[[^\]]*\]/g, '');
  for (const match of selector.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
    if (!element.classList.contains(match[1] as string)) return false;
  }
  selector = selector.replace(/\.[A-Za-z0-9_-]+/g, '');
  for (const match of selector.matchAll(/#([A-Za-z0-9_-]+)/g)) {
    if (element.id !== match[1]) return false;
  }
  selector = selector.replace(/#[A-Za-z0-9_-]+/g, '');
  const tag = selector.trim();
  if (tag && element.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  return true;
}

class FakeNode {
  children: FakeNode[] = [];
  parentNode: FakeElement | null = null;
}

class FakeText extends FakeNode {
  text: string;

  constructor(text: string) {
    super();
    this.text = text;
  }

  get textContent(): string {
    return this.text;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  id = '';
  type = '';
  _value = '';
  disabled = false;
  hidden = false;
  title = '';
  placeholder = '';
  checked = false;
  open = false;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  selectionStart = 0;
  selectionEnd = 0;
  ownerDocument: FakeDocument | null = null;
  dataset: Record<string, string> = {};
  _attrs: Record<string, string> = {};
  _classes = new Set<string>();
  _listeners = new Map<string, Listener[]>();
  _text = '';
  classList: FakeClassList;

  constructor(tagName: string) {
    super();
    this.tagName = tagName;
    this.classList = new FakeClassList(this);
  }

  get value(): string {
    return this._value;
  }

  set value(next: unknown) {
    const text = next === undefined || next === null ? '' : String(next);
    // Real textarea controls normalize CRLF/CR line endings to LF on assignment.
    this._value = this.tagName.toLowerCase() === 'textarea' ? text.replace(/\r\n?/g, '\n') : text;
  }

  get className(): string {
    return [...this._classes].join(' ');
  }

  set className(value: string) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  get childNodes(): FakeNode[] {
    return this.children;
  }

  get firstElementChild(): FakeElement | null {
    return this.children.find((child): child is FakeElement => child instanceof FakeElement) ?? null;
  }

  get textContent(): string {
    return this._text + this.children.map((child) => child instanceof FakeText ? child.text : child instanceof FakeElement ? child.textContent : '').join('');
  }

  set textContent(value: string) {
    this._text = String(value);
    this.children = [];
  }

  setAttribute(name: string, value: string): void {
    this._attrs[name] = String(value);
    if (name === 'id') this.id = String(value);
    else if (name === 'type') this.type = String(value);
    else if (name === 'placeholder') this.placeholder = String(value);
    else if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      this.dataset[key] = String(value);
    } else if (!(name in this)) {
      (this as unknown as Record<string, unknown>)[name] = String(value);
    }
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    if (name === 'type') return this.type || this._attrs.type || null;
    if (name === 'placeholder') return this.placeholder || this._attrs.placeholder || null;
    return this._attrs[name] ?? null;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) {
      const index = child.parentNode.children.indexOf(child);
      if (index >= 0) child.parentNode.children.splice(index, 1);
    }
    this.children.push(child);
    child.parentNode = this;
    // Browsers select the first option by default; mirror that in the fake DOM.
    if (this.tagName.toLowerCase() === 'select' && this.value === '' && child instanceof FakeElement && child.tagName.toLowerCase() === 'option') {
      this.value = child.value || child.getAttribute('value') || '';
    }
    return child;
  }

  append(...items: Array<FakeNode | string>): void {
    for (const item of items) {
      if (typeof item === 'string') this.appendChild(new FakeText(item));
      else this.appendChild(item);
    }
  }

  replaceChildren(...items: FakeNode[]): void {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = '';
    for (const item of items) this.appendChild(item);
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this._listeners.get(type) ?? [];
    list.push(listener);
    this._listeners.set(type, list);
  }

  removeEventListener(type: string, listener: Listener): void {
    const list = this._listeners.get(type) ?? [];
    this._listeners.set(type, list.filter((item) => item !== listener));
  }

  querySelectorAll(selector: string): FakeElement[] {
    const selectors = selector.split(',').map((item) => item.trim()).filter(Boolean);
    const results: FakeElement[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.children) {
        if (child instanceof FakeElement) {
          if (selectors.some((part) => matchesSimple(child, part))) results.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  remove(): void {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }

  dispatch(type: string, extra: Record<string, unknown> = {}): Promise<void> {
    const event: Record<string, unknown> = {
      type,
      currentTarget: this,
      target: this,
      defaultPrevented: false,
      preventDefault() { event.defaultPrevented = true; },
      stopPropagation() { event._stopped = true; },
      ...extra,
    };
    const pending: Array<Promise<unknown>> = [];
    let node: FakeNode | FakeElement | null = this;
    while (node) {
      if (node instanceof FakeElement) {
        event.currentTarget = node;
        for (const listener of node._listeners.get(type) ?? []) {
          const result = listener(event);
          if (result && typeof (result as Promise<unknown>).then === 'function') pending.push(result as Promise<unknown>);
        }
      }
      if (event._stopped) break;
      node = node.parentNode;
    }
    return Promise.all(pending).then(() => undefined);
  }

  pressKey(key: string, extra: Record<string, unknown> = {}): Promise<void> {
    return this.dispatch('keydown', { key, ...extra });
  }

  click(): Promise<void> {
    if (this.type === 'submit') {
      let form: FakeElement | null = this.parentNode;
      while (form && form.tagName.toLowerCase() !== 'form') form = form.parentNode;
      if (form) return form.dispatch('submit');
    }
    return this.dispatch('click');
  }
}

class FakeDocument {
  title = '';
  documentElement = { lang: '' };
  body = new FakeElement('body');
  activeElement: FakeElement | null = null;
  _byId = new Map<string, FakeElement>();
  _listeners = new Map<string, Listener[]>();

  constructor() {
    for (const [id, tag] of [
      ['modal-root', 'div'],
      ['modal-panel', 'div'],
      ['modal-title', 'h2'],
      ['modal-body', 'div'],
      ['modal-close', 'button'],
      ['toast-region', 'div'],
      ['refresh-button', 'button'],
      ['app-view', 'div'],
      ['login-view', 'div'],
      ['boot-screen', 'div'],
      ['board-action-hint', 'div'],
      ['board-formal-note-details', 'details'],
      ['board-formal-note', 'p'],
      ['board-toolbar', 'div'],
      ['board-empty', 'div'],
      ['board-columns', 'div'],
      ['board-no-results', 'div'],
      ['board-result-count', 'span'],
      ['board-search', 'input'],
      ['board-status-filter', 'select'],
      ['chat-pane-body', 'div'],
      ['chat-list', 'div'],
      ['nav-more-btn', 'button'],
      ['nav-more-panel', 'div'],
      ['nav-actions-btn', 'button'],
      ['nav-actions-panel', 'div'],
      ['weixin-panel', 'section'],
      ['publish-goal-btn', 'button'],
      ['actor-chip', 'div'],
    ] as Array<[string, string]>) {
      const node = new FakeElement(tag);
      node.id = id;
      node.ownerDocument = this;
      if (id === 'modal-root' || id === 'nav-more-panel' || id === 'nav-actions-panel' || id === 'weixin-panel') node.hidden = true;
      this._byId.set(id, node);
      this.body.appendChild(node);
    }
    this.body.ownerDocument = this;
  }

  createElement(tag: string): FakeElement {
    const node = new FakeElement(tag);
    node.ownerDocument = this;
    return node;
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text);
  }

  getElementById(id: string): FakeElement | null {
    const direct = this._byId.get(id);
    if (direct) return direct;
    let found: FakeElement | null = null;
    const visit = (node: FakeNode): void => {
      for (const child of node.children) {
        if (found) return;
        if (child instanceof FakeElement) {
          if (child.id === id) { found = child; return; }
          visit(child);
        }
      }
    };
    visit(this.body);
    return found;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const selectors = selector.split(',').map((item) => item.trim()).filter(Boolean);
    const results: FakeElement[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.children) {
        if (child instanceof FakeElement) {
          if (selectors.some((part) => matchesSimple(child, part))) results.push(child);
          visit(child);
        }
      }
    };
    for (const node of this._byId.values()) visit(node);
    visit(this.body);
    return results;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  contains(): boolean {
    return true;
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this._listeners.get(type) ?? [];
    list.push(listener);
    this._listeners.set(type, list);
  }

  dispatchDocumentEvent(type: string, extra: Record<string, unknown> = {}): void {
    for (const listener of this._listeners.get(type) ?? []) listener({ type, ...extra });
  }
}

export interface TaskDetailBrowserOptions {
  baseUrl: string;
  actor: BrowserActor;
  cookie: string;
  sessionId?: string | null;
  session?: { id?: string; userId?: string; username?: string; role?: string } | null;
  confirmResult?: boolean;
  interceptFetch?: (url: string, init: RequestInit) => Response | Promise<Response> | null;
}

export interface TaskDetailBrowser {
  document: FakeDocument;
  state: Record<string, any>;
  tr(key: string, params?: Record<string, string | number>): string;
  openTaskDetail(taskId: string): Promise<void>;
  openCreateTaskModal(options?: { kind?: string }): Promise<void>;
  findById(id: string): FakeElement | undefined;
  bodyButtons(): FakeElement[];
  findButton(label: string): FakeElement | undefined;
  findSelect(ariaLabel: string): FakeElement | undefined;
  progressForm(): FakeElement | undefined;
  bodyText(): string;
  clickButton(label: string): Promise<void>;
  renderBoard(tasks: Record<string, any>[], search?: string): void;
  boardText(): string;
  boardActionText(): string;
  boardFormalNoteText(): string;
  refreshOpenTaskDetail(options?: { forceGovernance?: boolean }): Promise<boolean>;
  closeModal(): void;
  timeouts(): Array<{ id: number; delay: number }>;
  fireTimeout(id: number): Promise<unknown>;
  renderChat(): void;
  chatPaneText(): string;
  toggleNavMenu(buttonId: string, panelId: string): void;
  closeNavMenus(options?: { returnFocus?: boolean }): void;
  renderWeixinPanel(options?: { force?: boolean }): void;
  renderActorChip(): void;
  weixinPanelText(): string;
}

export function createTaskDetailBrowser(options: TaskDetailBrowserOptions): TaskDetailBrowser {
  const source = readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const start = source.indexOf('const REFRESH_INTERVAL_MS');
  if (start < 0) throw new Error('app.js start marker not found');
  let script = source.slice(start);
  script = script.replace(/\nboot\(\)\.catch\([\s\S]*$/, '\n');
  const header = `
const __deps = globalThis.__offclockDeps;
const fetchAllBoardTasks = __deps.fetchAllTasks;
const CHAT_FORWARD_PAGE_SIZE = __deps.CHAT_FORWARD_PAGE_SIZE;
const CHAT_INITIAL_PAGE_SIZE = __deps.CHAT_INITIAL_PAGE_SIZE;
const CHAT_OLDER_PAGE_SIZE = __deps.CHAT_OLDER_PAGE_SIZE;
const chatAutoReadSeq = __deps.chatAutoReadSeq;
const chatDraftAfterSend = __deps.chatDraftAfterSend;
const chatIsNearBottom = __deps.chatIsNearBottom;
const chatMemberPayload = __deps.chatMemberPayload;
const chatMentionParts = __deps.chatMentionParts;
const chatMentionPrefix = __deps.chatMentionPrefix;
const chatPayload = __deps.chatPayload;
const chatSendRequestState = __deps.chatSendRequestState;
const fetchChatHistoryThrough = __deps.fetchChatHistoryThrough;
const mergeChatHistory = __deps.mergeChatHistory;
const LOCALE_STORAGE_KEY = __deps.LOCALE_STORAGE_KEY;
const formatDateTime = __deps.formatDateTime;
const formatDurationForLocale = __deps.formatDuration;
const formatRelativeTime = __deps.formatRelativeTime;
const htmlLang = __deps.htmlLang;
const resolveInitialLocale = __deps.resolveInitialLocale;
const translate = __deps.t;
`;
  const tail = `
globalThis.__offclockTest = {
  state, openTaskDetail, openCreateTaskModal, renderTaskDetail, refreshTaskAfterMutation,
  refreshOpenTaskDetail, renderBoard, closeModal, renderChat, openChatMembersModal,
  toggleNavMenu, closeNavMenus, renderWeixinPanel, renderActorChip,
};
`;
  const fakeDocument = new FakeDocument();
  const storage = new Map<string, string>();
  const baseUrl = options.baseUrl;
  const confirmResult = options.confirmResult ?? true;
  const fakeTimeouts = new Map<number, { fn: () => unknown; delay: number }>();
  let nextTimeoutId = 1;
  const sandbox: Record<string, any> = {
    __offclockDeps: {
      fetchAllTasks,
      ...chatState,
      ...i18n,
    },
    console,
    Node: FakeNode,
    document: fakeDocument,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)); },
      removeItem: (key: string) => { storage.delete(key); },
    },
    navigator: {
      languages: ['en'],
      language: 'en',
      clipboard: { writeText: async () => undefined },
    },
    location: { origin: baseUrl, href: `${baseUrl}/` },
    crypto: globalThis.crypto,
    URL,
    URLSearchParams,
    fetch: async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), baseUrl).toString();
      const headers: Record<string, string> = {};
      const rawHeaders = init?.headers ?? {};
      if (rawHeaders instanceof Headers) rawHeaders.forEach((value, key) => { headers[key] = value; });
      else Object.assign(headers, rawHeaders as Record<string, string>);
      headers.Cookie = options.cookie;
      headers.Origin = baseUrl;
      if (options.interceptFetch) {
        const intercepted = await options.interceptFetch(url, { ...init, headers });
        if (intercepted) return intercepted;
      }
      return globalThis.fetch(url, { ...init, headers });
    },
    confirm: () => confirmResult,
    alert: () => undefined,
    setTimeout: (fn: () => unknown, delay = 0) => {
      const id = nextTimeoutId++;
      fakeTimeouts.set(id, { fn, delay: Number(delay) || 0 });
      return id;
    },
    clearTimeout: (id: number) => {
      fakeTimeouts.delete(id);
    },
    setInterval: () => 0,
    clearInterval: () => undefined,
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(`${header}\n${script}\n${tail}`, context, { filename: 'public/app.js' });
  context.loadTasks = async () => undefined;
  const testApi = context.__offclockTest as {
    state: Record<string, any>;
    openTaskDetail: (taskId: string, options?: Record<string, unknown>) => Promise<boolean | void>;
    openCreateTaskModal: (options?: { kind?: string }) => Promise<void>;
    renderBoard: () => void;
    refreshOpenTaskDetail: (options?: { forceGovernance?: boolean }) => Promise<boolean>;
    closeModal: () => void;
    renderChat: () => void;
    toggleNavMenu: (buttonId: string, panelId: string) => void;
    closeNavMenus: (options?: { returnFocus?: boolean }) => void;
    renderWeixinPanel: (options?: { force?: boolean }) => void;
    renderActorChip: () => void;
  };
  const state = testApi.state;
  state.token = null;
  state.sessionId = options.sessionId ?? options.session?.id ?? null;
  state.session = options.session ? { ...options.session } : null;
  state.actor = { ...options.actor };
  state.tasks = [];
  state.agents = [];
  state.board = { search: '', status: 'all' };
  state.workspaceId = 'default';

  function allElements(): FakeElement[] {
    const results: FakeElement[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.children) {
        if (child instanceof FakeElement) {
          results.push(child);
          visit(child);
        }
      }
    };
    visit(fakeDocument.body);
    return results;
  }

  function bodyElements(): FakeElement[] {
    const body = fakeDocument.getElementById('modal-body');
    if (!body) return [];
    const results: FakeElement[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.children) {
        if (child instanceof FakeElement) {
          results.push(child);
          visit(child);
        }
      }
    };
    visit(body);
    return results;
  }

  return {
    document: fakeDocument,
    state,
    tr: (key, params) => i18n.t('en', key, params),
    async openTaskDetail(taskId) {
      await testApi.openTaskDetail(taskId);
    },
    async openCreateTaskModal(options) {
      await testApi.openCreateTaskModal(options);
    },
    findById(id) {
      return bodyElements().find((node) => node.id === id);
    },
    bodyButtons() {
      return bodyElements().filter((node) => node.tagName.toLowerCase() === 'button');
    },
    findButton(label) {
      return this.bodyButtons().find((node) => node.textContent.trim() === label);
    },
    findSelect(ariaLabel) {
      return bodyElements().find((node) => node.tagName.toLowerCase() === 'select' && node.getAttribute('aria-label') === ariaLabel);
    },
    progressForm() {
      return bodyElements().find((node) => node.tagName.toLowerCase() === 'form' && node.classList.contains('progress-form'));
    },
    bodyText() {
      const body = fakeDocument.getElementById('modal-body');
      return body ? body.textContent : '';
    },
    async clickButton(label) {
      const button = this.findButton(label);
      if (!button) throw new Error(`Button not found: ${label}. Available: ${this.bodyButtons().map((node) => node.textContent.trim()).join(', ')}`);
      await button.click();
    },
    renderBoard(tasks, search = '') {
      state.tasks = tasks;
      state.board = { search, status: 'all' };
      testApi.renderBoard();
    },
    boardText() {
      const columns = fakeDocument.getElementById('board-columns');
      return columns ? columns.textContent : '';
    },
    boardActionText() {
      const hint = fakeDocument.getElementById('board-action-hint');
      return hint ? hint.textContent : '';
    },
    boardFormalNoteText() {
      const note = fakeDocument.getElementById('board-formal-note');
      return note ? note.textContent : '';
    },
    async refreshOpenTaskDetail(options) {
      return testApi.refreshOpenTaskDetail(options);
    },
    closeModal() {
      testApi.closeModal();
    },
    timeouts() {
      return [...fakeTimeouts.entries()].map(([id, entry]) => ({ id, delay: entry.delay }));
    },
    async fireTimeout(id) {
      const entry = fakeTimeouts.get(id);
      if (!entry) throw new Error(`No pending timeout ${id}`);
      fakeTimeouts.delete(id);
      return entry.fn();
    },
    renderChat() {
      testApi.renderChat();
    },
    chatPaneText() {
      const pane = fakeDocument.getElementById('chat-pane-body');
      return pane ? pane.textContent : '';
    },
    toggleNavMenu(buttonId, panelId) {
      testApi.toggleNavMenu(buttonId, panelId);
    },
    closeNavMenus(options) {
      testApi.closeNavMenus(options);
    },
    renderWeixinPanel(options) {
      testApi.renderWeixinPanel(options);
    },
    renderActorChip() {
      testApi.renderActorChip();
    },
    weixinPanelText() {
      const panel = fakeDocument.getElementById('weixin-panel');
      return panel ? panel.textContent : '';
    },
  };
}

export function elementOptionValues(select: FakeElement): string[] {
  return select.children
    .filter((child): child is FakeElement => child instanceof FakeElement && child.tagName.toLowerCase() === 'option')
    .map((option) => option.value || option.getAttribute('value') || '');
}

export function setSelectValue(select: FakeElement, value: string): void {
  select.value = value;
}
