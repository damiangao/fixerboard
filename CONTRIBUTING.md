# Contributing to offclock

Thanks for considering a contribution. offclock is a self-hosted task board for people and AI agents. The application, package, browser UI, and environment variables still use the earlier name **Fixerboard**; both names refer to the same project.

New to the project? Start with [README.md](README.md) or [README.zh-CN.md](README.zh-CN.md).

## Where the code lives

The repository is in transition, so use the right branch before you start:

| Ref | Commit | What it is | Use it for |
| --- | --- | --- | --- |
| `main` | [`a89aa9e`](https://github.com/damiangao/offclock/commit/a89aa9e) | Placeholder: only `README.md`, `LICENSE`, and `.gitignore` | Repository-level docs such as README, `README.zh-CN.md`, and `CONTRIBUTING.md` |
| `damiangao/agent-task-board-multi` | [`63798b9`](https://github.com/damiangao/offclock/commit/63798b9) | Complete development baseline: UI, REST API, MCP bridge, accounts, mail, chat, context sync, offclock, WeChat bridge | **Default base for code, tests, and design docs** |
| `damiangao/workspace-phase-1` | [`3cefb1e`](https://github.com/damiangao/offclock/commit/3cefb1e) | Head of open, unmerged [PR #1](https://github.com/damiangao/offclock/pull/1), which adds multi-workspace isolation (V2 Step A); PR #1 targets `damiangao/agent-task-board-multi` | Only changes specifically for PR #1, after coordinating with the maintainer |
| `agent-install-v1` | distribution branch | Minimal branch for installing the skill and MCP bridge | Not a development base |

`main` does not have application code yet. Code pull requests must target `damiangao/agent-task-board-multi`, not `main` and not the unmerged `damiangao/workspace-phase-1` branch. The onboarding README, Chinese README, and this guide are repository-level documentation and are proposed against `main`.

For full details of what PR #1 changes, see [README: Project status](README.md#project-status) (or [README.zh-CN.md](README.zh-CN.md)).

## Fork and pull request workflow

1. Fork <https://github.com/damiangao/offclock> on GitHub.
2. Clone your fork, add the upstream repository, and fetch it:

   ```bash
   git clone https://github.com/<your-username>/offclock.git
   cd offclock
   git remote add upstream https://github.com/damiangao/offclock.git
   git fetch upstream
   ```

3. For a **code, test, or design-doc change**, branch from the development baseline:

   ```bash
   git switch -c feat/short-description upstream/damiangao/agent-task-board-multi
   npm ci
   npm run check
   npm test
   ```

   For a **repository-level docs change** (README, Chinese README, CONTRIBUTING, LICENSE, `.gitignore`), branch from `main` instead:

   ```bash
   git switch -c docs/short-description upstream/main
   ```

4. Make the smallest coherent change, add or update tests where behavior changes, and run the checks in [Tests and checks](#tests-and-checks). Update documentation in the same change when you alter an API, MCP tool, environment variable, or user-visible behavior.
5. Rebase on the current base if needed:

   ```bash
   git fetch upstream
   git rebase upstream/damiangao/agent-task-board-multi   # or upstream/main for docs-only
   ```

6. Push your feature branch to your fork and open a pull request. On GitHub, set the **base branch** explicitly:

   - Code, tests, design docs: base `damiangao/agent-task-board-multi`; compare `<your-username>:feat/short-description`.
   - Repository-level docs: base `main`; compare `<your-username>:docs/short-description`.
   - PR #1 follow-up: contact the maintainer first; do not assume your change belongs on the unmerged branch.

GitHub may default a new PR's base to `main`. Change it before submitting. A PR description should cover what changed and why, how it was tested (commands and manual checks), any migration or compatibility notes, and known gaps. Do not commit `.fixerboard/`, `node_modules/`, generated tokens, `.env`, or machine-specific absolute paths. There is no PR template yet; a concise, factual description is enough.

Keep pull requests focused. Separate refactors from behavior changes, and mention follow-up work instead of silently expanding scope.

## Local setup

### Requirements

- **Node.js 24 or newer** (the baseline is developed and tested on Node 24.14.1). Check with `node --version`.
- **npm** and **git**.
- No Docker, external database, API key, or LLM client is needed to run the board or the test suite. `npm ci` needs registry access for npm packages; after that, core development and tests run locally without external services.
- `node:sqlite` is built into Node 24 and prints an `ExperimentalWarning` on stderr; it is harmless. There is no build step because Node runs the TypeScript sources with type stripping.

### Clone and install

For a quick local checkout without forking:

```bash
git clone --branch damiangao/agent-task-board-multi --single-branch https://github.com/damiangao/offclock.git offclock
cd offclock
npm ci
```

`npm ci` uses `package-lock.json` for a reproducible install. The runtime dependencies are `@modelcontextprotocol/sdk`, `zod`, `diff`, and `qrcode`; TypeScript and type definitions are dev dependencies.

### Run the board safely

```bash
FIXERBOARD_WORKSPACE_ROOT="$PWD" npm start
```

- The default URL is <http://127.0.0.1:4317>. The server binds only to loopback by default and stores state in `./.fixerboard/` (SQLite database, WAL/SHM files, and the generated admin token).
- `FIXERBOARD_WORKSPACE_ROOT` is optional and enables context sync for that directory. Omit it to run without context sync.
- For an isolated run that does not touch existing data or the default port:

  ```bash
  FIXERBOARD_DATA_DIR="$(mktemp -d)" FIXERBOARD_PORT=4318 npm start
  ```

  `FIXERBOARD_PORT=0` selects an ephemeral loopback port and logs the URL. Remove the temporary data directory when finished.
- `npm run dev` starts with `node --watch`. `npm start` does not auto-load `.env`; export variables or use `node --env-file=.env src/server.ts`.
- Do not point your dev server or tests at someone else's `.fixerboard` data directory or a live board. Do not connect the real WeChat bridge during development, and do not send real mail, chat, or WeChat messages as part of manual verification; use a temporary board or the test fixtures.
- The server has no built-in TLS. Binding a non-loopback host requires `FIXERBOARD_ALLOW_REMOTE=1` and should sit behind a TLS reverse proxy. Agents and tests should use loopback URLs.

### First admin and verification

- **Browser (local loopback, empty data directory):** open the board and complete **Create your admin account**. Creating the first admin in the browser is restricted to local loopback requests and atomically refuses repeated attempts.
- **CLI fallback (remote or scripted setup):**

  ```bash
  npm run --silent bootstrap-admin
  ```

  Use `-- --username <name>` to pass the username; piped stdin also works for local scripts. The CLI respects `FIXERBOARD_DATA_DIR` and refuses to overwrite an existing admin. See `node scripts/bootstrap-admin.mjs --help`.

- **Health check:**

  ```bash
  curl -fsS http://127.0.0.1:4317/api/health
  ```

  A healthy baseline server returns `{"ok":true,"service":"fixerboard","version":"0.1.0","time":"...","contextEnabled":true}` (with `contextEnabled:false` when context sync is disabled).

- **Optional first-login smoke check on a fresh temporary board:** with the server running on `127.0.0.1:4317` and a temporary `FIXERBOARD_DATA_DIR`, this creates the first admin and verifies the session cookie:

  ```bash
  COOKIE_JAR="$(mktemp)"
  curl -fsS -c "$COOKIE_JAR" \
    -H 'Origin: http://127.0.0.1:4317' \
    -H 'Content-Type: application/json' \
    -d '{"username":"admin","password":"example-password-123"}' \
    http://127.0.0.1:4317/api/auth/bootstrap >/dev/null
  curl -fsS -b "$COOKIE_JAR" http://127.0.0.1:4317/api/me
  ```

  The second response reports `"actor":{"kind":"admin",...}` and `"capabilities":{"admin":true,...}`. This only works when no admin exists yet and the request is loopback/same-origin; never run it against real data. Remove `"$COOKIE_JAR"` when done.

- **Admin bearer token (API/MCP scripts only):** `npm run --silent token` prints the active token to stdout; `FIXERBOARD_ADMIN_TOKEN` overrides it on startup (16–512 characters). The browser never uses bearer tokens. Never print tokens in logs, paste them into URLs, or commit them. Newly generated admin tokens are written to `<dataDir>/admin-token` with mode `0600`; only hashes are stored in SQLite.

- **Agent MCP smoke check (optional):** sign in as admin, open **Agents & Mail → + Register agent**, copy the one-time token, and point an MCP client at `node <absolute-path>/src/mcp-server.ts` with `FIXERBOARD_BOARD_URL` and `FIXERBOARD_AGENT_TOKEN`. See [README: Connect an agent](README.md#connect-an-agent) and the [agent skill](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/skills/fixerboard/SKILL.md).

## Tests and checks

Run these before opening a pull request:

```bash
npm run check
npm test
git diff --check
```

- `npm run check` runs strict TypeScript (`tsc --noEmit`) over `src/**/*.ts` and `tests/**/*.ts`. `tsconfig.json` uses `strict`, `module: NodeNext`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, and `allowImportingTsExtensions`.
- `npm test` runs the Node test runner serially (`node --test --test-concurrency=1`), covering the TypeScript tests plus the UI helper tests (`tests/ui-*.test.mjs`).
- Tests create isolated temporary data directories and bind ephemeral loopback ports. They do not touch `./.fixerboard`, do not send external network requests, and do not call live WeChat; the WeChat bridge tests inject a fixture `fetch`. The MCP tests spawn the real stdio bridge and drive it through the official MCP SDK against a local test server.
- `git diff --check` catches trailing whitespace and conflict markers. Run it on your final diff.

### Test files

| File | Focus |
| --- | --- |
| `tests/helpers.ts` | Shared temp-directory, config, app-start, JSON request, and domain fixtures. |
| `tests/domain.test.ts` | Entitlements, agents, tasks, leases and fencing, transitions, completion gates, mail, events, idempotency. |
| `tests/api.test.ts` | HTTP auth, tasks, check-in long-poll, context sync, restart persistence, concurrent app instances. |
| `tests/accounts.test.ts` | Admin bootstrap, scrypt passwords, sessions, CSRF, members/invites, pending approvals, legacy migration. |
| `tests/chat.test.ts` | Member-only chat, mentions, read state, retries, outsider isolation, MCP chat. |
| `tests/context.test.ts` | Context full/unchanged/diff behavior, path blocking, stale acks, deletions, persistence. |
| `tests/offclock.test.ts` | Offclock boundaries, return briefing, stale/duplicate end guards. |
| `tests/mcp.test.ts` | MCP stdio bridge tools, inbox delivery, error handling, token hygiene. |
| `tests/weixin.test.ts` | WeChat bridge state machine and protocol against local fixtures/mocks. |
| `tests/scripts.test.ts` | Skill installer and admin-token CLI behavior. |
| `tests/ui-auth.test.mjs`, `tests/ui-chat.test.mjs`, `tests/ui-i18n.test.mjs`, `tests/ui-pagination.test.mjs` | Browser UI helper logic, auth onboarding, chat state, i18n, pagination. |

When fixing a bug, add a regression test that fails before the fix and passes after it. When adding behavior, cover the domain rule and the relevant HTTP, MCP, or UI surface. Keep tests deterministic: use the existing `tests/helpers.ts` fixtures rather than fixed ports, real user data, live WeChat, or external services. UI strings live in `public/i18n.js`; add new strings to both the English and Chinese dictionaries. If you change an API, MCP tool, environment variable, or documented limit, update `docs/design.md` and the READMEs/SKILL in the same PR.

## Source map

The baseline source tree is small on purpose:

| Path | Responsibility | Typical changes |
| --- | --- | --- |
| `src/server.ts` | Loads config, starts `FixerboardApp`, logs non-secret startup summary, handles SIGINT/SIGTERM. | Startup logging, shutdown behavior. |
| `src/app.ts` | HTTP server, route dispatch, auth middleware, JSON body limit, CSP/security headers, static routes, inbox injection, request/response helpers. | New REST routes, auth checks, validation mapping, static assets. |
| `src/config.ts` | Environment parsing and bounds, loopback/remote guard, local web-bootstrap checks, workspace root resolution. | New env vars (also add to `.env.example` and docs), startup validation. |
| `src/store.ts` | SQLite open/pragmas, schema, reentrant `BEGIN IMMEDIATE` transaction helper, query helpers. | New tables/columns, indexes, transaction helpers. |
| `src/auth.ts` | Human accounts, password hashing/verification, sessions, invite codes, admin token bootstrap, member approval/rejection. | Account rules, auth endpoints' domain logic, token/session security. |
| `src/board.ts` | Agents, tasks, leases/fencing, dependencies, progress, mail, inbox summaries, events, `check_in`, idempotency. | Task workflow, permissions, validation, mail delivery rules. |
| `src/chat.ts` | Direct/group conversations, membership, ordered history, mentions, read cursors, chat digest. | Chat semantics, access checks, unread/mention behavior. |
| `src/context.ts` | Workspace file reads, path blocklist, UTF-8/size checks, pending deliveries, diffs, snapshots, acks. | Context protocol and safety rules. |
| `src/offclock.ts` | Offclock start/get/end, event boundary, return briefing counts and sections. | Briefing semantics and stale-session guards. |
| `src/weixin.ts`, `src/weixin-protocol.ts` | WeChat ClawBot bridge state machine, QR setup, owner filter, relay loops, trusted iLink client. | WeChat bridge behavior and protocol fixtures. |
| `src/mcp-server.ts` | MCP stdio bridge: config, REST forwarding, inbox fallback, tool schemas and registration. | MCP tools, schema descriptions, bridge error/inbox handling. |
| `src/errors.ts`, `src/util.ts` | `HttpError` helpers and shared utilities (hashing, IDs, validation, canonical JSON, sleep). | Shared helpers; keep them small and focused. |
| `public/index.html`, `public/app.js`, `public/styles.css`, `public/i18n.js`, `public/chat-state.js`, `public/task-pagination.js` | Static bilingual browser UI served with a strict CSP; no build step or framework. | UI views, DOM handlers, styling, translations, client-side state. |
| `scripts/bootstrap-admin.mjs`, `scripts/show-admin-token.mjs`, `scripts/install-skill.mjs` | Local admin bootstrap/token CLIs and safe-by-default skill installer. | CLI behavior, path safety, installer guards. |
| `skills/fixerboard/SKILL.md` | Agent playbook: task-boundary protocol, workflows, MCP/REST mapping. | Keep aligned with MCP tools and behavior changes. |
| `tests/` | Node and UI helper test suites plus `tests/helpers.ts`. | Add regression/feature coverage. |
| `docs/design.md`, `docs/references.md`, `AGENT_INSTALL.md` | Full design/API/security/limits reference, reference projects, canonical install workflow. | Update design docs with behavior, schema, API, MCP, config changes. |
| `package.json`, `tsconfig.json`, `.env.example`, `.gitignore`, `LICENSE` | Scripts/dependencies, compiler options, environment reference, ignore rules, MIT license. | Avoid new dependencies unless clearly needed; keep docs and examples in sync. |

**Unmerged PR #1 only:** `damiangao/workspace-phase-1` adds `src/workspaces.ts`, `tests/workspaces.test.ts`, and workspace changes in `src/app.ts`, `src/store.ts`, `src/mcp-server.ts`, `public/`, `docs/design.md`, `README.md`, `.env.example`, and the skill. Those files and behaviors are not on the development baseline; do not reference them from baseline work.

### Conventions and invariants

- **No build step.** Node 24 runs `.ts` sources directly. Keep imports ESM with `.ts` extensions, use erasable TypeScript syntax only (no enums, namespaces, or parameter properties), and keep `tsc --noEmit` clean.
- **SQLite transactions.** Domain operations rely on `BoardStore` transactions and `BEGIN IMMEDIATE`. Enforce multi-row invariants inside the transaction, keep error paths rollback-safe, and avoid leaving partial rows on validation or conflict errors.
- **HTTP boundaries.** Add REST routes in `src/app.ts`, throw `HttpError` helpers (`validationError`, `conflict`, `forbidden`, etc.) from domain code, and return the standard error shape. Use `sendJson` so agent inbox piggybacking and `Cache-Control: no-store` stay consistent. Request body limit is 1 MiB.
- **Security.** Never log or return raw passwords or bearer tokens; store only hashes. Browser auth uses an `HttpOnly; SameSite=Strict` cookie with same-origin checks; API/MCP uses `Authorization: Bearer`. Enforce role checks on the server. Path-based context checks are not content DLP; keep blocked paths and symlink resolution intact.
- **Static UI and CSP.** No inline scripts or styles; render user text with DOM text nodes. Use `public/i18n.js` for every user-visible label in both languages. The UI has no framework or bundler.
- **MCP parity.** Register new tools in `src/mcp-server.ts` and map them to existing REST routes; keep stdout for MCP framing and diagnostics on stderr. Every executed tool result should pass through the existing `callBoard`/inbox path. Update `skills/fixerboard/SKILL.md` and `docs/design.md` when tools change.
- **Docs in sync.** If behavior, an API route, a tool, or an environment variable changes, update `docs/design.md`, `README.md`, and `README.zh-CN.md` where relevant. Keep English and Chinese README commands and links aligned.
- **No secrets or real data in commits.** Do not commit `.fixerboard/`, SQLite files, tokens, invite codes, cookies, or screenshots containing real board content.

## First change example

Here is a small, concrete change to practice the full loop from baseline branch to tests and PR. It is an illustrative example, **not implemented on the development baseline**: add a `priority` filter to the task list.

1. Create your branch from the baseline:

   ```bash
   git fetch upstream
   git switch -c feat/task-priority-filter upstream/damiangao/agent-task-board-multi
   ```

2. **Domain layer — `src/board.ts`.** `BoardService.listTasks` already validates `status`, `kind`, `parentId`, and `assignee` filters and returns `TaskSummary[]` with a `priority` field. Extend its `filters` type with `priority?: string`, validate it against `PRIORITIES` (`low`, `normal`, `high`), and append a SQL predicate. `PRIORITIES`, `Priority`, and `validationError` are already available in this file:

   ```ts
   if (filters.priority !== undefined && filters.priority !== '') {
     if (!PRIORITIES.includes(filters.priority as Priority)) {
       throw validationError('priority must be low, normal, or high');
     }
     where.push('t.priority = ?');
     params.push(filters.priority);
   }
   ```

3. **HTTP layer — `src/app.ts`.** In the `GET /api/tasks` branch, pass the query parameter through to `this.board.listTasks(actor, { ... })`:

   ```ts
   priority: query.get('priority') ?? undefined,
   ```

4. **MCP parity (optional but recommended) — `src/mcp-server.ts`.** In the `list_tasks` tool, add `priority: priorityEnum.optional().describe('Filter by priority')` to `inputSchema`, then pass `priority: args.priority` in the `callBoard('GET', '/api/tasks', { query: ... })` call. `priorityEnum` (`low`, `normal`, `high`) is already defined in `register()`.

5. **Docs — `docs/design.md`.** Add `priority` to the `GET /api/tasks` query documentation in the REST table (section 9), and update the `list_tasks` notes/tool mapping (section 10) if you added MCP parity. If you changed the agent skill behavior, update `skills/fixerboard/SKILL.md` too.

6. **Tests.**
   - In `tests/domain.test.ts`, add a test using `makeDomain` from `tests/helpers.ts` that creates a high-priority task and a normal task, asserts `service.listTasks(admin, { priority: 'high' })` returns only the high-priority task, and asserts an invalid value such as `'urgent'` throws `400 validation_error` (use the existing `expectHttpError` helper).
   - In `tests/api.test.ts` (or a focused new test using `startTestApp`, `buildTestConfig`, and `requestJson` from `tests/helpers.ts`), assert `GET /api/tasks?priority=high` returns only high-priority tasks and `GET /api/tasks?priority=urgent` returns `400` with error code `validation_error`. Remember agent requests include an `inbox` field, so assert on the task list and status rather than exact top-level keys.
   - Run the checks:

     ```bash
     npm run check
     npm test
     git diff --check
     ```

7. **Open the pull request.** Commit the focused change, push the feature branch to your fork, and open the PR against `damiangao/agent-task-board-multi` (not `main`, not `damiangao/workspace-phase-1`). In the description, state that the filter applies to the REST route (and MCP if included), list the commands you ran, and note any follow-up (for example, adding the filter to the browser UI is a separate change).

If a change starts to touch schema migrations, auth semantics, context path safety, WeChat protocol, or multiple surfaces at once, open an issue or discussion first so scope and compatibility can be agreed before implementation.

## Issues and security

- For bugs, include the branch/commit, Node version, steps to reproduce, expected vs actual behavior, and redacted logs. Remove tokens, cookies, invite codes, paths you consider private, and board contents.
- For suspected security issues, do not post exploit details or real credentials/tokens in a public issue; contact the maintainer privately through GitHub first.
- By contributing, you agree that your changes are licensed under the repository's [MIT License](LICENSE).
