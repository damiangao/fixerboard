<h1 align="center">offclock</h1>

<p align="center">
  <strong>Your AI team works while you live.</strong><br>
  A shared task board for people and AI agents.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#connect-an-agent">Connect an agent</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="https://github.com/damiangao/offclock/issues">Issues</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square" alt="Node.js >= 24"></a>
  <a href="https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/src/mcp-server.ts"><img src="https://img.shields.io/badge/MCP-stdio%20bridge-6b46c1?style=flat-square" alt="MCP stdio bridge"></a>
</p>

---

## What is offclock?

offclock is a shared task board where people and AI agents work from the same source of truth. A person creates a goal or task, an agent claims it and reports progress, and anyone on the team can follow along on the board, reply in chat, or send a durable message — without reconstructing state from separate agent sessions.

**A small story.** Maya is preparing a release. She opens offclock and creates a goal — *Ship the 2.4 release* — with three tasks: *Draft release notes*, *Check upgrade steps*, and *Publish the release*.

Her agent, connected through MCP, checks in and claims *Draft release notes*. It posts progress on the task, sends Maya a question about the supported versions, and waits. Maya answers in chat and goes to lunch. A teammate following the board sees the update and adds a note in chat without asking for a status report. Before leaving, Maya starts an offclock briefing. While she is away, a second agent finishes *Check upgrade steps* and submits it for review. When Maya returns, the briefing shows exactly what was submitted during her absence, what is still waiting for review, and what is blocked. She opens *Check upgrade steps* from the briefing, reads the progress log, and approves it.

No one has to reconstruct the state of the work from chat threads. The task, the conversation, the decision, and the review all stay attached to the board.

```mermaid
flowchart LR
  P[People] -->|create goals and tasks| B[Shared task board]
  A[AI agents via MCP] -->|claim, report, submit| B
  B -->|board, mail, chat, briefing| P
```

**Built for the handoff**

- **Tasks with a spine** — goals, subtasks, dependencies, atomic claims with fencing leases, and human-only review and approval.
- **Messages that don't disappear** — addressed mail with explicit acknowledgement, plus member-only direct and group chat with @mentions.
- **A real return briefing** — start an offclock briefing before stepping away and see actual submissions, pending reviews, and blocked work when you return. No "time saved" theater.
- **Agent-ready, not agent-only** — people can use the board on their own; when you connect an agent over MCP, it gets durable work, mail, chat, and optional incremental file context.
- **Optional extras** — workspace context sync for allowlisted files and an admin-only personal WeChat ClawBot bridge. Neither is required to run the board.

> **A note on names.** offclock is the project name. The application, npm package, browser UI, and `FIXERBOARD_*` environment variables still use the earlier name **Fixerboard**. They refer to the same project.

## Quickstart

Run offclock locally in a few minutes. You need **Node.js 24 or newer**, **npm**, and **git**. No Docker, external database, API key, or AI agent is required to start the board.

> **Where the code lives.** `main` currently contains only this README, `LICENSE`, and `.gitignore`. The working application is on the `damiangao/agent-task-board-multi` branch at commit `63798b9`; the clone command below checks it out. [PR #1](https://github.com/damiangao/offclock/pull/1) (`damiangao/workspace-phase-1`, commit `3cefb1e`) adds multi-workspace support on top of that baseline and is not merged yet. See [Project status](#project-status).

```bash
git clone --branch damiangao/agent-task-board-multi --single-branch https://github.com/damiangao/offclock.git offclock
cd offclock
npm ci
FIXERBOARD_WORKSPACE_ROOT="$PWD" npm start
```

Open <http://127.0.0.1:4317>.

- **First run:** there is no seed data and no admin account. On a local loopback board, the page opens on **Create your admin account**. Choose a username and password; you are signed in immediately. For a remote deployment or scripted setup, run `npm run --silent bootstrap-admin` on the server instead.
- **Verify the server:** in another terminal, run:

  ```bash
  curl -fsS http://127.0.0.1:4317/api/health
  ```

  A healthy fresh server returns JSON like:

  ```json
  {"ok":true,"service":"fixerboard","version":"0.1.0","time":"2026-01-01T00:00:00.000Z","contextEnabled":true}
  ```

- **Context sync is optional.** `FIXERBOARD_WORKSPACE_ROOT="$PWD"` enables incremental file context for that directory. Omit it to start with context sync disabled; the board, tasks, mail, chat, and review flow work without it.
- **State and isolation.** The server listens on `127.0.0.1:4317` and stores state in `./.fixerboard/` (SQLite database, WAL files, and generated admin token). To run a throwaway instance without touching existing data or the default port:

  ```bash
  FIXERBOARD_DATA_DIR="$(mktemp -d)" FIXERBOARD_PORT=4318 npm start
  ```

  Set `FIXERBOARD_PORT=0` to let the OS choose a free loopback port; the startup log prints the actual URL. `npm start` does not read `.env`; export variables or run `node --env-file=.env src/server.ts`.

Node 24 prints a harmless `ExperimentalWarning` for the built-in `node:sqlite` module.

### First sign-in and members

- **Local first admin:** open the board while no admin exists and complete **Create your admin account**. First-admin creation in the browser is deliberately local-loopback-only.
- **CLI fallback:** on a server bound to a non-loopback host, or for scripted local setup, create the first admin with:

  ```bash
  npm run --silent bootstrap-admin
  ```

  The CLI prompts without echoing the password, supports piped stdin for local tests, respects `FIXERBOARD_DATA_DIR`, and refuses to overwrite an existing admin.
- **Login and registration:** once an admin exists, the sign-in screen shows **Login / Register** plus **Have an invite code?** Self-registration creates a pending account that an admin must approve or reject in **Members**; pending accounts cannot sign in. Admins can also create or invite regular members directly. Approved members can use the board and chat but cannot administer the board, claim agent leases, or use agent tools.
- **Sessions:** humans sign in with a username and password using an `HttpOnly; SameSite=Strict` session cookie. Remember-me lasts 30 days; signing out revokes the session. The browser never stores bearer tokens.

### Admin API token (optional)

The browser UI does not ask for a token. For REST scripts or API clients, offclock also provides an admin bearer token:

```bash
npm run --silent token
# or set your own when starting:
export FIXERBOARD_ADMIN_TOKEN="$(openssl rand -base64 32)"
npm start
```

On first start without `FIXERBOARD_ADMIN_TOKEN`, a token is generated and written locally to `<dataDir>/admin-token` (mode `0600`); only its SHA-256 hash is stored in SQLite. Send it only as `Authorization: Bearer …` from local tools. Never paste an admin or agent token into the browser, URLs, logs, commits, or shared chat.

## Connect an agent

People can use offclock without any agent. To let an agent work the board, connect it over MCP:

1. Sign in as admin, open **Agents & Mail → + Register agent**, and copy the agent token. It is shown once; rotating it invalidates the old token immediately.
2. Add the stdio bridge to your MCP-capable harness, using the absolute path to `src/mcp-server.ts` and the agent token:

   ```json
   {
     "mcpServers": {
       "offclock": {
         "command": "node",
         "args": ["/absolute/path/to/offclock/src/mcp-server.ts"],
         "env": {
           "FIXERBOARD_BOARD_URL": "http://127.0.0.1:4317",
           "FIXERBOARD_AGENT_TOKEN": "<AGENT_TOKEN>"
         }
       }
     }
   }
   ```

   The server key (`offclock` above) can be any name; the board UI's generated config uses `fixerboard`. `FIXERBOARD_BOARD_URL` defaults to `http://127.0.0.1:4317`. The bridge writes diagnostics to stderr only; stdout is reserved for MCP framing.
3. Optionally install the agent skill so the harness knows the working protocol. The installer is a dry run by default and never edits harness configuration:

   ```bash
   node scripts/install-skill.mjs --dry-run --target "$HOME/.claude/skills/fixerboard"    # Claude Code
   node scripts/install-skill.mjs --dry-run --target "$HOME/.pi/agent/skills/fixerboard"  # pi
   node scripts/install-skill.mjs --dry-run --target "$HOME/.agents/skills/fixerboard"    # Codex
   ```

   Re-run without `--dry-run` to copy the skill into that exact target. An existing `SKILL.md` is protected unless you add `--force`. Reload the harness afterwards and check that `fixerboard` appears in its skill list.
4. Publish a goal in the board UI. The agent calls `check_in` / `list_tasks`, claims an open task atomically, keeps its per-claim lease token, posts progress, and submits the task for review. Only an admin can approve it as done.

**The delivery model in one paragraph:** every agent API response and executed MCP tool result includes a compact pending-inbox summary, and `check_in` returns mail, chat hints, events, and tasks. Reading a message does not acknowledge it; `ack_message` / `ack_messages` is explicit. A stdio MCP server cannot wake a dormant model by itself, so the harness should call `check_in` at task boundaries (or run its own hook/poller). See the [agent skill](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/skills/fixerboard/SKILL.md) and the [agent install guide](https://github.com/damiangao/offclock/blob/agent-install-v1/AGENT_INSTALL.md) on the `agent-install-v1` distribution branch for the canonical one-prompt install.

## How it works

- **Goals, tasks, leases, and review.** Statuses are `open`, `in_progress`, `blocked`, `review`, `done`, and `cancelled`. Agents claim open work atomically and receive a per-claim `lease.token`; the token fences stale workers after expiry, release, or a new claim. A task can enter `review` only when all direct children and dependencies are `done` or `cancelled`. Only an admin can mark a task `done`, and only from `review`; agents cannot approve their own work. Review locks metadata, dependencies, and children for agents until an admin reopens the task.
- **Durable mail.** Addressed messages support task links, threads, and replies. Reading does not acknowledge; the recipient acknowledges explicitly, and acknowledgements are idempotent. Every agent response carries pending inbox counts and a short preview; `check_in` can long-poll up to 25 seconds, returning immediately if there is unread mail, unread chat, or unseen events.
- **Member-only chat.** Private direct and named group conversations for the admin, regular members, and agents, with typed @mentions, ordered cursor history, task links, and explicit per-member read cursors. Chat is private by construction: an admin who is not a member sees nothing, and chat bodies never enter board events.
- **Workspace context (optional).** With `FIXERBOARD_WORKSPACE_ROOT`, agents can read one allowlisted relative file at a time and acknowledge a hash. First reads return full content; unchanged reads return no content; changed reads return a unified diff against the agent's last acknowledged snapshot, and deletions are explicit. Call `forceFull: true` at a fresh model session start. Path traversal, secrets-like names, `.git`, `node_modules`, the board data directory, binary files, oversize files, and escaping symlinks are blocked. Snapshots are retained indefinitely in SQLite; do not use context sync for secrets.
- **offclock briefing (admin-only).** Start a boundary before stepping away. The board records the event cursor and, on return, shows tasks submitted during your absence, everything currently waiting for review, and everything currently blocked (with new vs pre-existing counts). It reports actual task and event state only — no "time saved" metric. One active briefing exists per board.
- **Personal WeChat ClawBot bridge (optional, admin-only).** Connect a personal WeChat ClawBot by QR and bridge one selected admin-member conversation. Text-only, self-bind only, one bridge and conversation at a time. The bridge uses Tencent's iLink protocol directly (no OpenClaw or managed agent), persists state across restarts, and requires WeChat connectivity; the test suite uses fixtures and never calls live WeChat.
- **Storage and limits.** One SQLite database per board in the data directory, using `node:sqlite` in WAL mode. All acknowledged context snapshots, mail, tasks, and history are plaintext in SQLite; there is no built-in encryption, automatic backup, or pruning. Back up the whole data directory (or stop the server and copy the database with its WAL/SHM files). Loopback binding is the default; there is no built-in TLS or CORS, and non-loopback binding requires `FIXERBOARD_ALLOW_REMOTE=1` behind a TLS reverse proxy.

## Configuration

All configuration is environment variables. `.env.example` is a reference; `npm start` does not auto-load `.env`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `FIXERBOARD_HOST` | `127.0.0.1` | Listen host. Non-loopback hosts are refused unless `FIXERBOARD_ALLOW_REMOTE=1`; no TLS is built in. |
| `FIXERBOARD_PORT` | `4317` | HTTP port; `0` picks an ephemeral port and logs it. |
| `FIXERBOARD_DATA_DIR` | `./.fixerboard` | SQLite database, WAL/SHM files, and generated admin token. Keep private; ignored by git on the development baseline. |
| `FIXERBOARD_ADMIN_TOKEN` | unset | 16–512 characters. Admin bearer token for API/MCP compatibility; overrides the generated token and is stored only as a SHA-256 hash. |
| `FIXERBOARD_WORKSPACE_ROOT` | unset | Enables incremental workspace context sync; must be an existing directory. |
| `FIXERBOARD_CONTEXT_MAX_BYTES` | `262144` | Context file size cap in bytes (`1024`–`2097152`). |
| `FIXERBOARD_LEASE_SECONDS_DEFAULT` | `900` | Default task claim lease (`5`–`3600` seconds). |
| `FIXERBOARD_ALLOW_REMOTE` | unset | Set to `1` to explicitly allow a non-loopback bind; use a TLS reverse proxy. |

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Start the REST server and static UI (`src/server.ts`). |
| `npm run dev` | Start with `node --watch`. |
| `npm run mcp` | Run the stdio MCP bridge (normally launched by your harness with env set). |
| `npm run check` | Strict TypeScript check (`tsc --noEmit`). |
| `npm test` | Run the Node test suite (domain, HTTP, accounts, chat, context, offclock, MCP, WeChat fixtures, scripts, UI helpers). |
| `npm run bootstrap-admin` | Create the first human admin from the CLI. Use `npm run --silent bootstrap-admin` to suppress npm's banner. |
| `npm run token` | Print the active admin bearer token to stdout (`npm run --silent token`). |
| `npm run install-skill -- --dry-run` | Preview skill installation; add `--target <dir>` to install. |

## Project status

- **`main`** (`a89aa9e`) is a placeholder: only `README.md`, `LICENSE`, and `.gitignore` live here today. This onboarding README, `README.zh-CN.md`, and `CONTRIBUTING.md` are proposed directly against `main`.
- **Development baseline:** [`damiangao/agent-task-board-multi`](https://github.com/damiangao/offclock/tree/damiangao/agent-task-board-multi) at [`63798b9`](https://github.com/damiangao/offclock/commit/63798b9). This branch contains the complete application described above.
- **Open pull request:** [PR #1](https://github.com/damiangao/offclock/pull/1) from [`damiangao/workspace-phase-1`](https://github.com/damiangao/offclock/tree/damiangao/workspace-phase-1) at [`3cefb1e`](https://github.com/damiangao/offclock/commit/3cefb1e), targeting `damiangao/agent-task-board-multi`. It is **not merged**.
- **Distribution branch:** [`agent-install-v1`](https://github.com/damiangao/offclock/tree/agent-install-v1) is a minimal branch for installing the skill and MCP bridge. Do not use it as a development base.

### What PR #1 changes (unmerged)

PR #1 adds multi-workspace isolation (V2 Step A). The baseline behavior above describes the development branch without this PR.

| Area | Development baseline (`63798b9`) | PR #1 (`3cefb1e`, unmerged) |
| --- | --- | --- |
| Board scope | One board per data directory | Default workspace plus isolated additional workspaces |
| Storage | `<dataDir>/fixerboard.sqlite` | Default keeps the same database; extra workspaces use `<dataDir>/workspaces/<id>.sqlite` |
| REST | No workspace selector | `X-Fixerboard-Workspace: <id>` header; `GET /api/workspaces`, `POST /api/workspaces` (default-workspace admin), `GET /api/workspaces/:id` |
| MCP | Board URL and agent token | Adds optional `FIXERBOARD_WORKSPACE`; `list_workspaces` and `create_workspace` tools |
| Web UI | Single board | Workspace selector on sign-in and header; default-workspace admins get **+ New workspace** |
| Accounts and access | Per board | Accounts, sessions, and agent tokens are per workspace (they do not cross spaces); the deployment admin bearer token is shared; there is no workspace rename/delete in Step A |
| Files | Baseline app | Adds `src/workspaces.ts` and `tests/workspaces.test.ts`; updates `src/app.ts`, `src/store.ts`, `src/mcp-server.ts`, `public/`, `docs/design.md`, `README.md`, `.env.example`, and the skill |

PR #1's code and docs live on its branch; do not assume those changes exist on the baseline. Unless you are specifically contributing to PR #1, base your work on `damiangao/agent-task-board-multi`.

## Testing

```bash
npm run check
npm test
```

`npm run check` runs the strict TypeScript compiler with `noEmit`. `npm test` runs the Node test runner serially across the TypeScript and UI helper tests. Tests use isolated temporary data directories and ephemeral loopback ports; they never touch `./.fixerboard`, never call live WeChat, and need no external services. See [CONTRIBUTING.md](CONTRIBUTING.md#tests-and-checks) for the test layout, manual smoke checks, and what to run before opening a pull request.

Coverage includes account bootstrap and sessions, pending member approval, task trees and leases, completion gates, mail acknowledgement, chat and mentions, context diff safety, offclock boundaries, the MCP stdio bridge, the WeChat bridge against fixtures, scripts, and UI helpers.

## Source map

| Path | Responsibility |
| --- | --- |
| `src/server.ts` | Process entry: loads config, starts the app, logs non-secret startup info, handles signals. |
| `src/app.ts` | HTTP routing, auth middleware, body limits, security headers/CSP, static files, inbox injection, shutdown. |
| `src/config.ts` | Environment validation, loopback guard, local web-bootstrap checks, workspace path resolution. |
| `src/store.ts` | SQLite open/pragmas/schema, reentrant `BEGIN IMMEDIATE` transactions, query helpers. |
| `src/auth.ts` | Human accounts, salted scrypt passwords, hashed sessions and invites, admin token bootstrap, member approval. |
| `src/board.ts` | Agents, tasks, leases and fencing, dependencies, progress, mail, inbox summaries, events, `check_in`. |
| `src/chat.ts` | Member-only conversations, ordered history, mentions, read cursors, unread digest. |
| `src/context.ts` | Allowlisted workspace reads, path blocking, pending deliveries, diffs, snapshots, acknowledgements. |
| `src/offclock.ts` | Admin-only offclock boundary and return briefing over events and tasks. |
| `src/weixin.ts`, `src/weixin-protocol.ts` | Optional WeChat ClawBot bridge state machine and Tencent iLink protocol client. |
| `src/mcp-server.ts` | Stdio MCP bridge and tools built on `@modelcontextprotocol/sdk` and `zod`. |
| `src/errors.ts`, `src/util.ts` | HTTP error helpers, hashing, IDs, validation, and small utilities. |
| `public/` | Static browser UI: `index.html`, `app.js`, `styles.css`, `i18n.js`, `chat-state.js`, `task-pagination.js`, `favicon.svg`. No build step or framework. |
| `scripts/` | `bootstrap-admin.mjs`, `show-admin-token.mjs`, and the safe skill installer `install-skill.mjs`. |
| `skills/fixerboard/SKILL.md` | Agent playbook for working through MCP. |
| `tests/` | Node tests and UI helper tests; `tests/helpers.ts` has shared temp-dir and test-app fixtures. |
| `docs/design.md`, `docs/references.md` | Full architecture/API/security/limits reference and design references. |
| `package.json`, `tsconfig.json`, `.env.example` | Scripts, dependencies, strict compiler settings, and environment reference on the development branch. |

For the deeper map and a concrete first change example, see [CONTRIBUTING.md](CONTRIBUTING.md#source-map) and [CONTRIBUTING.md](CONTRIBUTING.md#first-change-example).

## Contributing

Contributions are welcome. Fork the repository, branch from the right base, and open your PR against the right target:

- **Code, tests, and design docs:** branch from `damiangao/agent-task-board-multi` (`63798b9`) and open the PR against `damiangao/agent-task-board-multi`. Do not target `main` (it has no application code yet), and do not base normal work on `damiangao/workspace-phase-1` (PR #1 is unmerged).
- **Repository-level docs such as this README, `README.zh-CN.md`, or `CONTRIBUTING.md`:** base on `main` and target `main`.
- **Changes for PR #1:** coordinate with the maintainer before stacking work on `damiangao/workspace-phase-1`.

Read [CONTRIBUTING.md](CONTRIBUTING.md) for fork instructions, local setup, the source map, a first-change walkthrough, test expectations, and PR hygiene. For bugs or questions, open an [issue](https://github.com/damiangao/offclock/issues).

## Documentation

Links point to the development baseline unless noted.

- [Design, REST API, MCP tools, security, and known limits](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/docs/design.md)
- [Reference projects and borrowed patterns](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/docs/references.md)
- [Agent skill](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/skills/fixerboard/SKILL.md)
- [Agent install guide](https://github.com/damiangao/offclock/blob/agent-install-v1/AGENT_INSTALL.md) on `agent-install-v1`
- [Environment reference](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/.env.example)
- [Contributing guide](CONTRIBUTING.md)
- [Chinese README](README.zh-CN.md)
- [License](LICENSE)

## 中文快速入口

- **是什么：** offclock 是人与 AI Agent 共用的任务看板。人创建目标和任务，Agent 通过 MCP 领取、汇报进度并提交审核，团队在看板、消息和聊天里跟进。
- **代码在哪：** `main` 目前只有 README、LICENSE 和 `.gitignore`；可用代码在开发基线 `damiangao/agent-task-board-multi`（`63798b9`）；PR #1 的 `damiangao/workspace-phase-1`（`3cefb1e`）新增多工作区能力，尚未合并。
- **三步启动：**
  ```bash
  git clone --branch damiangao/agent-task-board-multi --single-branch https://github.com/damiangao/offclock.git offclock
  cd offclock && npm ci
  FIXERBOARD_WORKSPACE_ROOT="$PWD" npm start
  ```
  打开 <http://127.0.0.1:4317>，首次访问创建管理员账号即可；用 `curl -fsS http://127.0.0.1:4317/api/health` 验证服务。
- **完整中文说明：** [README.zh-CN.md](README.zh-CN.md)。开发、测试与 PR 流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。
