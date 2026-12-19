import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  LOCALE_STORAGE_KEY,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  htmlLang,
  localeTag,
  normalizeLocale,
  placeholdersOf,
  resolveInitialLocale,
  stringKeys,
  t,
} from '../public/i18n.js';

const repo = new URL('../', import.meta.url);

async function readRepoFile(relativePath) {
  return readFile(new URL(relativePath, repo), 'utf8');
}

test('resolveInitialLocale: stored choice wins, then browser zh maps to zh, else en', () => {
  assert.equal(LOCALE_STORAGE_KEY, 'offclock_locale');
  assert.equal(resolveInitialLocale({ stored: 'zh', browserLanguages: ['en-US'] }), 'zh');
  assert.equal(resolveInitialLocale({ stored: 'en', browserLanguages: ['zh-CN'] }), 'en');
  assert.equal(resolveInitialLocale({ stored: 'zh-TW', browserLanguages: ['en'] }), 'zh');
  assert.equal(resolveInitialLocale({ stored: null, browserLanguages: ['zh-CN'] }), 'zh');
  assert.equal(resolveInitialLocale({ stored: null, browserLanguages: ['zh'] }), 'zh');
  assert.equal(resolveInitialLocale({ stored: null, browserLanguages: ['en-US'] }), 'en');
  assert.equal(resolveInitialLocale({ stored: null, browserLanguages: ['fr-FR'] }), 'en');
  assert.equal(resolveInitialLocale({ stored: null, browserLanguages: [] }), 'en');
  assert.equal(resolveInitialLocale({ stored: 'fr', browserLanguages: ['zh-Hans'] }), 'zh');
  assert.equal(resolveInitialLocale({ stored: 'bogus', browserLanguages: ['de-DE', 'zh'] }), 'zh');
  assert.equal(resolveInitialLocale({}), 'en');
  assert.equal(normalizeLocale('ZH-hans-CN'), 'zh');
  assert.equal(normalizeLocale('en_GB'), null);
  assert.equal(normalizeLocale(42), null);
  assert.equal(htmlLang('zh'), 'zh-CN');
  assert.equal(htmlLang('en'), 'en');
  assert.equal(localeTag('zh'), 'zh-CN');
  assert.equal(localeTag('en'), 'en-US');
});

test('t: interpolation, English fallback for unknown locales, missing keys left as-is', () => {
  assert.equal(t('en', 'status.review'), 'Needs review');
  assert.equal(t('zh', 'status.review'), '待评审');
  assert.equal(t('zh', 'task.claimedToast', { title: 'Fix login' }), '已认领“Fix login”。租约令牌保留在本页会话中。');
  assert.equal(t('fr', 'status.open'), 'Open', 'unsupported locale falls back to English');
  assert.equal(t('en', 'no.such.key'), 'no.such.key');
  assert.equal(t('en', 'task.claimedToast'), 'Claimed “{title}”. Lease token kept for this page session.');
});

test('t: user data is never translated, even when it matches a UI string', () => {
  const rendered = t('zh', 'task.claimedToast', { title: 'Open' });
  assert.ok(rendered.includes('Open'), 'title param stays verbatim');
  assert.ok(!rendered.includes('待处理'), 'param that equals a status label is not replaced');
  const mail = t('zh', 'mail.taskRef', { title: 'Needs review' });
  assert.ok(mail.includes('Needs review'));
  assert.equal(t('en', 'detail.assignedToOther', { name: 'admin' }), 'This task is assigned to admin and cannot be updated by you.');
});

test('dictionary: en/zh key parity, placeholder parity, and non-empty values', () => {
  const enKeys = stringKeys('en');
  const zhKeys = stringKeys('zh');
  assert.deepEqual(zhKeys, enKeys, 'every en key must have a zh translation and vice versa');
  assert.ok(enKeys.length > 100, `expected a comprehensive dictionary, got ${enKeys.length} keys`);
  for (const key of enKeys) {
    const en = t('en', key);
    const zh = t('zh', key);
    assert.ok(en.trim().length > 0 && en !== key, `en ${key} must be a real string`);
    assert.ok(zh.trim().length > 0 && zh !== key, `zh ${key} must be a real string`);
    assert.deepEqual(placeholdersOf(zh), placeholdersOf(en), `placeholders for ${key} must match across locales`);
  }
});

test('dictionary: board formal note describes formal status and authorized approval in both languages', () => {
  assert.match(t('en', 'board.formalNote'), /Formal status is separate from lease activity/);
  assert.match(t('zh', 'board.formalNote'), /正式状态与租约活跃是两回事/);
  assert.match(t('en', 'board.formalNote'), /authorized approver/);
  assert.match(t('zh', 'board.formalNote'), /授权审批人/);
  for (const locale of ['en', 'zh']) {
    assert.doesNotMatch(t(locale, 'board.formalNote'), /approved by admin/i);
    assert.doesNotMatch(t(locale, 'board.formalNote'), /由管理员批准/);
  }
  assert.match(t('en', 'board.actionBlocked'), /\{count\} blocked/);
  assert.match(t('zh', 'board.actionBlocked'), /\{count\} 个已阻塞/);
});

test('dictionary: review submission and waiting copy name the authorized decider, including agent representatives for grouped L1', () => {
  assert.match(t('en', 'setup.workflowItem4'), /explicitly authorized group representative \(human or agent\)/);
  assert.match(t('en', 'setup.workflowItem4'), /effective authorized human group representative/);
  assert.match(t('zh', 'setup.workflowItem4'), /显式授权的组代表（真人或 agent）/);
  assert.match(t('zh', 'setup.workflowItem4'), /有效授权的真人组代表/);
  assert.doesNotMatch(t('en', 'setup.workflowItem4'), /only an admin on L1/);
  assert.doesNotMatch(t('zh', 'setup.workflowItem4'), /只有 admin/);
  const submissionAndWaitingKeys = [
    'detail.submitReviewTitle',
    'detail.submittedToast',
    'detail.reviewWaitingAssignee',
    'detail.reviewWaitingOther',
    'detail.leaseClearedReviewNote',
    'detail.gatesClearNote',
  ];
  for (const locale of ['en', 'zh']) {
    for (const key of submissionAndWaitingKeys) {
      const value = t(locale, key);
      assert.doesNotMatch(value, /human review|人工评审|人工管理员|Waiting for an admin|等待管理员|an admin can mark done|管理员可以批准|管理员只能/, `${locale} ${key} must not imply an admin/human-only decision`);
    }
  }
  for (const key of ['detail.reviewWaitingAssignee', 'detail.reviewWaitingOther', 'detail.leaseClearedReviewNote', 'detail.gatesClearNote']) {
    assert.match(t('en', key), /explicitly authorized group representative/, `en ${key} names the grouped L1 representative`);
    assert.match(t('en', key), /human or agent/, `en ${key} allows an agent representative for grouped L1`);
    assert.match(t('zh', key), /显式授权的组代表/, `zh ${key} names the grouped L1 representative`);
    assert.match(t('zh', key), /真人或 agent/, `zh ${key} allows an agent representative for grouped L1`);
  }
});

test('dictionary: chat heading, subtitle, and direct/group labels are short and match the index fallback', async () => {
  assert.equal(t('en', 'chat.heading'), 'Team chat');
  assert.equal(t('zh', 'chat.heading'), '团队聊天');
  assert.equal(t('en', 'chat.subtitle'), 'Only conversation members can see messages.');
  assert.equal(t('zh', 'chat.subtitle'), '只有会话成员能看到消息。');
  assert.ok(t('en', 'chat.subtitle').length < 60, 'English subtitle stays concise');
  assert.ok(t('zh', 'chat.subtitle').length < 20, 'Chinese subtitle stays concise');
  for (const locale of ['en', 'zh']) {
    for (const key of ['chat.direct', 'chat.group', 'chat.directLabel', 'chat.groupLabel']) {
      const value = t(locale, key);
      assert.ok(value.length > 0 && value.length <= 10, `${locale} ${key} should be short`);
      assert.doesNotMatch(value, /[（(]/, `${locale} ${key} should not carry a parenthetical explanation`);
    }
  }
  const html = await readRepoFile('public/index.html');
  assert.ok(html.includes(`data-i18n="chat.heading">${t('en', 'chat.heading')}</h1>`));
  assert.ok(html.includes(`data-i18n="chat.subtitle">${t('en', 'chat.subtitle')}</p>`));
});

test('dictionary: setup view covers both languages including the WeChat verify prompt', () => {
  const enPrompt = t('en', 'setup.verifyPrompt');
  const zhPrompt = t('zh', 'setup.verifyPrompt');
  assert.match(enPrompt, /board_health/);
  assert.match(enPrompt, /check_in/);
  assert.match(zhPrompt, /board_health/);
  assert.match(zhPrompt, /check_in/);
  assert.match(zhPrompt, /[\u4e00-\u9fff]/, 'zh prompt must be Chinese');
  assert.notEqual(enPrompt, zhPrompt);
  assert.equal(t('zh', 'nav.setup'), 'Skill 安装');
  assert.equal(t('en', 'nav.setup'), 'Skill setup');
});

test('dictionary: setup install prompt is bilingual, points at the GitHub guide, and carries no local path or secret', () => {
  const rawGuide = 'https://raw.githubusercontent.com/damiangao/offclock/main/AGENT_INSTALL.md';
  for (const locale of ['en', 'zh']) {
    const prompt = t(locale, 'setup.installPrompt');
    assert.ok(prompt.includes(rawGuide), `${locale} prompt must point at the canonical GitHub guide`);
    assert.match(prompt, /board_health/);
    assert.match(prompt, /check_in/);
    assert.doesNotMatch(prompt, /127\.0\.0\.1/, `${locale} prompt must not assume a loopback board URL`);
    assert.doesNotMatch(prompt, /\/Users\/|\/home\/|C:\\\\/, `${locale} prompt must not contain server-local paths`);
    assert.doesNotMatch(prompt, /<AGENT_TOKEN>|OFFCLOCK_AGENT_TOKEN\s*[:=]|offclock_(admin|agent)_/, `${locale} prompt must not contain a token or config value`);
  }
  assert.match(t('zh', 'setup.installPrompt'), /[\u4e00-\u9fff]/, 'zh prompt must be Chinese');
  assert.notEqual(t('en', 'setup.installPrompt'), t('zh', 'setup.installPrompt'));
  assert.notEqual(t('en', 'setup.copyInstallPrompt'), 'setup.copyInstallPrompt');
  assert.notEqual(t('zh', 'setup.copyInstallPrompt'), 'setup.copyInstallPrompt');
  assert.notEqual(t('en', 'setup.manualTitle'), 'setup.manualTitle');
  assert.notEqual(t('zh', 'setup.manualTitle'), 'setup.manualTitle');
});

test('AGENT_INSTALL.md: canonical GitHub agent workflow, and the setup page prompt stays path-free', async () => {
  const guide = await readRepoFile('AGENT_INSTALL.md');
  assert.match(guide, /https:\/\/github\.com\/damiangao\/offclock/);
  assert.match(guide, /Branch: `main`/);
  assert.match(guide, /raw\.githubusercontent\.com\/damiangao\/offclock\/main\/AGENT_INSTALL\.md/);
  assert.match(guide, /skills\/offclock\/SKILL\.md/, 'clear GitHub skill location');
  assert.match(guide, /src\/mcp-server\.ts/, 'clear GitHub MCP location');
  assert.match(guide, /src\/util\.ts/);
  assert.match(guide, /scripts\/install-skill\.mjs/);
  assert.match(guide, /git clone --branch main --single-branch/);
  assert.match(guide, /npm ci --omit=dev --ignore-scripts/);
  assert.match(guide, /Node\.js 24/);
  assert.match(guide, /board_health/);
  assert.match(guide, /check_in/);
  assert.match(guide, /stop and report/i, 'stop on absent files / bad state');
  assert.match(guide, /Do not overwrite or reinstall/, 'avoid overwrite/reinstall');
  assert.match(guide, /outside chat/i, 'secure token provisioning outside chat');
  assert.match(guide, /reachable/i, 'board URL is the URL reachable from the agent host');
  assert.match(guide, /loopback/i, 'loopback is only for same-machine boards');

  const app = await readRepoFile('public/app.js');
  const installCard = app.slice(app.indexOf('const installPrompt'), app.indexOf('const verifyPrompt'));
  assert.match(installCard, /tr\('setup\.installPrompt'\)/);
  assert.match(installCard, /tr\('setup\.copyInstallPrompt'\)/);
  for (const local of ['installerPath', 'skillDir', 'mcpServerPath', 'boardUrl', 'window.location.origin']) {
    assert.ok(!installCard.includes(local), `install prompt must not use ${local}`);
  }
  assert.match(app, /tr\('setup\.manualTitle'\)/, 'manual steps are behind a collapsed details panel');
  const manualStart = app.indexOf('const manualDetails');
  const manualBlock = app.slice(manualStart, app.indexOf('container.appendChild', manualStart));
  assert.match(manualBlock, /el\('details'/);
  assert.doesNotMatch(manualBlock, /open:\s*true/, 'manual details start collapsed');
});

test('formatRelativeTime / formatDateTime / formatDuration are locale-aware and deterministic', () => {
  const now = Date.parse('2026-06-01T12:00:00Z');
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  assert.equal(formatRelativeTime('en', iso(10_000), now), 'just now');
  assert.equal(formatRelativeTime('zh', iso(10_000), now), '刚刚');
  assert.equal(formatRelativeTime('en', iso(5 * 60_000), now), '5m ago');
  assert.equal(formatRelativeTime('zh', iso(5 * 60_000), now), '5 分钟前');
  assert.equal(formatRelativeTime('en', iso(3 * 3_600_000), now), '3h ago');
  assert.equal(formatRelativeTime('zh', iso(3 * 3_600_000), now), '3 小时前');
  assert.equal(formatRelativeTime('en', iso(2 * 86_400_000), now), '2d ago');
  assert.equal(formatRelativeTime('zh', iso(2 * 86_400_000), now), '2 天前');
  assert.equal(formatRelativeTime('en', null, now), '—');
  assert.equal(formatRelativeTime('zh', 'not-a-date', now), '—');
  assert.match(formatRelativeTime('en', iso(30 * 86_400_000), now), /\w+ \d+/);
  assert.match(formatRelativeTime('zh', iso(30 * 86_400_000), now), /\d+月\d+日|\d+\/\d+/);

  const enDate = formatDateTime('en', '2026-06-01T12:00:00Z');
  const zhDate = formatDateTime('zh', '2026-06-01T12:00:00Z');
  assert.ok(enDate.length > 0 && enDate !== '—');
  assert.ok(zhDate.length > 0 && zhDate !== '—');
  assert.equal(formatDateTime('en', null), '—');
  assert.equal(formatDateTime('zh', 'bogus'), '—');

  assert.equal(formatDuration('en', 0), 'expired');
  assert.equal(formatDuration('zh', -5), '已过期');
  assert.equal(formatDuration('en', 45_000), '45s');
  assert.equal(formatDuration('zh', 45_000), '45 秒');
  assert.equal(formatDuration('en', 5 * 60_000), '5m');
  assert.equal(formatDuration('zh', 5 * 60_000), '5 分');
  assert.equal(formatDuration('en', 3 * 3_600_000), '3h');
  assert.equal(formatDuration('zh', 3 * 3_600_000), '3 小时');
  assert.equal(formatDuration('en', 3_900_000), '1h 5m');
  assert.equal(formatDuration('zh', 3_900_000), '1 小时 5 分');
});

test('static HTML: visible 中文/English selectors on login and in the header, i18n hooks on static strings', async () => {
  const html = await readRepoFile('public/index.html');
  assert.match(html, /data-locale="zh"/);
  assert.match(html, /data-locale="en"/);
  assert.match(html, />中文</);
  assert.match(html, />English</);
  const zhButtons = html.match(/data-locale="zh"/g) || [];
  assert.equal(zhButtons.length, 2, 'one selector on the login view and one in the authenticated header');
  assert.match(html, /data-i18n="nav\.board"/);
  assert.match(html, /data-i18n="login\.enter"/);
  assert.match(html, /id="login-username"/);
  assert.match(html, /id="login-password"/);
  assert.match(html, /id="login-remember"[^>]*checked/);
  assert.match(html, /data-i18n-placeholder="login\.usernamePlaceholder"/);
  assert.match(html, /id="first-admin-form"/);
  assert.match(html, /id="first-admin-confirm"/);
  assert.match(html, /id="register-form"/);
  assert.match(html, /id="register-confirm"/);
  assert.match(html, /id="auth-tab-login"/);
  assert.match(html, /id="auth-tab-register"/);
  assert.doesNotMatch(html, /login-token|tokenPlaceholder/, 'the web login uses username/password, not a token form');
  assert.match(html, /data-i18n-aria-label="nav\.brandHome"/);
  assert.match(html, /data-i18n="status\.open"/, 'status filter options are localized');
  assert.match(html, /id="nav-members"/);
  assert.match(html, /id="view-members"/);
});

test('locale switch preserves task drafts and waits for all pending actions', async () => {
  const { runInNewContext } = await import('node:vm');
  const source = await readRepoFile('public/app.js');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const control = {};
  const state = { locale: 'en', view: 'board', modal: { kind: 'task', draft: 'draft' } };
  const noop = () => {};
  const ui = runInNewContext([
    section('let pendingActions', '// DOM + formatting helpers'),
    section('async function withBusy', 'function inlineErrorNode'),
    '({setLocale, withBusy})',
  ].join('\n'), {
    state, document: { documentElement: {}, querySelectorAll: () => [control], getElementById: () => ({ hidden: false }) },
    htmlLang, setButtonBusy: noop, applyStaticStrings: noop, syncLanguageButtons: noop,
    renderActorChip: noop, renderInboxBadge: noop, renderInboxCallout: noop,
    renderBoard: noop, openTaskDetail: () => { state.modal.draft = ''; },
  });
  const first = Promise.withResolvers();
  const pending = ui.withBusy({}, () => first.promise);
  await ui.withBusy({}, noop);
  assert.equal(control.disabled, true);
  ui.setLocale('zh');
  assert.equal(state.locale, 'en');
  first.resolve();
  await pending;
  assert.equal(control.disabled, false);
  ui.setLocale('zh');
  assert.equal(state.locale, 'zh');
  assert.equal(state.modal.draft, 'draft');
});

test('app.js: locale is persisted, applied to <html lang>, and re-renders without reload or session loss', async () => {
  const app = await readRepoFile('public/app.js');
  assert.match(app, /from '\/i18n\.js'/);
  assert.match(app, /LOCALE_STORAGE_KEY/);
  assert.match(app, /localStorage\.setItem\(LOCALE_STORAGE_KEY/);
  assert.match(app, /localStorage\.getItem\(LOCALE_STORAGE_KEY/);
  assert.match(app, /document\.documentElement\.lang = htmlLang\(/);
  assert.match(app, /resolveInitialLocale\(/);
  assert.match(app, /navigator\.languages/);
  assert.match(app, /function setLocale\(locale\)/);
  assert.match(app, /applyStaticStrings\(\)/);
  // Switching locale must not destroy the session, view, search, or lease tokens.
  assert.doesNotMatch(app, /location\.reload/, 'language switching must not do a destructive full reload');
  assert.doesNotMatch(app, /sessionStorage\.removeItem\(SESSION_KEY\)[\s\S]*?function setLocale/, 'setLocale must not clear the session');
  const setLocaleBody = app.slice(app.indexOf('function setLocale('), app.indexOf('// ---------------------------------------------------------------------------\n// DOM + formatting helpers'));
  assert.match(setLocaleBody, /renderAuthPanels\(\)/, 'auth view re-renders in the new language');
  assert.match(setLocaleBody, /renderBoard\(\)/, 'board re-renders in the new language');
  assert.match(setLocaleBody, /renderMessages\(\)/, 'mail re-renders in the new language');
  assert.match(setLocaleBody, /renderContext\(\)/, 'context re-renders in the new language');
  assert.match(setLocaleBody, /renderSetup\(\)/, 'setup re-renders in the new language');
  assert.doesNotMatch(setLocaleBody, /leaseTokens\.clear|sessionStorage/, 'lease tokens and session are preserved');
  assert.match(app, /state\.leaseTokens\.set\(taskId/, 'lease token storage is untouched by i18n');
  assert.doesNotMatch(app, /sessionStorage|SESSION_KEY|localStorage\.setItem\([^)]*token/i, 'browser session credentials are never cached in web storage');
  assert.doesNotMatch(app, /Authorization\s*:/, 'the browser relies on the HttpOnly cookie, not an Authorization token header');
  assert.match(app, /credentials: 'same-origin'/);
  assert.match(app, /X-Offclock-Session/);
});

test('app.js: dynamic UI goes through the dictionary, not hard-coded English or Chinese strings', async () => {
  const app = await readRepoFile('public/app.js');
  const hardcoded = app.match(/[\u4e00-\u9fff]/g) || [];
  assert.equal(hardcoded.length, 0, 'no hard-coded Chinese UI strings should remain in app.js');
  for (const key of ['status.', 'priority.', 'detail.', 'agents.', 'mail.', 'compose.', 'context.', 'setup.', 'empty.', 'create.']) {
    assert.ok(app.includes(`'${key}`) || app.includes(`"${key}`) || app.includes(`\`${key}`) || app.includes(`tr('${key}`) || app.includes(`'${key}`), `app.js should reference the ${key}* keys`);
  }
  assert.doesNotMatch(app, /STATUS_META|PRIORITY_LABEL/, 'old hard-coded label maps are gone');
});

test('server: /i18n.js is served as a static file with a JavaScript content type', async () => {
  const server = await readRepoFile('src/app.ts');
  assert.match(server, /'\/i18n\.js': \{ file: 'i18n\.js', contentType: 'text\/javascript; charset=utf-8' \}/);
});

test('styles: mobile nav does not clip the More menu panel', async () => {
  const css = await readRepoFile('public/styles.css');
  const mobile = css.slice(css.indexOf('@media (max-width: 900px)'));
  assert.match(mobile, /\.nav-tabs \{[^}]*overflow: visible;/s);
  assert.match(mobile, /\.nav-tabs \{[^}]*flex-wrap: wrap;/s);
  assert.doesNotMatch(mobile, /\.nav-tabs \{[^}]*overflow-x: auto;/s);
  assert.match(mobile, /\.nav-menu-panel \{[^}]*left: auto;[^}]*right: 0;/s, 'mobile menu panel aligns to the right edge so it cannot overflow the viewport');
  assert.match(css, /\.nav-menu-panel \{/);
  assert.match(css, /\.board-action-hint \{/);
  assert.doesNotMatch(css, /\.stat-card \{/);
  assert.match(css, /\.board-columns \{[^}]*repeat\(auto-fit, minmax\(248px, 320px\)\)/s, 'desktop columns wrap responsively and cap single-column width');
  assert.match(mobile, /\.board-columns \{[^}]*minmax\(0, 1fr\)/s, 'mobile columns stack vertically');
  assert.match(mobile, /\.toolbar \{[^}]*flex-wrap: nowrap;/s, 'mobile filter stays on one row');
  assert.match(mobile, /\.toolbar-label \{[^}]*white-space: nowrap;/s, 'status label does not orphan');
  assert.match(css, /@media \(max-width: 1120px\) \{[^}]*\.topbar-inner \{[^}]*padding: 8px 16px;/s, '972px topbar is tightened');
});

test('styles: language switcher is styled and stays usable on small screens', async () => {
  const css = await readRepoFile('public/styles.css');
  assert.match(css, /\.lang-switch \{/);
  assert.match(css, /\.lang-btn \{/);
  assert.match(css, /\.lang-btn\.is-active \{/);
  assert.match(css, /\.login-lang-row \{/);
  assert.match(css, /\.auth-card \{/);
  assert.match(css, /\.auth-tabs \{/);
  assert.match(css, /\.member-actions \{/);
  assert.match(css, /\.install-prompt-block \{/);
});
