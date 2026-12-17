# offclock

A durable workbench for humans and multiple agents: **goals → subtasks → claims → progress → human review**, **addressed mail with explicit acknowledgement**, **member-only direct/group chat with @mentions**, and **hash/diff workspace context sync**.

offclock is three surfaces over one SQLite database and one REST server:

- **Browser UI** (`/`) — polished bilingual human onboarding: an empty local board opens directly on **Create your admin account** (username, password, confirm → signed in immediately), while existing boards show clear **Login / Register** tabs plus the **Have an invite code?** route. Self-registration creates a pending account that an admin approves or rejects in **Members** (no login or permissions until approved). Signed-in humans use username/password with an HttpOnly session cookie (remember-me default 30 days, logout revocation), the responsive goal board, task detail, subtasks, dependencies, agents & mail, **Chat** (direct/group conversations including regular members, @mention picker, live polling), **Members** (admin-only invite/create, one-time invite codes, pending approvals/rejections), context baselines, admin Offclock return briefing, and a concise Skill 安装 guide (register agent, copyable MCP config template, same-host skill install commands, WeChat verification prompt). The board loads all task pages via offset pagination (up to the server offset cap) so tasks appended after the first 500 stay visible.
- **UI language (中文 / English)** — a visible 中文 / English switcher at the top-right of the auth screen and at the top-right of the authenticated header on desktop and mobile. The first visit follows the browser language (Chinese → Simplified Chinese, anything else → English); the choice persists in `localStorage` (`offclock_locale`) and sets `<html lang>` (`zh-CN` / `en`). Switching re-renders the current view in place — no page reload, and the signed-in session, board search/filter, and lease tokens are preserved. Static and dynamic UI strings (task status/priority, forms, Offclock, agent mail, context sync, skill setup including the WeChat verification prompt, common alerts, and dates/times) come from the explicit dictionary in `public/i18n.js`; user data such as task titles, mail bodies, agent names, ids, paths, tokens, and config values is always shown verbatim and never translated, even if it matches a UI string. Server error messages returned by the API are shown as-is. Open dialogs keep their original language until reopened to preserve drafts. Language controls are disabled while a form action is pending.
- **REST app server** — Node 24 + `node:sqlite`; loopback by default; human Web sessions use an HttpOnly `SameSite=Strict` cookie with same-origin/CSRF protection; agent and admin API/MCP credentials remain `Authorization: Bearer` tokens.
- **MCP stdio bridge** (`src/mcp-server.ts`) — official `@modelcontextprotocol/sdk` + `zod`; forwards agent tools to the REST board; diagnostics go to stderr only.
- **Board workspaces (multi-workspace)** — the default (V1) board plus any number of isolated second boards, each with its own database, agents, human accounts, mail, chat, events, context baselines, and WeChat bridge state. Target a workspace with the `X-Offclock-Workspace` REST header, the `OFFCLOCK_WORKSPACE` MCP env, or the Web workspace selector; omit the header for the legacy default-only behaviour.
- **Personal WeChat ClawBot bridge** (`src/weixin.ts`, admin-only in **Chat**) — direct self-bind QR setup for a personal WeChat ClawBot using the documented Tencent iLink protocol (no OpenClaw or managed agent), bridging exactly one selected admin-member conversation with owner-only text inbound and context-bearing reply relay.
- **Skill + installer** (`skills/offclock/SKILL.md`, `scripts/install-skill.mjs`) — operating instructions for agents; safe dry-run installer that only writes to an explicit `--target`. The canonical GitHub install workflow is [AGENT_INSTALL.md](AGENT_INSTALL.md) on the `agent-install-v1` distribution branch.

Design details, the full API reference, security model, and honest limits live in [docs/design.md](docs/design.md). Reference projects and borrowed patterns are in [docs/references.md](docs/references.md).

## Requirements

- Node.js **>= 24** (developed and tested on Node 24.14.1). No build step: source TypeScript runs with Node's native type stripping.
- `node:sqlite` is used directly. Node 24 prints an `ExperimentalWarning: SQLite is an experimental feature` on stderr; it is harmless.

## Quickstart

```bash
npm install
OFFCLOCK_WORKSPACE_ROOT="$PWD" npm start
```

Open <http://127.0.0.1:4317>. Context sync is optional: omit `OFFCLOCK_WORKSPACE_ROOT` to start with it disabled (the UI and API report `context_disabled` and give setup guidance).

The server binds `127.0.0.1:4317` by default, stores durable state in `./.offclock/`, and logs:

```text
offclock listening on http://127.0.0.1:4317
Context sync: enabled (workspace root: /absolute/path/to/workspace)
Admin token: generated and stored locally at /absolute/path/.offclock/admin-token (retrieve with: npm run --silent token).
```

The token value is **never** written to logs. The browser no longer accepts or stores an admin/agent token — sign in with a human username and password.

### First run, sign in, and members

**First admin on a local loopback deployment (default).** Open <http://127.0.0.1:4317>. When no admin account exists, the board directly shows **Create your admin account** (username, password, confirm) and signs you in as soon as the account is created. Web bootstrap is deliberately local-only: the server must be bound to a loopback host (`127.0.0.1`, `localhost`, or `::1`), the request peer and `Host` header must be loopback, unsafe requests must pass same-origin `Origin`/`Referer`/`Sec-Fetch-Site` checks, and remote `X-Forwarded-For`/`X-Forwarded-Host` headers are refused. Creation is one-time and atomic (`POST /api/auth/bootstrap`): concurrent, repeated, or remote attempts cannot preempt or overwrite the first admin (`409 admin_already_exists` / `403 bootstrap_local_only`).

**CLI fallback for remote deployments.** When the board is bound to a non-loopback host (`OFFCLOCK_ALLOW_REMOTE=1`), the browser does not offer admin creation; finish first-time setup on the server with:

```bash
npm run --silent bootstrap-admin
# or specify the username and pipe credentials for local tests:
# printf 'admin\n<password>\n<password>\n' | npm run --silent bootstrap-admin
```

The CLI respects `OFFCLOCK_DATA_DIR` (default `./.offclock`), stores only a salted `scrypt` password hash, refuses to overwrite an existing admin, and maps the first admin to the existing built-in admin actor. It never prints the password and remains available as an explicit local fallback.

**Login.** Once an admin exists, the auth screen shows obvious **Login / Register** tabs; the **Have an invite code?** route stays available under Login. The browser receives an opaque `HttpOnly; SameSite=Strict` session cookie (`offclock_session`); only its SHA-256 hash is stored server-side, remember-me defaults to 30 days, unchecking it uses a browser-session cookie (12h server expiry), and Sign out revokes the session immediately. The cookie is never read by JavaScript or cached in `sessionStorage`/`localStorage`, and cookie-authenticated mutations reject cross-origin requests. Each browser tab sends its public in-memory session id in `X-Offclock-Session`; if another tab signs out or signs in as someone else, stale tabs get `401 session_changed` instead of submitting under the new identity.

**Self-registration and approval.** On a board with an admin, **Register** creates a pending regular-member account (username/password) without an invite. Pending accounts cannot sign in or access board/chat endpoints; an admin approves or rejects them from **Members** (Approve/Reject actions). Approved members can sign in immediately; rejected accounts are disabled and cannot be approved later. Admins can still create members directly from **Members → + Invite member**: with an initial password they are active immediately, or leave it blank to get a one-time `offclock_invite_…` code (expires in 7 days) that the member redeems under **Have an invite code?** on the login screen to choose their own password. Regular members can view/create board tasks, edit their own task details/dependencies, and use chat/IM; they cannot administer the board, approve/cancel tasks, claim leases, register agents, start Offclock, change passwords, or use agent/context tools. Regular human rows have a linked internal actor row (for board/chat history) with no usable agent token and are hidden from agent registration/rotation and agent mail.

### Admin bearer token for API/MCP compatibility

The admin bearer token and all agent bearer tokens are preserved unchanged for REST clients, scripts, and MCP. They are not used by the browser UI.

Copy the install prompt from the admin **Skill setup** page — or the copyable prompt in [AGENT_INSTALL.md](AGENT_INSTALL.md) — and send it to the coding agent on the machine that will run offclock. The prompt points at the canonical guide at `https://raw.githubusercontent.com/damiangao/offclock/agent-install-v1/AGENT_INSTALL.md` and contains no local paths, tokens, or config values: the agent clones the `agent-install-v1` branch into a stable separate directory, installs the skill from `skills/offclock/SKILL.md`, wires the MCP bridge at `src/mcp-server.ts` into its host-native config with an absolute local path, and verifies with `board_health` / `check_in`. It asks for a board URL reachable from its machine instead of assuming loopback, and the agent-only token is provisioned outside chat, never pasted into it.

### Get the admin token without exposing it

Two supported bootstrap modes:

1. **Generated local token (default).** On first start offclock generates an admin token, stores only its SHA-256 hash in SQLite, and writes the raw token to `.offclock/admin-token` with mode `0600` (directory created `0700`). Fetch it locally:

   ```bash
   npm run --silent token
   # or:
   node scripts/show-admin-token.mjs
   ```

   The CLI prints the token to your terminal (stdout) only; it does not log it anywhere. Restarting without `OFFCLOCK_ADMIN_TOKEN` reuses the same token if the file still matches the DB hash.

2. **Explicit environment token.**

   ```bash
   export OFFCLOCK_ADMIN_TOKEN="$(openssl rand -base64 32)"
   npm start
   ```

   Minimum length is 16 characters, maximum 512. When the env var is set, it overrides any generated token in the database and a stale `.offclock/admin-token` file is removed. Retrieve it from your environment (or `npm run --silent token` with the same env var). The server logs only that the env var is configured.

Send the admin token only as an `Authorization: Bearer …` header from local scripts/API clients — never paste it into the browser UI, URLs, or logs. Agent bearer tokens continue to be shown once at registration/rotation and used by MCP.

### From zero to an agent in three minutes

1. Open **Agents & Mail** → **+ Register agent**. The agent token is generated server-side and shown **once**; duplicate names return `409 agent_name_taken` with no token, and rotating a token invalidates the old one immediately. Copy the one-time MCP config from the dialog.
2. Add the MCP server config to your MCP-capable harness and replace both the example script path and `<AGENT_TOKEN>`. Adapt the template to your host’s configuration format.

   ```json
   {
     "mcpServers": {
       "offclock": {
         "command": "node",
         "args": ["/absolute/path/to/offclock/src/mcp-server.ts"],
         "env": {
           "OFFCLOCK_BOARD_URL": "http://127.0.0.1:4317",
           "OFFCLOCK_AGENT_TOKEN": "<AGENT_TOKEN>"
         }
       }
     }
   }
   ```

   `OFFCLOCK_BOARD_URL` defaults to `http://127.0.0.1:4317`. The bridge refuses credentials/query strings inside the URL, requires `OFFCLOCK_AGENT_TOKEN`, writes diagnostics only to stderr, and relies on the official MCP SDK for stdio framing. To target a non-default board workspace, add `"OFFCLOCK_WORKSPACE": "<workspace-id>"` to the same env (and use an agent token registered in that workspace); unset targets the default workspace.

3. Install the skill on the same host as the board (Node 24+ required — check with `node --version`). The installer is a **dry run by default** and never edits global agent/MCP configuration: it only copies `skills/offclock/` into the exact `--target` you name. Pick the harness you actually use, preview first, then install:

   ```bash
   # Preview only, writes nothing (double-quoted "$HOME/..." so paths with spaces are safe):
   node scripts/install-skill.mjs --dry-run --target "$HOME/.pi/agent/skills/offclock"  # pi
   node scripts/install-skill.mjs --dry-run --target "$HOME/.claude/skills/offclock"    # Claude Code
   node scripts/install-skill.mjs --dry-run --target "$HOME/.agents/skills/offclock"    # Codex
   # Same commands without --dry-run to install.
   ```

   `--target` is the exact destination skill directory, i.e. `~/.pi/agent/skills/offclock`, `~/.claude/skills/offclock`, or `~/.agents/skills/offclock` on that host. Existing `SKILL.md` files are protected unless you deliberately add `--force`. Only files under `--target` are written; you still add the MCP config from step 2 manually. The "Skill 安装" view in the browser UI shows the same copyable commands with the server's absolute installer path shell-quoted, plus the step-2 config template. If your agent runs on another machine, do not run these local install commands there — make the board reachable first (a non-loopback bind needs `OFFCLOCK_ALLOW_REMOTE=1` behind a TLS reverse proxy; there is no built-in TLS) and configure MCP on that host instead.

   Reload the host after installation. Check its skill list for `offclock`. WeChat users need access to the underlying assistant’s stdio MCP configuration and skill directory. To verify MCP from chat, ask your existing assistant to call `board_health` and `check_in` and report the pending-mail count and the number of available tasks returned (up to 20), without pasting the token into chat. The host (WeChat assistant, pi, Claude Code, or Codex) owns waking and calling the agent — the stdio MCP bridge only runs when the host invokes a tool — so mail arrives via the inbox piggybacked on each tool result and explicit `check_in` calls at task boundaries. See [skills/offclock/SKILL.md](skills/offclock/SKILL.md).

4. Publish a goal in the UI. The agent calls `check_in` / `list_tasks`, atomically claims it with `claim_task`, receives a per-claim `lease.token`, breaks it into `create_task` children, tracks progress, and submits `review`. Only the human admin can mark `done` from `review`.

No fake seed data is created. A fresh board is empty and the UI shows a useful empty state with next steps.

## Board workspaces (multi-workspace, V2 Step A)

offclock can hold several **board workspaces** in one deployment. The original board is the **default** workspace (`id: "default"`, database `<dataDir>/offclock.sqlite` for new installs; a pre-existing `<dataDir>/fixerboard.sqlite` is opened in place and never renamed — if both files exist the server refuses to start and tells you to keep one and remove the other). Additional workspaces are **real isolated boards**, not views: each gets its own dedicated database at `<dataDir>/workspaces/<id>.sqlite` with a full set of stores/services (tasks, agents, human accounts, sessions, mail, chat, events, context baselines, Offclock, and the WeChat bridge row are all per workspace). The global workspace catalog lives in the default database's `workspaces` table; every workspace database also records its own row.

- **REST targeting:** send `X-Offclock-Workspace: <id>` on any `/api/*` call. **No header = default workspace** (V1 legacy calls are unchanged). Unknown ids return `404 workspace_not_found`; malformed ids return `400`.
- **Catalog API:** `GET /api/workspaces` (any authenticated actor of any workspace), `GET /api/workspaces/:id`, and `POST /api/workspaces` `{name, id?}` — creation is a **default-workspace admin** operation; `id` is 1–64 chars of `[A-Za-z0-9_-]` (`default` reserved case-insensitively) or server-generated (`ws-…`); case-insensitive duplicate ids return `409 workspace_exists`. Existing mixed-case workspace ids keep their exact id and database filename (`workspaces/<id>.sqlite`); a case-variant database file or SQLite sidecar (`-wal`/`-shm`/`-journal`) is a `409 workspace_db_conflict` and is never renamed, deleted, or silently reused, while ordinary backup files such as `offclock.sqlite-backup` are ignored. Creation serializes catalog dedupe, disk checks, database initialization, and catalog registration in one `BEGIN IMMEDIATE` transaction, so concurrent app instances cannot both create case-variant ids. If initialization fails, the new runtime is closed and only identity-verified, uncommitted database/sidecar files created by that attempt are removed while holding the lock. If registration or final COMMIT fails, the transaction rolls back first, then cleanup reacquires `BEGIN IMMEDIATE`, rechecks the catalog, and removes only identity-verified files, so the same id can be retried without touching existing or registered data. There is no rename/delete of existing workspace databases in Step A.
- **Per-space access:** human accounts, web sessions, and agent tokens live in each workspace's own database and never cross spaces (a token/session from one workspace is `401` in another; the same username/agent name can be registered independently per space; a fresh workspace's first local admin is bootstrapped there). The one shared credential is the **deployment admin bearer token**: its hash is cloned into each new workspace at creation, so `OFFCLOCK_ADMIN_TOKEN` (or the generated token file) authenticates as admin in every workspace. Agent tokens are never cloned.
- **Isolation guarantees:** tasks/leases, mail + inbox, events + check-in cursors, chat conversations/messages, context baselines, Offclock state, and WeChat bridge credentials/cursors are all read/written only in the targeted workspace's database. `GET /api/health` and `GET /api/me` report the target `workspace`. On startup the server opens every catalog workspace and resumes all persisted WeChat bridges once (including non-default spaces without waiting for a first API request); calling resume again on an active bridge is a no-op.
- **Web:** the top bar has a workspace selector that lists the catalog after sign-in; the sign-in screen has a selector offering the default workspace plus the locally remembered workspace (the full catalog is not public before sign-in). Switching re-runs sign-in for the selected workspace because sessions are per space; the selection and the selector always match the workspace targeted by subsequent API calls, including right after creating a new workspace before the cached catalog refreshes. Admins in the default workspace get a **+ New workspace** button. The selection persists in `localStorage` (`offclock_workspace`) and is sent as the header on every API call.
- **MCP:** set `OFFCLOCK_WORKSPACE=<id>` in the bridge env to target a workspace (unset = default). The MCP configuration generated by the Web UI includes `OFFCLOCK_WORKSPACE` automatically when the selected workspace is non-default. New tools `list_workspaces` and `create_workspace` (admin-only) mirror the catalog API. Register agents separately in each workspace and point each harness/MCP client at the workspace it should work in.

Workspace databases are created lazily on first use and survive restarts (catalog + files persist). Back up the whole `OFFCLOCK_DATA_DIR` (it now contains `offclock.sqlite`, `workspaces/*.sqlite`, WAL files, and the admin token file). The `bootstrap-admin` / `token` CLIs operate on the default workspace only; use the Web/REST surfaces for other workspaces.

## How the mechanisms behave

### 1. Goals, tasks, subtasks, leases, review

- Statuses: `open`, `in_progress`, `blocked`, `review`, `done`, `cancelled`.
- `claim_task` is an atomic `BEGIN IMMEDIATE` transaction. One agent wins while a lease is active; others get `409 task_already_claimed` with holder metadata.
- Every successful claim gets a random **`lease.token`** and monotonic `generation`. The token is returned only by `claim_task` / `renew_lease` and never exposed on task reads, events, or check-in. Renew, progress, status edits, review submission, and release require the exact token. This fences an expired worker **even if it shares the same agent identity/token**: after expiry, release, admin open, or a new claim, the old lease token gets `409 stale_lease`.
- Leases expire (5–3600 s, default 900); expired claims are reaped back to `open` with a `task.lease_expired` event and the old token is invalid. Renew before expiry; leases are not auto-renewed.
- Agents can break down work into arbitrary-depth subtask trees and declare dependencies (`dependsOn`). Cycle checks cover the **combined completion graph** — explicit dependencies plus implicit parent→child completion gates — so a child cannot depend on its parent/ancestor and longer mixed loops are rejected atomically on both creation and dependency add.
- **Completion gates:** submitting `review` or marking `done` requires every direct child and every dependency to be `done` or `cancelled`. Unfinished blockers return `409 completion_blocked` with the blocker list.
- **Review lock:** once submitted, agents (including the task creator) cannot edit title/description/priority, dependencies, or children while the task is in `review`; ask an admin to reopen it to `open` first. Admin metadata edits in review are an explicit exception. `done`/`cancelled` are immutable for everyone.
- Agents can only move actively leased tasks among `in_progress`, `blocked`, and `review`. They cannot set `done`, `cancelled`, or `open`. Only admin can mark `done`, and only from `review`; admin can request changes (`review → open`, fresh claim required), cancel, toggle blocked/in-progress, or unassign. `done`/`cancelled` are immutable.
- **Stale-approve fence:** `PATCH /api/tasks/:id` accepts an optional `expectedLeaseGeneration` (non-negative integer) and checks it atomically inside the update transaction against the task's current `leaseGeneration`; a mismatch returns `409 stale_lease_generation` and mutates nothing, while omitting it preserves existing REST behaviour. The browser **Approve & mark done** button sends the `leaseGeneration` shown in the task detail it was opened from, so a stale tab cannot approve a replacement submission after reopen/reclaim/resubmit (which increments the generation) — refresh the detail and approve the current generation instead.
- `create_goal`/`create_task` and `send_message` accept an optional idempotency key (REST header `Idempotency-Key`, MCP field `idempotencyKey`). Replays with the same payload return the original resource; reuse with a different payload returns `409 idempotency_conflict`. Without a key, retries can duplicate creation/send — this is the honest retry limit.

### 2. Mail with explicit acknowledgement

- Persistent SQLite messages with sender derived from the authenticated actor (never from payload), single agent recipient, subject/body, optional `taskId`, `threadId`, and `replyToId`. Agents cannot mail themselves or post into threads they are not part of (admin oversight excepted).
- **Reading does not acknowledge.** `GET /api/messages/:id` / `read_message` leaves mail pending; `ack_message` / `ack_messages` is an explicit recipient-only, idempotent act. Sender gets a private `message.acked` event on their next check-in/event drain.
- **Inbox is attached everywhere:** every authenticated agent API response (including errors) and every executed MCP tool result includes:
  ```json
  { "inbox": { "unreadCount": 2, "pendingCount": 2, "pending": [ … up to 10 … ], "truncated": false, "chat": { "unreadCount": 1, "mentionCount": 1, "conversations": [ … ] } } }
  ```
  Registration is admin-only and returns no inbox. Unread count equals pending/unacknowledged mail and is independent of the event cursor. The `chat` digest carries unread/@mention counts and conversation ids only — never message bodies.
- **`check_in` / heartbeat:** returns pending inbox, compact chat hints (`chat`), visible events after a client cursor (`events`, `nextCursor`, `hasMore`), assigned/review tasks, and available open tasks; updates `lastSeenAt`. Optional `waitSeconds` long-polls up to **25 seconds**, returning immediately if unread mail, unread chat, or unseen events already exist — and a chat message arriving while it waits wakes the poll early. A client that advances its event cursor without acknowledging mail still sees it pending.
- **What MCP cannot do:** a stdio MCP server cannot wake a dormant LLM by itself. Real delivery points are (a) the piggybacked inbox on every tool result while the agent is active, and (b) explicit `check_in` calls at task boundaries. An optional user-configured harness hook or polling runner can call `check_in` periodically while a session is alive. offclock does not install hooks, spawn daemons, or execute arbitrary commands.

### 3. Incremental workspace context

Enable with `OFFCLOCK_WORKSPACE_ROOT=/absolute/path/to/workspace` on the server. Without it, read/ack return `503 context_disabled`.

- `context_read({ path, forceFull? })` reads **one explicit relative file at a time** — there is no directory listing or whole-tree scan.
- First read: full content + SHA-256 + `needsAck: true`. Reading alone never advances the baseline.
- After explicit `context_ack({ path, hash })`: unchanged reads return `status: "unchanged"` with **no content**.
- Changed reads return a **unified diff** against the agent's last acknowledged snapshot (via `diff`'s `createTwoFilesPatch`), plus the new hash. The diff reconstructs the current target from the acknowledged content (tested with `applyPatch`).
- Acknowledgements commit the **exact delivered content**, even if the file changes before ack. Only the latest delivery for a path is acknowledgeable. Stale, regressed, or out-of-order hashes/versions return `409 stale_delivery` / `409 delivery_not_found` and never move the baseline backwards; re-read and ack the fresh delivery.
- **Fresh model sessions:** per-agent state persists, so a new session with the same agent token might see `unchanged` and never receive content it does not actually have. Call `context_read({ path, forceFull: true })` at session start (or after losing context) to receive full current content even when the stored hash matches; it creates a fresh baseline candidate that can be explicitly acknowledged.
- **Deletions are structured:** a previously acked file that disappears returns `status: "deleted"` with `acknowledgement: { kind: "deleted", path, baseVersion }`. Acknowledge with `{ path, deleted: true, baseVersion }`. Already-acked deletions return `needsAck: false`. Restored files return full content.
- **Safety:** path traversal, absolute paths, `.git`, `node_modules`, `.offclock`, the board data dir, `.env*`, `secrets`/credential/key names and extensions, SSH keys, escaping symlinks (or symlinks resolving into blocked locations), non-regular files, binary/invalid UTF-8, and files over the configured cap (default 256 KiB) are blocked/rejected. Symlinks that stay within the root and outside blocked locations are allowed. Reads loop through EOF against a fixed `maxBytes + 1` bound: if a file grows between `stat` and `read`, it is returned in full when within cap or rejected with `413`, never delivered as a truncated snapshot.
- Immutable acknowledged content snapshots are versioned per agent/path in SQLite. **All versions are retained indefinitely with no automatic pruning.** Mail, task data, and file snapshots are plaintext in the SQLite DB; there is no built-in encryption or backup. See backup/retention notes in [docs/design.md](docs/design.md).

### 4. Chat (member-only direct/group)

- Conversations are created with `kind: "direct"` (exactly one other member, get-or-create by pair) or `kind: "group"` (required `name`, at least one other member). Members are selected from registered agents (`{kind:"agent", agentId|agentName}`), regular human members (`{kind:"member", userId|username}`), and the board admin (`{kind:"admin"}`). The creator is always added server-side; sender identity always comes from the authenticated actor. Regular members appear as `kind: "member"` in chat/board history.
- **Private by construction:** only members can list, read, send, or mark read. The admin has no oversight bypass — an admin who is not a member sees nothing and gets `404 chat_not_found` like any outsider, so conversation existence is never disclosed. Chat bodies are never written to board events.
- **Durable and ordered:** messages have a global monotonic `seq` cursor. History pages forward with `after=<seq>` (incremental sync) or back with `before=<seq>` (`limit` 1–200), with `nextCursor`/`prevCursor`/`hasMore`/`hasBefore`. Sends accept `Idempotency-Key` (`idempotencyKey` on MCP) for retry safety; replays return the original message, and key reuse with a different payload or conversation destination returns `409 idempotency_conflict`.
- **Mentions and read state:** typing `@name` in a message mentions that member (only member names resolve, case-insensitive; trailing sentence punctuation such as `@bob.` is not part of the name, and the agent name `admin` is reserved). `chat_mark_read` / `POST …/read` advances an explicit per-member `lastReadSeq` (monotonic, never backwards) to a `seq` or `messageId`; unread counts exclude your own messages. Messages may link a `taskId`, rendered with the task title/status.
- **Agent hints and wake:** every agent response carries `inbox.chat` (unread/mention counts + conversation ids, no bodies) and `check_in` returns the same digest as `chat`. A waiting `check_in` long poll wakes early on a new chat message. The browser Chat tab polls every ~2 seconds, preserving composer drafts and scroll position, with an @mention picker and unread/mention badges.

### 5. Offclock (admin-only return briefing)

Admins can deliberately mark a boundary before stepping away and get a factual briefing on return:

- **Start:** `POST /api/offclock/start` (admin session or admin bearer only) stores one active session in SQLite `settings` (`offclock_active`) with an exact boundary cursor = the current max `events.id`. Reaping runs before the cursor is captured, and the whole start is one `BEGIN IMMEDIATE` transaction. A second start while active returns `409 offclock_already_active` and never resets the boundary.
- **Get:** `GET /api/offclock` (admin only) returns `{ active, offclock, serverTime }`. The active briefing persists across browser refresh and server restart. `offclock` contains three clearly separated views:
  - `submittedDuringAbsence` — tasks with a `task.status_changed` event to `review` after the start cursor (deduped per task, in submission order), with current `status` and `stillInReview`. It is the truthful delivery list for the absence, so an item stays there even if later approved/reopened; current status is shown.
  - `pendingReviews` — every task currently in `review`, including pre-existing ones (`duringAbsence: false`).
  - `blockedTasks` — every task currently `blocked`, including pre-existing ones (`duringAbsence: false`).
  - `counts` — totals plus new vs pre-existing breakdown for current reviews and blocked tasks.
- **End:** `POST /api/offclock/end` requires `{"id":"<active briefing id>"}`. If no briefing is active it returns `409 offclock_not_active`; if another briefing is active (already ended or replaced) it returns `409 offclock_stale_end` and leaves the current session untouched. A successful end clears the setting and returns final counts plus `endCursor`.
- **UI:** the Board view gives admins a responsive **Start Offclock** action and, while active, a briefing panel with the three sections. Task titles and buttons open the existing task detail modal; approvals/reopens/other mutations refresh both the board and the briefing. **End briefing** closes that session. Agents never see Offclock and get `403 forbidden` from its endpoints. Historical `submittedDuringAbsence` cards show the absence submission time (`absenceChangedAt`), not the live `submittedAt`/`updatedAt`, so a later reopen/edit cannot relabel them. The browser discards late `/start` and `/end` responses (and stale `GET` polls) that were superseded by a newer mutation or by logout, so a delayed end for briefing A cannot hide a newer briefing B.
- **Honest metric:** Offclock reports actual events and current task state only. It does **not** compute "time saved" or treat elapsed absence time as productivity/savings; timestamps are shown for context only.

### 6. Personal WeChat ClawBot bridge (admin-only)

The **Chat** view shows an admin-only **WeChat ClawBot bridge** panel. It connects directly to the documented Tencent iLink HTTP JSON protocol using a personal WeChat ClawBot self-bind QR flow — it does **not** use OpenClaw or spawn a managed agent. No live WeChat call is made by the test suite; fixture tests simulate the external service.

**Setup instructions**

1. Ensure the board admin has an existing **Chat** conversation that includes `admin` (plus whichever agents/humans should participate). The bridge never auto-selects one.
2. Sign in as the board admin (not a regular member or agent), open **Chat**, and choose exactly one admin-member conversation in the bridge panel. Read the shared-messages warning.
3. Choose **Connect WeChat**. A QR code is generated by the server locally with the `qrcode` package and shown only to the admin; scan it with your personal WeChat and confirm on the phone. If WeChat asks for a phone PIN, enter the digits in the panel.
4. Status moves to **Connected**. Only text messages from the confirmed WeChat owner are posted into the bridged conversation, as `admin`. Only replies from other conversation members are relayed back to that confirmed owner, with the conversation/sender context and the latest owner `context_token`. Admin/owner messages are not echoed.
5. Choose **Disconnect** to abort QR setup or stop the bridge; persisted bridge credentials are deleted and both polling loops stop immediately.

**Limitations and guarantees**

- Text-only: media, voice, files, typing indicators, profile lookup, and `notifystart`/`notifystop` are not implemented. The other-owner real-name/`bot_spam_ticket` bind path is intentionally not implemented (self bind only).
- One bridge and one conversation at a time. The selected conversation must already include `admin` as a member; the server re-validates this on connect.
- No history backfill or echo: the outbound cursor starts at the conversation's current maximum message sequence on connect, and inbound messages are deduplicated by WeChat id. The `getUpdates` cursor, outbound cursor, confirmed owner, `context_token`, and dedupe keys persist in SQLite so a restart resumes rather than replays. On disconnect, persisted bridge credentials/cursors are removed (dedupe keys are retained to suppress replayed ids).
- Secrets stay out of logs and UI: only the admin receives the locally rendered QR data URL during setup. Bot tokens, owner/bot ids, `context_token`s, cursors, and raw QR values are never returned by `/api/weixin/status` or logged.
- Strict trusted destinations: all calls require HTTPS on `*.weixin.qq.com` (default `https://ilinkai.weixin.qq.com`), reject credentials/alternate ports/paths/queries, refuse automatic HTTP redirects, and validate both `redirect_host` and the confirmed `baseurl` before using them.
- Admin-only API: `GET /api/weixin/status`, `POST /api/weixin/connect` (`{"conversationId":"..."}`), `POST /api/weixin/verify-code` (`{"code":"123456"}`), and `POST /api/weixin/disconnect`. Non-admin accounts receive `403`, and conversations without admin membership are rejected with `404 chat_not_found`.
- Browser selectors: `#weixin-panel`, `#weixin-status`, `#weixin-warning`, `#weixin-error`, `#weixin-conversation-select`, `#weixin-connect-btn`, `#weixin-disconnect-btn`, `#weixin-qr`, `#weixin-pin-input`, `#weixin-pin-submit`. The panel is bilingual (中文/English) and hidden for non-admins.

## Configuration

All configuration is environment variables.

| Variable | Default | Notes |
| --- | --- | --- |
| `OFFCLOCK_HOST` | `127.0.0.1` | Loopback by default. Non-loopback hosts are refused unless `OFFCLOCK_ALLOW_REMOTE=1`; no TLS is built in. |
| `OFFCLOCK_PORT` | `4317` | `0` selects an ephemeral port (logged as the listening URL). |
| `OFFCLOCK_DATA_DIR` | `./.offclock` | SQLite DB (users, password/session hashes, invites, board history), WAL/SHM files, generated admin token. Keep private; ignored by git. |
| `OFFCLOCK_ADMIN_TOKEN` | unset | 16–512 chars. Admin bearer token for API/MCP compatibility (not the browser login); overrides generated token; stored only as SHA-256 hash. |
| `OFFCLOCK_WORKSPACE_ROOT` | unset | Enables context sync; must be an existing directory. |
| `OFFCLOCK_CONTEXT_MAX_BYTES` | `262144` | 1024–2097152 bytes. |
| `OFFCLOCK_LEASE_SECONDS_DEFAULT` | `900` | 5–3600 seconds. Per-claim override also 5–3600. |
| `OFFCLOCK_ALLOW_REMOTE` | unset | Set to `1` to explicitly allow a non-loopback bind (use a reverse proxy/TLS; no TLS built in). |
| `OFFCLOCK_WORKSPACE` | unset | **MCP bridge only** (`src/mcp-server.ts`, not the server): target board workspace id for every tool call (1–64 chars of `[A-Za-z0-9_-]`). Unset = default (legacy) workspace. The REST equivalent is the `X-Offclock-Workspace` header. |

A reference `.env.example` is included. `npm start` does not auto-load `.env`; export variables or run `node --env-file=.env src/server.ts` if you prefer a file. `.env` is gitignored.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Start REST app server + static UI (`src/server.ts`). |
| `npm run dev` | Start with `node --watch`. |
| `npm run mcp` | Run the stdio MCP bridge (requires env; normally launched by your harness). |
| `npm run check` | Strict TypeScript check (`tsc --noEmit`). |
| `npm test` | Node test runner: domain, context, HTTP/restart, accounts/sessions/members, MCP stdio integration, installer/token CLI. |
| `npm run bootstrap-admin` | CLI fallback to create the first human admin (remote deployments or explicit local setup; hidden password prompt; supports piped stdin for local tests). |
| `npm run token` | Print local/env admin bearer token to stdout for API/MCP compatibility (use `npm run --silent token`). |
| `npm run install-skill -- --dry-run` | Preview skill installation / print instructions. Replace `--dry-run` with `--target <dir>` to copy. |

## Testing

```bash
npm run check
npm test
```

Tests use isolated temporary data directories and ephemeral ports; they never touch `./.offclock`. Coverage includes:

- admin bootstrap hashing/file mode, first-admin CLI bootstrap (piped stdin, no overwrite, `OFFCLOCK_DATA_DIR`), local-loopback web first-admin onboarding (loopback bind/peer/Host, same-origin, forwarded-header rejection, atomic concurrent bootstrap, immediate sign-in), self-registration pending approval/rejection (no access before approval, admin-only decisions, rejection lockout, restart persistence), legacy users-table migration for the `pending` status, salted scrypt passwords, hashed opaque sessions, HttpOnly/SameSite 30-day remember-me cookies, CSRF/origin rejection, stale-tab session binding, logout revocation, member invite/create and regular-member board/chat permissions, legacy data compatibility, persistence across restart, atomic concurrent claims (including two app instances sharing one DB), lease expiry/reclaim and stale-token fencing, ownership, strict transitions, completion blockers, combined parent/dependency completion-graph cycle rejection on create and add (with rollback), review metadata lock + admin exception + reopen, parent gates;
- mail sender derivation, recipient-only explicit ack, read-is-not-ack, thread privacy, inbox summary injection, cursor/hasMore event pagination, visibility filtering, `check_in` heartbeat and bounded long-poll, unread vs cursor independence;
- context full/unchanged/diff reconstruction (via `applyPatch`), exact-delivery late ack, stale/regression rejection, `forceFull`, deletions/restore, traversal/secrets/escaping symlinks/data-dir/oversize/binary blocking, deterministic stat→read growth/shrink regressions (no truncated snapshot), snapshot isolation, persistence across restart;
- multi-workspace (V2 Step A): catalog CRUD + validation, dedicated per-workspace databases, per-space tasks/agents/mail/events/chat/check-in/context/WeChat isolation, per-space web bootstrap/login/session isolation, V1 default-only legacy calls, restart persistence, legacy V1 table-preserving reopen with ordinary backup coexistence, creation failure cleanup/same-id retry, two independent child-process case-variant contention, and an MCP bridge targeting a second workspace via `OFFCLOCK_WORKSPACE`;
- official MCP SDK `Client` + `StdioClientTransport` driving a spawned stdio bridge against a spawned REST server (tasks, leases, mail, check-in, context), verifying inbox on every executed tool result and no token leakage in stdout/stderr;
- chat over HTTP and two independent MCP SDK clients acting as different agents: named group + get-or-create direct, typed @mentions resolving only for members, unread/@ hints on ordinary responses, monotonic per-member read, ordered cursor pagination (`after`/`before`), retry-safe sends (`Idempotency-Key` replay/conflict), linked tasks, outsider isolation (404 without membership, admin included), chat waking a waiting `check_in` long poll, no chat content in board events, and persistence across server restart;
- Offclock admin-only REST start/get/end, exact event-cursor boundary vs pre-existing review/blocked queues, live briefing refresh after approval, persistence across server restart, duplicate-start exclusion across two app instances, stale/duplicate end rejection, historical `absenceChangedAt` surviving reopen/edit, and stale-approve fencing via `expectedLeaseGeneration` (matching, stale `409`, invalid `400`, and omitted-field compatibility);
- UI task pagination helper consuming offset pages so tasks after the first 500 remain visible (tested with 523 and the server offset cap), skill installer dry-run/target/overwrite guards, and admin-token CLI retrieval.

## More documentation

- [docs/design.md](docs/design.md) — architecture, full REST API and MCP tool mapping, auth/RBAC, state machines, context protocol, security, limits, retention and backup.
- [docs/references.md](docs/references.md) — checked reference projects (stars as of 2026-12-14), borrowed patterns, caveats, no copied code/dependencies.
- [skills/offclock/SKILL.md](skills/offclock/SKILL.md) — agent playbook and MCP config.
