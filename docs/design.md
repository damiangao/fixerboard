# Fixerboard Design

This document describes the implementation that exists in this repository: architecture, HTTP and MCP surfaces, state machines, security, and the limits/gaps we know about.

## 1. Architecture

### Task collaboration and standalone operation

offclock is the task collaboration layer. It owns team membership, task assignments, dependencies, discussions, progress, decisions, delivery references and acceptance history. It must support the full collaboration workflow without MYOS, OpenViking or any context provider. Independent agents participate through REST or MCP. The optional WeChat bridge requires WeChat authorization and connectivity.

The user's harness runs, wakes and resumes agents. Context providers and the harness handle file retrieval, incremental loading, memory and knowledge reuse. offclock records which materials a task references and who may see the references. Access to the underlying material is governed by its source. The built-in file snapshot and diff API described below is an existing compatibility feature outside the target core. It is not a prerequisite for collaboration.

Verify the baseline with a fresh data directory, workspace file access disabled, no integration configuration and an independent client. Check that a task can be created, claimed, discussed, submitted, reviewed and retrieved after restart. Message delivery alone must never imply that execution started.

```
 Browser UI (public/, vanilla JS + CSS, CSP self-only)
        │  HttpOnly session cookie (human admin/member) or Authorization: Bearer <token> (API/MCP)
        ▼
 REST app server (src/app.ts + src/server.ts, Node http, 127.0.0.1:4317)
        │  in-process calls
        ├── BoardService (src/board.ts): agents, tasks, leases, mail, events, check-in
        ├── ChatService (src/chat.ts): member-only direct/group chat, mentions, read state
        ├── ContextService (src/context.ts): workspace read/ack, snapshots, diffs
        └── SQLite via node:sqlite (src/store.ts): .fixerboard/fixerboard.sqlite (WAL)
        ▲
        │  HTTP JSON + Bearer token
 MCP stdio bridge (src/mcp-server.ts, official @modelcontextprotocol/sdk + zod)
        ▲  stdio (stdout = protocol only, stderr = diagnostics)
 Harness / LLM agent
```

- One process serves the UI, REST API, and SQLite. Node's synchronous SQLite driver runs domain operations inside transactions; HTTP handlers are async only for request bodies and long-poll waiting.
- The MCP bridge is a separate stdio process launched by the agent harness. It holds no domain state except a last-seen event cursor (process lifetime) and a cached last inbox used only when the board is unreachable; all durable state lives on the REST server.
- The browser UI is static files served from `public/` with an allowlisted static route map and a strict CSP. It has no build step and no framework dependency.
- Multiple app processes can share the same SQLite file on one host (WAL + `busy_timeout=5000` + `BEGIN IMMEDIATE`). This is tested for a concurrent claim race; it is not a distributed system.

### Source layout

| Path | Responsibility |
| --- | --- |
| `src/config.ts` | Env loading, validation, loopback guard, local-only web-bootstrap request check, workspace realpath. |
| `src/store.ts` | SQLite open/pragmas/schema, reentrant `BEGIN IMMEDIATE` transaction helper, query helpers. |
| `src/auth.ts` | Human accounts, local web first-admin bootstrap, pending self-registration approval/rejection, salted scrypt passwords, opaque hashed sessions/invites, and admin bearer token bootstrap (env override or generated file `0600`, hash in `settings`). |
| `src/board.ts` | Auth, agents, tasks, leases/fencing, dependencies, progress, messages, inbox, events, check-in/long-poll. |
| `src/chat.ts` | Member-only chat: conversations, ordered cursor history, typed mentions, per-member read state, compact unread digest. |
| `src/offclock.ts` | Admin-only Offclock session boundary and return briefing over events/tasks in `settings`. |
| `src/context.ts` | Allowlisted workspace file reads, path blocking, snapshots, pending deliveries, diffs, acks. |
| `src/app.ts` | HTTP routing, auth middleware, body limits, headers/CSP, static files, inbox injection, shutdown. |
| `src/server.ts` | Loads config, starts app, logs non-secret startup info, handles signals. |
| `src/mcp-server.ts` | MCP stdio bridge using `McpServer`/`StdioServerTransport` and zod schemas. |
| `public/` | `index.html`, `styles.css`, `app.js`, `favicon.svg`. |
| `scripts/bootstrap-admin.mjs` | Local first-admin bootstrap CLI (hidden password prompt, piped stdin support, `FIXERBOARD_DATA_DIR`). |
| `scripts/show-admin-token.mjs` | Local retrieval of env or generated admin bearer token for API/MCP compatibility. |
| `scripts/install-skill.mjs` | Safe-by-default skill installer. |
| `skills/fixerboard/SKILL.md` | Agent workflow skill. |
| `tests/` | Node test suite (domain, context, API/restart, MCP integration, scripts). |

## 2. Persistence and data model

Schema is created idempotently with `CREATE TABLE IF NOT EXISTS` on startup. There is **no general migration framework or schema-version history**, but `BoardStore` includes one in-place migration: a legacy `users` table whose CHECK constraint predates `pending` is rebuilt (foreign keys temporarily off, rows and child references preserved) so self-registration works without a fresh data directory.

| Table | Key columns | Notes |
| --- | --- | --- |
| `settings` | `key`, `value` | Stores `admin_token_hash` (SHA-256 hex) and `offclock_active` (active Offclock session JSON: `id`, `startedAt`, `startCursor`). |
| `users` | `id` (`usr_<uuid>`), `username` unique NOCASE, `display_name`, `password_hash` (nullable while invited), `role` (`admin`/`member`), `status` (`active`/`invited`/`pending`/`disabled`), `actor_agent_id` unique FK, timestamps | Human login accounts. Passwords are salted scrypt hashes. The first admin maps to the built-in admin actor (`actor_agent_id` NULL). Regular members link to an internal `agents` row used only for board/chat actor ids; its token hash starts with `disabled:` and never authenticates as an agent. `pending` = self-registered awaiting admin approval; `disabled` includes rejected registrations. |
| `sessions` | `id` (`ses_<uuid>`), `user_id`, `token_hash` unique, `remember` (0/1), `created_at`, `expires_at` (epoch ms), `last_seen_at`, `revoked_at` | Server-side opaque sessions. Only SHA-256 of the cookie token is stored; logout sets `revoked_at`, which is checked on every request. |
| `member_invites` | `id` (`inv_<uuid>`), `user_id`, `token_hash` unique, `created_at`, `expires_at`, `accepted_at` | One-time invite codes for regular members; only the hash is stored, raw code is returned once at creation. |
| `agents` | `id` (`agt_<uuid>` for agents, `mbr_<uuid>` for linked human actors), `name` unique NOCASE, `role`, `description`, `token_hash` unique, `created_at`, `token_rotated_at`, `last_seen_at` | Only token hashes are stored. `last_seen_at` updates on `check_in`. Rows linked from `users.actor_agent_id` are hidden from agent lists/rotation/mail and have unusable `disabled:` token hashes. |
| `tasks` | `id` (`tsk_<uuid>`), `kind` (`goal`/`task`), `title`, `description`, `status`, `priority`, `progress`, `parent_id`, creator columns, `assignee_agent_id`, `claimed_at`, `lease_expires_at` (epoch ms), `lease_seconds`, `lease_token`, `lease_generation`, timestamps | Stable UUID-based IDs; CHECK constraints for status/kind/priority/progress. |
| `task_dependencies` | `(task_id, depends_on_task_id)` PK, CHECK not self | Cycles rejected in application logic. |
| `task_progress` | autoincrement `id`, `task_id`, actor, `message`, `progress`, `created_at` | Append-only notes; last 50 returned on task detail. |
| `messages` | `id` (`msg_<uuid>`), `thread_id`, `reply_to_id`, sender columns, `recipient_agent_id`, `subject`, `body`, `task_id`, `created_at`, `acked_at`, `acked_by_agent_id` | Durable mail. `acked_at IS NULL` = pending/unread. |
| `events` | autoincrement `id`, `type`, `visibility` (`board`/`private`), actor, `task_id`, `message_id`, `related_agent_id`, `data_json`, `created_at` | Monotonic cursor stream. |
| `idempotency_keys` | `(scope, actor_key, key)` PK, `request_hash`, `resource_id`, `created_at` | Task create / message send / chat send. |
| `chat_conversations` | `id` (`chat_<uuid>`), `kind` (`direct`/`group`), `name` (groups), creator columns, timestamps | Private member-only conversations. |
| `chat_members` | `(conversation_id, member_key)` PK (`admin`, agent id, or linked human actor id), actor columns, `joined_at` | Admin and regular members are ordinary participants; no oversight bypass. Human member rows map to `kind: "member"` in API output. |
| `chat_messages` | autoincrement `seq`, `id` (`chat_<uuid>`), `conversation_id`, sender columns, `body`, `task_id`, `created_at` | Durable ordered history; never mirrored to board events. |
| `chat_mentions` | `(message_id, member_key)` PK, conversation/actor columns | Typed `@name` mentions resolved against members only. |
| `chat_reads` | `(conversation_id, member_key)` PK, `last_read_seq`, `updated_at` | Explicit monotonic per-member read cursor. |
| `context_states` | `(agent_id, path)` PK, `acknowledged_version`, `acknowledged_hash`, `acknowledged_snapshot_id`, `is_deleted`, timestamps | Current baseline pointer per agent/path. `acknowledged_hash` is NULL for deletion tombstones. |
| `context_snapshots` | autoincrement `id`, `(agent_id, path, version)` unique, `hash`, `content`, `size`, `is_deleted`, `created_at` | Immutable acknowledged content/tombstones; retained indefinitely. |
| `context_pending` | `(agent_id, path)` PK, `kind` (`content`/`deleted`), `hash`, `content`, `size`, `base_version`, `forced`, `created_at` | Only the latest unacknowledged delivery. Replaced on each read. |

SQLite pragmas: `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`, `synchronous=NORMAL`. Data directory is created with mode `0700` if missing (an existing directory's permissions are not changed).

## 3. Authentication and authorization

### Credentials

- **Human accounts (Web UI).** Humans sign in at the browser with username + password; the token form is gone. Usernames are 1–64 chars of `[A-Za-z0-9._-]` starting alphanumeric (case-insensitive unique, `admin` reserved for the admin account). Passwords are 8–256 chars and stored only as salted scrypt hashes encoded `scrypt$16384$8$1$<salt>$<hash>` with a random 16-byte salt. **First-admin onboarding:** when no admin exists, `GET /api/auth/session` reports `{hasAdmin:false, canBootstrapAdmin, registrationOpen:false}` and the local auth screen directly shows **Create your admin account** (username/password/confirm). `POST /api/auth/bootstrap` is allowed only for a local loopback deployment: loopback bind host, loopback request peer, loopback `Host` (DNS-rebinding guard), same-origin `Origin`/`Referer`/`Sec-Fetch-Site`, and no non-loopback `X-Forwarded-For`/`X-Forwarded-Host`. It creates the first admin and signs them in immediately (session cookie + admin capabilities, 201). Creation is one-time and atomic (SQLite `BEGIN IMMEDIATE` re-check inside `createAdminAccount`): concurrent/repeated local attempts get exactly one success and `409 admin_already_exists`, and remote/cross-origin attempts are refused (`403 bootstrap_local_only` / `403 forbidden`) before creation, so a remote client cannot preempt the local admin. Non-loopback deployments and normal CLI fallback use `npm run --silent bootstrap-admin` (`scripts/bootstrap-admin.mjs`): raw-mode hidden password prompt, piped stdin for tests, respects `FIXERBOARD_DATA_DIR`, refuses to overwrite an existing admin, and never echoes/prints the password. The first admin maps to the existing built-in admin actor (`kind:"admin"`, id/name `admin`), so history and admin permissions are unchanged. **Self-registration:** on a board with an existing admin, `POST /api/auth/register` (`{username,password,confirmPassword?,displayName?}`, same-origin, reserved `admin` rejected) creates a regular member with status `pending`, a salted password hash, and a linked internal actor row, without a session or invite; pending accounts fail login and are excluded from member lists for non-admins and from chat member resolution (no permissions until approved). Admins approve or reject pending registrations in **Members** via `POST /api/members/:id/approve` (`pending → active`, member can sign in immediately) or `POST /api/members/:id/reject` (`pending → disabled`, cannot log in and cannot be approved later); non-pending accounts return `409 invalid_member_status`. **Invites remain:** admins create regular members from **Members** or `POST /api/members`; with an initial password they are active immediately, without one the server returns a one-time `fb_invite_…` code (7-day expiry, hash stored in `member_invites`, raw shown once) that the member redeems via `POST /api/auth/accept-invite` / the **Have an invite code?** login route to set a password. Pending/approved/rejected state persists across restarts in SQLite. Passwords cannot currently be changed/reset from the UI.
- **Sessions and cookies.** `POST /api/auth/login` creates an opaque `fb_session_…` token (32 random bytes) returned only in `Set-Cookie: fixerboard_session=…; Path=/; HttpOnly; SameSite=Strict`; SQLite stores only `sha256(token)` plus a public `ses_…` session id. Remember-me defaults to true and issues a persistent 30-day cookie (`Max-Age=2592000` + `Expires`, 30-day server expiry); `rememberMe:false` issues a browser-session cookie (no Max-Age/Expires) with a 12-hour server expiry. `POST /api/auth/logout` revokes the session (`revoked_at`) and clears the cookie; revoked, expired, or disabled-account sessions fail with `401`. Sessions/users persist across restarts. `Secure` is added when the request is HTTPS or `X-Forwarded-Proto: https`.
- **CSRF / same-origin / stale tabs.** Browser cookies are `SameSite=Strict`; unsafe `/api/*` requests authenticated by cookie (and login/logout/register/bootstrap/accept-invite) reject a mismatched `Origin`/`Referer` or non-same-origin `Sec-Fetch-Site` with `403 forbidden`. The browser never stores or sends a bearer token: fetch uses `credentials: 'same-origin'`, clears password inputs, and keeps no token in `sessionStorage`/`localStorage`. Each authenticated response includes a public `session.id`; the UI sends it in `X-Fixerboard-Session` on every API request, and the server rejects a mismatch with `401 session_changed` without performing the mutation. Thus a stale tab cannot submit under a new identity after another tab logs out or logs in as someone else.
- **Regular member actor mapping.** Each regular member gets a linked internal `agents` row (`mbr_<uuid>`, role `member`, `token_hash` starting `disabled:`) so board/chat tables that store actor ids can reference them without schema CHECK changes. Public API outputs map linked rows to `kind: "member"` with `userId` (e.g. task `createdBy`, progress/event actors, mail senders, chat members/messages) and never expose an agent token. `GET /api/agents` excludes linked human rows; rotation/mail lookups also exclude them. Regular members can list/read/create board tasks, edit metadata/dependencies of tasks they created (not in review), send scoped mail, and use chat/IM. They cannot register/rotate agents, create members, use setup/offclock, claim/renew/release tasks, change task status/progress, acknowledge agent mail, use context read/ack/state, or call `check_in` (`403 forbidden`).
- **Admin bearer token (API/MCP compatibility).** Source is `FIXERBOARD_ADMIN_TOKEN` if set (16–512 chars), otherwise generated (`fb_admin_` + 32 random bytes base64url). Only `sha256(token)` is stored in SQLite. For generated tokens, the raw token is written to `<dataDir>/admin-token` with mode `0600`, atomically via temp file + rename, and is never logged or returned by any API. On restart without env: reuse the file only if its hash matches SQLite; otherwise generate a new token. When env is set, a stale token file is removed and the env hash wins. `scripts/show-admin-token.mjs` prints the active token to stdout locally; it checks file/DB hash consistency and errors without printing on mismatch. This token is for API/MCP clients only and is never entered in the browser.
- **Agent tokens.** Created only by admin `POST /api/agents/register` (`fb_agent_` + 32 random bytes). Only SHA-256 hash is stored. The raw token is returned exactly once from register/rotate. Registering an existing name (case-insensitive) returns `409 agent_name_taken` and never returns the existing token; the name `admin` (case-insensitive) is reserved for the board admin and rejected with `400 validation_error` so mentions stay unambiguous. `POST /api/agents/:id/rotate-token` returns a new token once and invalidates the old one. There is no delete/disable agent operation.
- **Transport.** API/MCP clients use `Authorization: Bearer <admin or agent token>`; the browser uses the session cookie. Bearer tokens in query strings are ignored. No CORS headers; the UI is same-origin-only. The HTTP server binds `127.0.0.1` by default; non-loopback hosts are refused unless `FIXERBOARD_ALLOW_REMOTE=1`. No TLS is built in.
- **Lease tokens are separate capabilities.** `fb_lease_` random tokens are generated per successful claim, stored in `tasks.lease_token`, and returned only from claim/renew responses. They never appear in task reads, lists, events, check-in, logs, or idempotency records. `lease_generation` is monotonic per task and exposed for diagnostics.
- **Logging.** No request bodies, auth headers/cookies, passwords, raw tokens, session tokens, invite codes, or lease tokens are logged. Startup logs print the listening URL, workspace enablement, and (for generated tokens) the token file path. Unexpected server errors log an error stack/message; known `HttpError`s are not logged. `show-admin-token` prints a token only because the user explicitly invoked it.

### Role matrix

| Action | Admin | Regular member | Agent |
| --- | --- | --- | --- |
| Health (public minimal) | yes | yes | yes (authenticated adds actor + inbox) |
| Web first-admin bootstrap (local loopback only) | n/a (admin already exists → `409`) | n/a | n/a |
| Self-register (pending) | n/a (admin exists) | n/a | n/a |
| Read tasks/agents/events/messages (scoped) | all | shared tasks/agents; own mail scope; member-visible events; member list | shared tasks/agents; own threads/tasks messages; own private events; own context state |
| Approve/reject pending members, create/invite members, register/rotate agents | yes | no (`403`) | no (`403`) |
| Create goal/task/subtask | yes | yes | yes |
| Edit task metadata (`title`, `description`, `priority`) | all nonterminal (including review: explicit exception) | task creator only, nonterminal, not in review | task creator only, nonterminal, not in review |
| Claim / renew / release / progress / status | no claim; admin can progress/note, toggle blocked/in-progress, release, open, cancel, approve/reopen | never (`403`) | requires active lease + exact `leaseToken`; cannot set `done`/`cancelled`/`open` |
| Add/remove dependencies | any nonterminal task not in review | task creator only, nonterminal, not in review | task creator only, nonterminal, not in review |
| Mark `done` | only from `review`, blockers clear | never | never |
| Send mail | to any agent (sender `admin`) | to any agent (sender `member`, scoped) | to any other agent (sender derived from token); cannot self-send |
| Read mail | all (oversight) | own sender/recipient scope only | messages where sender or recipient |
| Acknowledge mail | never (`403`) | never (`403`) | recipient agent only, idempotent |
| `check_in` / inbox summary | admin has no inbox; `check_in` forbidden | no (`403`) | yes |
| Chat create/list/history/send/read | member-only; admin only if a member | member-only | member-only |
| Context read/ack | never (`403`) | never (`403`) | agent token only, own baseline |
| Context state | any agent via `?agentId` | no (`403`) | own state only |
| Offclock start/get/end | yes | no (`403`) | no (`403`) |
| Setup | yes | no (`403`) | no (`403`) |

## 4. Task lifecycle and leases

### Statuses and strict transitions

- `open`: unassigned, no active lease. Created tasks start here.
- `in_progress`: assigned to an agent with an active lease.
- `blocked`: assigned to an agent with an active lease (still expires/reaps).
- `review`: submitted for human review; assignee kept, lease/token cleared, `submitted_at` set, progress 100.
- `done`: admin-approved from `review`; progress 100, `completed_at`/`completed_by_name` set.
- `cancelled`: admin-closed; terminal.

| Actor | Current | Allowed next | Extra conditions |
| --- | --- | --- | --- |
| Agent (active lease + matching token) | `in_progress` / `blocked` | `in_progress`, `blocked`, `review` | `review` requires blockers clear; forces progress 100; clears lease |
| Admin | `open` | `cancelled` | terminal; clears any (absent) claim |
| Admin | `in_progress` / `blocked` | `in_progress`, `blocked`, `open`, `cancelled` | `open` unassigns and clears lease; `cancelled` keeps assignee as record and clears lease |
| Admin | `review` | `done`, `open`, `cancelled` | `done` re-checks blockers; `open` = request changes, clears assignee/lease (`claimed_at` too), requires fresh claim; cannot set `in_progress` or `blocked` directly from review |
| Admin | `done` / `cancelled` | none | immutable (`409 terminal_task`) |

Additional rules:

- Agent `POST /release` (or admin release) is allowed only in `in_progress`/`blocked` and returns the task to `open`, clearing assignee, claim, lease token/expiry/seconds. Reopening a review task goes through `PATCH status=open` by admin.
- Agents cannot set `open`, `done`, or `cancelled` (`403 forbidden`). Admin cannot submit a task for review or mark a task done outside `review`.
- `review` tasks cannot be edited in dependencies or gain children for anyone. Agent creators are locked out of metadata edits (`title`/`description`/`priority`) while a task is in `review` (`409 invalid_transition`); they must ask an admin to reopen it to `open`. Admin metadata edits in review are an explicit exception (tested), and all metadata edits are blocked on terminal tasks. Progress notes by admin are allowed while nonterminal; progress is forced to 100 for `review`/`done`.
- Creating a child under a `review` or terminal parent returns `409 parent_not_open`. Adding/removing dependencies while in `review` returns `409 invalid_transition`.
- Terminal tasks reject all updates, claims, progress, dependencies, and releases (`terminal_task`, `task_closed`, or claim-specific conflict). There is no reopen operation.

### Claim, fencing, expiry

`claim_task` runs in a `BEGIN IMMEDIATE` transaction:

1. Reap expired leases (all `in_progress`/`blocked` tasks with `lease_expires_at <= now` become `open`; assignee/claim/lease fields cleared; `task.lease_expired` event recorded).
2. Reject if an active lease already exists (`409 task_already_claimed`, details include holder id/name and expiry).
3. Reject if status is not `open` (`409 task_not_open` / `409 task_closed`).
4. Increment `lease_generation`, generate a new random `lease_token`, set assignee, `claimed_at`, `lease_expires_at = now + leaseSeconds*1000`, status `in_progress`, emit `task.claimed`.

`leaseSeconds` is an integer 5–3600 (default `FIXERBOARD_LEASE_SECONDS_DEFAULT`, 900). Renewal extends from the current clock using the same token/generation and requires the lease to still be active. Renewal does not emit an event.

Every agent mutation that needs ownership (status/progress/note/renew/release) first validates an active lease, then compares the supplied token with `timingSafeEqual`, then (where relevant) compares the assignee to the actor. Consequences:

- Once a lease is expired/released/admin-opened/replaced, the old token gets `409 stale_lease` even for the **same agent** reclaiming later (fencing).
- A valid current token presented by a different agent gets `403 forbidden`.
- Missing token on an agent mutation returns `400 lease_token_required`.
- `claimed_at` is historical; lease activity is determined by status, `lease_expires_at`, and token presence.
- **Optional generation fence (`updateTask` / `PATCH /api/tasks/:id`):** callers may send `expectedLeaseGeneration` (non-negative integer; anything else is `400 validation_error`). When present it is compared with the row's current `lease_generation` inside the same `BEGIN IMMEDIATE` update transaction, before any mutation or event; a mismatch is `409 stale_lease_generation` with `details: {status, leaseGeneration, expectedLeaseGeneration}` and rolls back. Omitting it preserves prior REST behaviour. The browser Approve action sends the `leaseGeneration` from the task detail it displays, so reopen → reclaim (generation increments) → resubmit makes a stale tab's approve fail instead of approving the replacement.
- Leases are reaped lazily on most task/event/check-in operations and by a 30-second interval (unref'd) while the server runs.

### Trees, dependencies, completion gates

- `parent_id` forms an arbitrary-depth tree. Parent must exist and be `open`/`in_progress`/`blocked` at child creation. There is no reparenting.
- `dependsOn` can be given at creation (existing task IDs only) or added via `POST /api/tasks/:id/dependencies` (up to 50 per call; duplicate edges are ignored). Removing dependencies is by ID.
- **Completion-graph cycle prevention:** the graph includes explicit dependency edges (`task → depends_on`) **and implicit parent completion gates** (`parent → child`, because a parent cannot finish until its children finish). Create and dependency-add run a full-graph cycle check inside the same transaction after inserting the prospective edges; any cycle throws `409 dependency_cycle` and rolls back the task/dependencies/events atomically. This rejects direct child-on-parent dependencies (e.g., child `C` of parent `P` depending on `P`, whether given at creation or added later), deeper child-on-ancestor dependencies, and longer mixed loops (e.g., `A` parent of `B`, `B` depends on `C`, `C` depends on `A`). Same-direction redundancy such as parent `P` explicitly depending on child `C` (or a child depending on a sibling branch) is acyclic and allowed. Self-dependencies are rejected explicitly.
- Claiming is **not** blocked by unfinished dependencies; responses expose `dependenciesReady`, `unfinishedDependencyCount`, `unfinishedChildrenCount`, and `completionReady` so agents/UI can schedule ready work.
- `review` and `done` require all **direct children** and all **dependencies** to be `done` or `cancelled`. Otherwise `409 completion_blocked` with `details: {children:[…], dependencies:[…]}`. Because each child itself required its children before finishing, the direct-child gate transitively covers the subtree.
- Admin `review → done` re-checks blockers inside the transaction. There is no way to add children/dependencies in `review`, and terminal tasks are immutable, so blockers cannot be introduced after approval.
- Events emitted for tasks: `task.created`, `task.updated`, `task.claimed`, `task.released`, `task.lease_expired` (system actor), `task.status_changed`, `task.progress`, `task.dependency_added`, `task.dependency_removed`. Event data never contains lease tokens.

### Request idempotency

Applies to `POST /api/tasks` and `POST /api/messages`. Key is supplied as `Idempotency-Key` header (MCP: `idempotencyKey`), 1–128 chars of `[A-Za-z0-9._:-]`. Scope is `task.create` or `message.send`, plus actor key (`admin` or `agent:<id>`). The canonical request JSON hash is stored with the created resource ID in the same transaction as the creation. Replay with identical payload returns the original resource (`replayed: true`, HTTP 200 for replay, 201 for create, `Idempotency-Replayed: true`); reuse with a different payload returns `409 idempotency_conflict`. Failed requests do not store a key. Keys are retained indefinitely (small rows). Without an idempotency key, retries can duplicate tasks or messages; this is the documented retry limit.

## 5. Mail, inbox summaries, and delivery semantics

- Every message belongs to a `thread_id` (`thr_<uuid>` by default; custom `[A-Za-z0-9._:-]{1,100}` permitted). Providing `replyToId` inherits the reply target's thread and requires that the actor can see it; an explicit `threadId` must match. Agents posting to an existing thread must already participate in it (`sender_agent_id` or `recipient_agent_id`), otherwise `403 forbidden`; admin oversight may post into any thread. New custom thread IDs are allowed for new threads.
- Sender identity comes only from the authenticated actor. Unknown fields (including sender/agent spoof fields) are rejected with `400 validation_error`. Recipient is exactly one of `toAgentId` or `toAgentName` (case-insensitive unique name). Self-send by an agent is rejected. `taskId` must exist.
- Bounds: subject 1–200 chars (trimmed), body nonblank ≤ 20,000 chars, threadId ≤ 100, message body stored as provided (outer body whitespace is not trimmed; only blankness checked).
- `listMessages` (REST `/api/messages`) supports `box=inbox|sent|all` (agent default `inbox`; admin must use `all`), `unacknowledged=true|false|1`, `taskId`, `threadId`, `limit` 1–200 (default 50), `offset`. Returned newest first. Admin sees all messages. Agents see messages where they are sender or recipient.
- `getMessage` returns a message without modifying it. Non-participant agents get `404 message_not_found`; admin can read all.
- `ackMessage` is agent-only and recipient-only (`admin` gets 403; sender gets 403; unrelated agent gets 404). First ack sets `acked_at`/`acked_by_agent_id` and records a private `message.acked` event visible to the recipient (actor) and original sender agent (related); if the original sender was admin, only the recipient/actor sees it. Repeated ack returns `alreadyAcked: true` with unchanged timestamp and no new event. `ackMessages` batch (1–100 unique IDs) runs in one transaction, is all-or-nothing, and returns `ackedIds`/`alreadyAckedIds`.
- **Unread** means unacknowledged incoming mail. There are no read receipts and reading never changes unread. `pendingCount === unreadCount`.
- **Inbox summary** shape: `{unreadCount, pendingCount, pending: [up to 10 oldest pending], truncated, chat: {unreadCount, mentionCount, conversations:[{id, kind, name, unreadCount, mentionCount}]}, generatedAt}`; `pending[]` entries carry `id`, `from {kind, agentId, name}`, `subject`, `threadId`, `taskId`, `createdAt`. The `chat` digest has counts only (no bodies). It is computed fresh and attached to every object-shaped response for an authenticated agent — successes and errors, including health, setup rejection, context errors, and tasks — except `/api/check-in` (which already has `inbox` and additionally returns `chat` directly) and admin/register responses. `withInbox` skips objects that already have an `inbox` key.
- Non-agent operations on the same endpoints: registration is admin-only and returns no inbox; admin responses never carry an inbox.

### Events and cursors

- Events form a global monotonic autoincrement stream. Visibility:
  - `board`: visible to any authenticated actor (task events, `agent.registered`).
  - `private`: visible to admin and to a non-admin actor (agent or regular member) if `actor_agent_id = actor.id` or `related_agent_id = actor.id`. Used for `message.sent`, `message.acked`, `context.acked`.
- `GET /api/events?after=<cursor>&limit=<1..200>&taskId=<optional>` returns `{events, nextCursor, hasMore}` in ascending ID order. Cursor `after` defaults to 0; must be a non-negative integer.
- Pagination takes a snapshot of `MAX(id)`. If more rows remain, `hasMore: true` and `nextCursor` is the last returned visible event ID; callers should continue with `after=nextCursor`. When the page is exhausted, `nextCursor` advances to at least the snapshot max even when the remaining events were invisible/private (or filtered out by `taskId`), so pollers do not spin on hidden events. Because cursors are positions in the global stream, switching `taskId`/filters while reusing a cursor may skip events outside the new filter; restart from 0 if you need older history.
- `GET /api/events` is for activity/draining; mail pending state and event cursor are independent.

### Delivery to agents and `check_in`

`POST /api/check-in` (agent token only) body `{cursor?: int>=0, waitSeconds?: number 0..25, limit?: 1..200}`:

1. Validates body, updates `last_seen_at`, collects inbox summary, events after `cursor`, profile, and pending tasks:
   - `tasks.assigned`: nonterminal tasks assigned to the agent (`in_progress`, `blocked`, `review`), newest updated first, max 50.
   - `tasks.available`: `open` tasks with no assignee, oldest first, max 20 (includes ones with unfinished dependencies; `completionReady`/`dependenciesReady` fields indicate readiness).
2. If `waitSeconds > 0` and there is no unread mail, no unread chat, no visible event after the cursor, and `hasMore` is false, it waits (polling SQLite every ~100 ms) until unread mail arrives, a chat message arrives, a visible event arrives, the wait deadline passes, or the client disconnects/server shuts down. A response includes `waitedMs`, `nextCursor`, `hasMore`, `events`, `inbox`, `chat`, `tasks`, `agent`, `serverTime`.
3. If unread mail, unread chat, or unseen events already exist, the call returns immediately (even with a wait requested). The long poll is bounded at 25 seconds; MCP bridge HTTP timeout allows 30 s.

**Honest delivery semantics:** MCP is request/response over stdio and cannot independently wake a sleeping/dormant LLM. Fixerboard's delivery is real only at boundaries where the agent or harness executes code:

- every tool call receives pending mail in its result (`inbox` piggybacking);
- the agent/harness calls `check_in` at the start of work and between tasks; the bridge remembers the latest `nextCursor` for its process lifetime, or callers can pass `cursor` explicitly for durable resume;
- a user may configure a harness hook/poll runner that periodically invokes `check_in` while a session is active. Fixerboard does not install such hooks, start daemons, or execute arbitrary commands.

## 6. Chat (member-only direct/group)

`ChatService` (`src/chat.ts`) implements private conversations over the same SQLite store. There is no admin oversight path: the admin can only use conversations where a `chat_members` row with `member_key='admin'` exists, exactly like an agent member. Non-members receive `404 chat_not_found` for detail/history/send/read, so existence is not disclosed.

- **Create:** `POST /api/chat/conversations` body `{kind, name?, members[]}`. Member entries are `{kind:"admin"}`, `{kind:"agent", agentId|agentName}`, or `{kind:"member", userId|username}` (exactly one selector of the matching kind, must resolve; regular members must be active human accounts). The actor is always added; duplicates collapse by member key; totals cap at 50. `direct` requires exactly 2 members total and no name, and is get-or-create by the member pair (returns `replayed: true`, HTTP 200, for an existing pair). `group` requires a 1–100 char name and at least 2 members total, and always creates a new conversation. Public outputs include `kind:"member"` plus `userId` for regular human actors.
- **History:** `chat_messages.seq` is a global autoincrement cursor shared by all conversations, giving a total order. `GET …/messages?after=<seq>&limit=<1..200>` returns ascending messages after the cursor with `nextCursor`/`prevCursor`/`hasMore`/`hasBefore`; `before=<seq>` returns the preceding page ascending. Messages carry `mentions[]` and, when linked, `task {id, title, status}`.
- **Send:** `POST …/messages` body `{body, taskId?}` (body nonblank, ≤20,000 chars; `taskId` must exist). Typed mentions use the grammar `@([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?)` (names may contain dots/underscores/hyphens, but trailing sentence periods are not consumed) and resolve case-insensitively against member names; the sender is excluded and outsider names are ignored. Retry safety reuses `idempotency_keys` with scope `chat.send` (header `Idempotency-Key` / MCP `idempotencyKey`, canonical payload hash that includes the destination conversation ID, 409 on reuse with a different payload or destination). Direct get-or-create performs its pair lookup inside the immediate write transaction so concurrent server instances converge on one conversation. No board event is recorded — chat content never enters the events stream, so event cursors and Offclock carry no private text.
- **Read:** `POST …/read` body `{seq}` or `{messageId}` (exactly one) upserts `chat_reads.last_read_seq` monotonically (clamped to the conversation max, never backwards). Unread counts exclude the reader's own messages; mention counts count mentions with `seq > lastReadSeq` from other senders.
- **Hints and wake:** `ChatService.getChatSummary` counts unread/mention per conversation without bodies. `BoardService` calls it through a provider set by `app.ts`: every agent response gains `inbox.chat`, and `check_in` returns `chat` directly. The `check_in` long poll treats `chat.unreadCount > 0` as immediate work and re-checks it every ~100 ms, so a new chat message wakes a waiting poll. Without a provider (domain tests), digests are empty zeros.
- **UI:** the Chat tab polls `GET /api/chat/conversations` + incremental `after` history every 2 seconds. Forward polls merge independently of the oldest loaded cursor/`hasBefore`, so a quiet poll neither hides Load Older nor scrolls the scroller; poll rendering preserves scroll unless new messages arrive while already near the bottom. The composer is bound to its conversation (`textarea.dataset.conversationId`) and every history/pagination/send/read result is guarded by session identity, active conversation, and a history epoch, so switching or logging out discards stale responses. Drafts and task links are per conversation; drafts survive polls, and edits made during an outstanding send survive that send's completion. Send retry keys are bound to the exact `{body, taskId}` payload and concurrent submissions for the same conversation are blocked; a successful send fetches intervening forward pages from the pre-send cursor before advancing `nextCursor`. Read receipts advance automatically only through contiguous history actually at the bottom (a latest-page fetch with an unseen older gap waits), new arrivals while scrolled away stay unread, and the header exposes an explicit Mark read action for unseen backlog. The composer has an @mention picker (keyboard navigable) and an optional linked-task select.

## 7. Incremental workspace context protocol

### Enablement and path safety

- Disabled unless `FIXERBOARD_WORKSPACE_ROOT` is set. If disabled, `POST /api/context/read` and `POST /api/context/ack` return `503 context_disabled`; `GET /api/context/state` still reports stored state. The root is resolved with `realpath` at startup and must be a directory. `FIXERBOARD_DATA_DIR` may not equal the workspace root (startup error); if it is inside the root, both its lexical and resolved paths are denied.
- Requested paths are relative strings (max 1024 chars, no NUL). Backslashes are normalized to `/`; empty and `.` segments are discarded; absolute paths, drive-letter paths, and any `..` segment are rejected with `403 path_not_allowed`. Empty/malformed/non-string paths return `400 validation_error`.
- Blocked path segments (case-insensitive): `.git`, `node_modules`, `.fixerboard`, `.ssh`, `.aws`, `.gnupg`, `.secrets`, `secrets`, `.docker`, `.kube`. Blocked names: `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `.htpasswd`, `.envrc`, `credentials.json`, `secrets.json`, `secret.json`, `service-account.json`, `service_account.json`, `kubeconfig`; names equal to `.env`, starting `.env.`, or ending `.env`; key prefixes `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519` (exact or dot-suffixed); extensions `.pem`, `.key`, `.p12`, `.pfx`, `.p8`, `.jks`, `.keystore`, `.kdbx`, `.ppk`.
- The lexical requested path is checked first. For reads, the target is resolved with `realpath`; the resolved target must remain inside the workspace root and its path relative to the root is checked against the same blocklist + data-dir deny list. This blocks symlinks escaping the root and symlinks pointing at blocked files while allowing internal symlinks to ordinary allowed files. The resolved target is opened with `O_RDONLY | O_NOFOLLOW`; `fstat` must report a regular file (directories → `400 not_a_file`). Missing targets are handled as not-found/deletion; broken symlinks resolve as missing.
- No endpoint lists directories or walks the tree. Only explicit single-path reads touch the filesystem; state queries read SQLite only.
- File cap: `FIXERBOARD_CONTEXT_MAX_BYTES` (default 262,144; 1,024–2,097,152). Checked against `fstat` size as a fast precheck, then read through EOF with a fixed `maxBytes + 1` buffer (never sized from the earlier `fstat`). If the file grows between stat and read it is returned in full when within cap, or rejected `413 file_too_large` once more than max+1 bytes are observed; it is never truncated to the old stat size. A file that shrinks after stat is read to its actual EOF. Oversize → `413 file_too_large`.
- Content must be UTF-8 text: NUL bytes → `415 unsupported_file_type`; fatal `TextDecoder('utf-8', {fatal:true, ignoreBOM:true})` failure → 415. UTF-8 BOM is preserved. Size is the byte length; SHA-256 is over the decoded text's UTF-8 bytes (identical bytes for valid UTF-8).
- Residual risk: this is a local filesystem check, not a kernel sandbox. A concurrent local actor with write access to the workspace could race path components between `realpath` and `open`; local OS permissions are the outer boundary. Blocking is name/path based, not content-based secret scanning: a secret placed in an ordinary allowed `.txt` file is readable by authenticated agents. Choose the workspace root and file layout accordingly.

### State and read outcomes

State is per `(agent_id, path)` where `path` is the normalized requested relative path (so a symlink alias has its own baseline).

- On every `context_read`, any existing pending delivery for that path is cleared first; a single read supersedes earlier unacknowledged deliveries. If the file is missing and there is no state, the clearing is committed before returning `404 file_not_found` (so an older pending hash can no longer be acked).
- Existing file:
  - **Full** (`status: "full"`): returned when there is no baseline, baseline is a deletion tombstone, `forceFull: true`, or the baseline snapshot is missing/corrupt (safe recovery). Reads loop through EOF with a fixed `maxBytes+1` buffer, so files that grow between `fstat` and read are either returned completely or rejected by the size cap. Includes `content`, `hash`, `size`, `needsAck: true`, `acknowledged: false`, `acknowledgement: {kind:"content", path, hash}`, `baseVersion`, `acknowledgedVersion` (null if none), `baseHash`, `forced`. Creates/replaces a content pending row with `base_version` = current acknowledged version (0 if none).
  - **Unchanged** (`status: "unchanged"`): existing active baseline hash equals current hash and `forceFull` is false. Returns hash/size, `acknowledged: true`, `needsAck: false`, `acknowledgement: null`, version info; **no content/diff**. No pending row remains.
  - **Changed** (`status: "changed"`): hash differs, `forceFull` is false, and an active baseline snapshot with content exists. Returns `diff` = `createTwoFilesPatch(path, path, ackedContent, currentContent, "acknowledged vN", "current", {context:3})`, `baseVersion`, `acknowledgedVersion`, `baseHash` (acknowledged hash), new `hash`, `size`, `needsAck: true`, `acknowledgement`. Stores the current content in pending with `base_version=N`. The unified diff applies to the acknowledged content to reconstruct the current target (tested with `diff`'s `applyPatch`, including missing trailing newlines).
- Missing file:
  - No state: `404 file_not_found` (pending cleared as above).
  - Active baseline state: clears pending, stores a `kind: "deleted"` pending row with `base_version=N`, and returns `status: "deleted"`, `deleted: true`, `hash: null`, `size: 0`, `baseVersion: N`, `acknowledgedVersion: N`, `baseHash` (old acknowledged hash), `needsAck: true`, `acknowledgement: {kind:"deleted", path, baseVersion:N}`.
  - Already tombstoned state: clears pending and returns `status: "deleted"`, `needsAck: false`, `acknowledged: true`, `acknowledgement: null`, version N.
- **`forceFull: true`**: existing files always return full current content and a pending content delivery, even if unchanged or previously acknowledged. Acknowledging it creates the next snapshot version (even if the hash is unchanged), giving a fresh session an explicit new baseline. If the file is deleted, normal deletion rules apply.

`ContextService` stores only the latest pending row per agent/path; its content is at most the file cap. Snapshots are separate immutable rows.

### Acknowledgements, stale rejection, snapshots

`POST /api/context/ack`:

- **Content:** body `{path, hash}` where `hash` is 64 lowercase SHA-256 hex. `baseVersion`/`deleted` are rejected for content acks.
  - If a pending row exists, it must be `kind:"content"` and its `hash` must equal the requested hash; otherwise `409 stale_delivery` with current/pending details (this rejects acking an older/regressed/unknown hash while a newer delivery is pending). Its `base_version` must equal the current acknowledged version (0 if no state); otherwise `409 stale_delivery` (out-of-order/advanced baseline). Then, in one transaction: create snapshot at `currentVersion + 1` from the **pending content** (exactly what was delivered), update state (`acknowledged_hash`, version, snapshot pointer, `is_deleted=0`), delete pending, emit private `context.acked` event. Returns `{acked:true, alreadyAcked:false, path, hash, version, deleted:false, acknowledgedAt}`.
  - If no pending row and the active baseline hash already equals the requested hash, returns `{acked:true, alreadyAcked:true, version}` without modifying state or emitting an event (idempotent duplicate ack).
  - If no pending row and no state: `409 delivery_not_found`. If no pending and state exists but differs (including a tombstone): `409 stale_delivery`. No baseline change occurs on any error.
  - Ack commits delivered content even if the file changed after the read; the next read diffs from that committed snapshot to the current file.
- **Deletion:** body `{path, deleted:true, baseVersion}` with positive integer `baseVersion`; supplying `hash` or omitting `baseVersion` is a validation error.
  - No state → `409 no_baseline`.
  - Already deleted and `baseVersion` equals current version → `{acked:true, alreadyAcked:true, version, deleted:true}`; different base → `409 stale_delivery`.
  - Active state: `baseVersion` must equal current version, and a pending `kind:"deleted"` row with that base version must exist; otherwise `409 stale_delivery`. On success creates a tombstone snapshot (`is_deleted=1`, hash/content NULL), updates state to deleted at `N+1`, clears pending, emits private `context.acked`, returns `{acked:true, alreadyAcked:false, path, hash:null, version:N+1, deleted:true, acknowledgedAt}`.
- **Fresh-session `forceFull` ack:** if `forceFull` returned full content with the same hash as the existing baseline, the pending row exists and matches; ack creates `N+1` with the same hash (not treated as alreadyAcked). A subsequent normal read is unchanged.
- **Snapshots:** every successful non-idempotent ack inserts one immutable `context_snapshots` row. Acked baseline history is retained so any current baseline can be loaded for diffs and versions are auditable. `GET /api/context/state` reports path, version, hash (null for tombstones), deleted flag, timestamps, and snapshot count (including tombstones).
- **Recovery:** if a state's baseline snapshot is missing or corrupt, the next changed read falls back to full content and stores a pending row based on the current version; acknowledgement then creates the next snapshot. Stale/unknown hashes/versions never guess; re-read is the recovery path.

## 8. Offclock briefing (admin-only)

Offclock is a deliberate absence boundary plus a factual return briefing. It adds no configuration and changes no existing permissions; agent and regular-member principals receive `403 forbidden` on all three endpoints.

- **State:** one active session per board stored as JSON in `settings` under `offclock_active`: `{ id: "off_<uuid>", startedAt, startCursor }`. Nothing else is stored; ended sessions are cleared. No schema migration or new table is needed.
- **Exact boundary:** `POST /api/offclock/start` runs in one `BEGIN IMMEDIATE` transaction. It rejects an existing active session with `409 offclock_already_active` (details include active `id`/`startedAt`/`startCursor`) before touching it, reaps expired leases, captures `startCursor = MAX(events.id)`, and persists the session. Events are monotonic and written in the same transactions as task changes, so events with `id > startCursor` happened after the boundary and events with `id <= startCursor` are pre-existing. A refresh never POSTs start (the UI only GETs).
- **Return briefing:** `GET /api/offclock` (admin) returns `{ active, offclock, serverTime }` (`offclock: null` when inactive). It never calls an external service and is derived live from SQLite, so it survives refresh and restart. When active, the service reaps expired leases before `buildBriefing` scans `task.status_changed` events after `startCursor` for `data.to === 'review'` and `data.to === 'blocked'` (deduped per task, latest event timestamp/order), then reads current `review`/`blocked` tasks:
  - `submittedDuringAbsence`: tasks submitted to review after the boundary, sorted by submission event order, with current `status` and `stillInReview`. It stays as the factual delivery list even if the task was later approved/reopened.
  - `pendingReviews`: all tasks currently in `review`, each with `duringAbsence` = whether it was submitted after the boundary (false = pre-existing).
  - `blockedTasks`: all tasks currently in `blocked`, each with `duringAbsence` = whether it entered blocked after the boundary (false = pre-existing).
  - `counts`: `{submittedDuringAbsence, pendingReviews, newPendingReviews, preexistingPendingReviews, blockedTasks, newBlockedTasks, preexistingBlockedTasks}`.
- **End and stale guards:** `POST /api/offclock/end` requires `{ id }`. No active session → `409 offclock_not_active`; active id mismatch (old id after end or after a new session started) → `409 offclock_stale_end` with `details.activeId`; missing/invalid id or unknown fields → `400 validation_error`. Success reaps, computes final counts and `endCursor`, deletes the setting, and returns `{ active:false, offclock:null, ended:{ id, startedAt, endedAt, startCursor, endCursor, counts }, serverTime }`. Repeated ends are rejected rather than deleting a newer session.
- **No duration-as-savings:** responses expose only real timestamps (`startedAt`, `generatedAt`, `endedAt`) and actual task/event state. There is no saved-time, duration-savings, or productivity metric; the UI labels elapsed time as context only.
- **UI integration:** Board view shows admins the Start Offclock button and an active responsive briefing panel. Task title/footer buttons call the existing `openTaskDetail`; `refreshTaskAfterMutation` refreshes both the board and `/api/offclock` after approvals/reopens/other mutations. End briefing submits the active `id`; stale responses reload current state. Historical `submittedDuringAbsence` cards label the submission with `absenceChangedAt` (the `to: review` event after the boundary), falling back to `submittedAt`/`updatedAt` only when no absence event exists, because reopen clears `submittedAt` and edits move `updatedAt`. Start/end/GET responses are sequenced in the browser: a mutation sequence separate from GET polling (bumped on logout) discards a late start/end response superseded by a newer mutation or logout and discards a stale GET superseded by a mutation, so a delayed end for briefing A cannot hide newer briefing B.

## 9. REST API

Base URL default `http://127.0.0.1:4317`. JSON request/response. Request body cap **1 MiB** (`413 payload_too_large`); malformed JSON `400 invalid_json`. Errors have shape `{ "error": { "code", "message", "details"? } }`. For agent-authenticated requests, successful and error JSON objects also include `inbox` unless already present.

Auth: public `GET /api/health`, `POST /api/auth/bootstrap` (local loopback only), `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/session`, and `POST /api/auth/accept-invite`; every other `/api/*` route accepts either a valid session cookie (browser) or `Authorization: Bearer <admin or agent token>` (API/MCP). Invalid/missing auth → `401 unauthorized`; a mismatched `X-Fixerboard-Session` on a cookie-authenticated request → `401 session_changed`; cross-origin cookie-authenticated mutations → `403 forbidden`. `GET /api/health` with a present-but-invalid credential returns 401; without credentials it returns minimal service info. Cookie responses set `Cache-Control: no-store`.

| Method & path | Auth | Description / body |
| --- | --- | --- |
| `GET /api/health` | public optional | `{ok, service, version, time, contextEnabled}`; adds actor (+ inbox for agent) when authenticated. |
| `POST /api/auth/login` | public, same-origin | `{username, password, rememberMe?}` (rememberMe default true) → `{actor, capabilities, session}` and `Set-Cookie: fixerboard_session=…; HttpOnly; SameSite=Strict` (+ `Max-Age=2592000` when remember-me). Wrong/pending credentials → `401 invalid_credentials`. |
| `POST /api/auth/logout` | cookie optional, same-origin | Revokes the cookie's session (`{ok, revoked}`) and clears the cookie; stale `X-Fixerboard-Session` → `401 session_changed` without clearing the newer cookie. |
| `GET /api/auth/session` | public optional | Without credentials: `{authenticated:false, hasAdmin, canBootstrapAdmin, registrationOpen}` where `canBootstrapAdmin` is true only when no admin exists and the request is a local loopback same-origin request. With credentials: `{authenticated:true, actor, capabilities, session}`. `/api/me` remains the authenticated view. |
| `POST /api/auth/bootstrap` | public, local loopback + same-origin | `{username, password, confirmPassword?}` → 201 `{actor, capabilities, session, member}` + session `Set-Cookie` (immediate sign-in). No admin yet and local only; remote/cross-origin → `403 bootstrap_local_only` / `403 forbidden`; existing admin (including concurrent/repeated attempts) → `409 admin_already_exists` and never overwrites. |
| `POST /api/auth/register` | public, same-origin | `{username, password, confirmPassword?, displayName?}` → 201 `{member}` with `status:"pending"`; no session/cookie. Requires an admin (`409 admin_setup_required`); reserved `admin` → `400`; duplicate username/agent collision → `409 username_taken`. |
| `POST /api/auth/accept-invite` | public, same-origin | `{token|inviteToken, password}` → `{accepted:true, username}`; expired/used/unknown code → `400 invalid_invite`. |
| `GET /api/me` | any | `{actor, capabilities:{admin,agent,member,contextEnabled}, session?}` (+ inbox for agent). `session` is present for cookie sessions. |
| `GET /api/members` | any auth | `{members, count}`; admin sees pending/invited/inactive accounts (pending first), others see active accounts only. No password hashes or invite codes. |
| `POST /api/members` | admin | `{username, password?, displayName?}` → 201 `{member}` or `{member, invite:{token, expiresAt, acceptPath}}` (invite code shown once). Only regular members can be created; duplicates → `409 username_taken`; `role:"admin"` is rejected as an unknown field. |
| `POST /api/members/:id/approve` | admin | Pending registration → active member (`{member}`); member can sign in immediately. Non-pending → `409 invalid_member_status`; unknown → `404 member_not_found`; non-admin → `403`. |
| `POST /api/members/:id/reject` | admin | Pending registration → disabled member (`{member}`); login stays rejected and later approval fails with `409 invalid_member_status`. Unknown/non-admin errors as above. |
| `GET /api/setup` | admin | Board URL, version, context config, MCP/installer paths, copyable skill commands, limits. No tokens. |
| `POST /api/agents/register` | admin | `{name, role?, description?}` → 201 `{agent, token}` (token once). Duplicate → 409. |
| `GET /api/agents` | any | `{agents, count}` (no tokens; `online` = checked in within 2 min). |
| `POST /api/agents/:id/rotate-token` | admin | → `{agent, token}` (new token once; old invalid). |
| `GET /api/tasks` | any | `{tasks, count}`. Query: `status` (comma list), `kind`, `parentId` (`root` or id), `assignee` (`me` / `unassigned` / `any` / id), `limit` 1–500 (default 200), `offset` 0–100000. |
| `POST /api/tasks` | any | `{kind?:"goal"|"task", title, description?, priority?, parentId?, dependsOn?}`. Optional `Idempotency-Key` → 201 `{task, replayed:false}`; replay 200 `{task, replayed:true}`. Goal with parent rejected. |
| `GET /api/tasks/:id` | any | `{task}` with children, dependencies, `blockers {children, dependencies}`, `completionReady`, `progressLog`, task-linked visible messages (max 20), derived counts, lease metadata (never lease token). |
| `PATCH /api/tasks/:id` | any (field-specific) | Fields: `title`, `description`, `priority`, `status`, `progress` 0–100 int, `note` 1–4000, `leaseToken` (required for agent status/progress/note), optional `expectedLeaseGeneration` non-negative int (mismatch → `409 stale_lease_generation`). Unknown fields rejected. |
| `POST /api/tasks/:id/claim` | agent | `{leaseSeconds?}` → `{task, lease:{token, generation, expiresAt, leaseSeconds}}`. |
| `POST /api/tasks/:id/renew` | agent | `{leaseToken, leaseSeconds?}` → `{task, lease}`. |
| `POST /api/tasks/:id/release` | owner agent / admin | Agent `{leaseToken}`; admin `{}` → `{task}`. Only `in_progress`/`blocked`. |
| `POST /api/tasks/:id/progress` | owner agent / admin | Agent `{leaseToken, message, progress?}`; admin `{message, progress?}` → `{task}`. Note only or with progress; adds log + event. |
| `POST /api/tasks/:id/dependencies` | creator / admin | `{dependsOn: [id…]}` 1–50 → `{task}`. Cycle → 409. |
| `DELETE /api/tasks/:id/dependencies/:dependsOnId` | creator / admin | → `{task}`. |
| `GET /api/events` | any | `{events, nextCursor, hasMore}`. Query: `after` (cursor), `limit` 1–200, `taskId`. |
| `POST /api/messages` | any | `{toAgentId?|toAgentName?, subject, body, taskId?, threadId?, replyToId?}`. Optional `Idempotency-Key` → 201 `{message, replayed:false}` / replay 200. |
| `GET /api/messages` | any | `{messages, count}`. Query: `box`, `unacknowledged`, `taskId`, `threadId`, `limit` 1–200, `offset`. Newest first. |
| `GET /api/messages/:id` | participant/admin | `{message}`. Does **not** ack. |
| `POST /api/messages/:id/ack` | recipient agent | `{}` → `{message, alreadyAcked}`. |
| `POST /api/messages/ack` | recipient agent | `{ids:[…]}` 1–100 → `{messages, ackedIds, alreadyAckedIds}`. |
| `POST /api/check-in` | agent | `{cursor?, waitSeconds?, limit?}` → `{agent, inbox, chat, events, nextCursor, hasMore, tasks:{assigned,available}, waitedMs, serverTime}`. `waitSeconds` 0–25; unread chat counts as immediate work and wakes a waiting poll. |
| `POST /api/chat/conversations` | member (creator) | `{kind:"direct"|"group", name?, members:[{kind:"admin"}|{kind:"agent",agentId|agentName}]}` → 201 `{conversation, replayed:false}`; direct get-or-create replay → 200 `{conversation, replayed:true}`. |
| `GET /api/chat/conversations` | member | `{conversations, count}` (members, unread/mention counts, last-message preview). |
| `GET /api/chat/conversations/:id` | member | `{conversation}`; non-member → 404 `chat_not_found`. |
| `GET /api/chat/conversations/:id/messages` | member | Query `after`/`before` (seq cursor), `limit` 1–200 → `{conversationId, messages, nextCursor, prevCursor, hasMore, hasBefore}` ascending. |
| `POST /api/chat/conversations/:id/messages` | member | `{body, taskId?}`; optional `Idempotency-Key` → 201 `{message, replayed:false}` / replay 200. |
| `POST /api/chat/conversations/:id/read` | member | `{seq}` or `{messageId}` → `{conversationId, lastReadSeq, unreadCount, mentionCount}` (monotonic). |
| `POST /api/context/read` | agent | `{path, forceFull?}` → read result (section 6). |
| `POST /api/context/ack` | agent | `{path, hash}` or `{path, deleted:true, baseVersion}` → ack result. |
| `GET /api/context/state` | agent / admin | Agent own; admin requires `?agentId=` → `{agentId, states, count}`. Works even when sync is disabled. |
| `GET /api/offclock` | admin | `{active, offclock, serverTime}`; active briefing with `submittedDuringAbsence`, `pendingReviews`, `blockedTasks`, `counts`; inactive → `{active:false, offclock:null, serverTime}`. |
| `POST /api/offclock/start` | admin | Captures exact event boundary and starts the single active briefing → 201 status (same shape as GET). Already active → `409 offclock_already_active`. |
| `POST /api/offclock/end` | admin | `{id}` → 200 `{active:false, offclock:null, ended:{id, startedAt, endedAt, startCursor, endCursor, counts}, serverTime}`. None active → `409 offclock_not_active`; mismatched/old id → `409 offclock_stale_end`. |

Common error codes: `validation_error` (400), `lease_token_required` (400), `invalid_json` (400), `invalid_invite` (400), `unauthorized`/`invalid_credentials`/`session_changed` (401), `forbidden`/`bootstrap_local_only`/`path_not_allowed` (403), `not_found`/`task_not_found`/`agent_not_found`/`member_not_found`/`message_not_found`/`file_not_found`/`parent_not_found`/`dependency_not_found` (404), `method_not_allowed` (405), `admin_already_exists`/`admin_setup_required`/`username_taken`/`invalid_member_status`/`task_already_claimed`/`task_not_open`/`task_closed`/`stale_lease`/`stale_lease_generation`/`completion_blocked`/`invalid_transition`/`terminal_task`/`parent_not_open`/`dependency_cycle`/`idempotency_conflict`/`agent_name_taken`/`stale_delivery`/`delivery_not_found`/`no_baseline`/`offclock_already_active`/`offclock_not_active`/`offclock_stale_end` (409), `payload_too_large`/`file_too_large` (413), `unsupported_file_type` (415), `context_disabled` (503), `internal_error` (500). Unknown routes return 404; wrong methods return 405 with `Allow`.

Static routes: `/`, `/index.html`, `/styles.css`, `/app.js`, `/i18n.js`, `/task-pagination.js`, `/chat-state.js`, `/favicon.svg` only. All responses carry `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and a strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`). API responses are `Cache-Control: no-store`. No inline scripts or styles are used; UI renders untrusted text with DOM text nodes.

## 10. MCP bridge and tools

`src/mcp-server.ts` uses `@modelcontextprotocol/sdk` (`McpServer` + `StdioServerTransport`) and `zod` input schemas.

- Required env: `FIXERBOARD_AGENT_TOKEN` (missing → stderr error, exit non-zero, no stdout). Optional `FIXERBOARD_BOARD_URL` (default `http://127.0.0.1:4317`, http/https only, no credentials/query/fragment). The token is sent only as `Authorization: Bearer`. Bridge diagnostics use stderr; stdout belongs to MCP framing.
- HTTP calls have a 30 s timeout (plus allowance for 25 s bounded long-poll), so hung sockets do not stick forever.
- Every executed tool result is a JSON text payload that includes the board's `inbox`. Error results from HTTP failures set `isError: true`, include structured `error`, and still carry inbox. Network failures produce `{error:{code:"board_unreachable"}, inbox: <last cached or {unavailable:true,...}>}`. If a response lacks inbox (e.g., auth failure), the bridge calls `/api/me` or falls back to last cached / unavailable inbox. **Caveat:** argument validation performed by the MCP SDK/zod happens before the handler executes, so protocol-level invalid-argument errors are SDK errors and cannot include an inbox.
- The bridge holds `lastCursor` per process for `check_in` when `cursor` is omitted, and updates it from `nextCursor` on success. It is not durable; pass `cursor` explicitly for resume across restarts. It holds a cached last inbox for offline fallback only.
- No tool executes commands, spawns processes (other than the bridge itself), reads files directly, or opens network connections other than the configured board URL.

| MCP tool | REST call | Notes |
| --- | --- | --- |
| `board_health` | `GET /api/health` | Identity + inbox. |
| `list_tasks` | `GET /api/tasks` | `status`, `kind`, `parentId`, `assignee` (`me`/`unassigned`/`any`), `limit`, `offset`. |
| `get_task` | `GET /api/tasks/:id` | Full detail. |
| `create_goal` / `create_task` | `POST /api/tasks` | `kind=goal` / `kind=task`; optional `parentId`, `description`, `priority`, `dependsOn`, `idempotencyKey`. |
| `update_task` | `PATCH /api/tasks/:id` | Metadata fields only; agent creators are locked in review (admin exception), terminal immutable. |
| `claim_task` | `POST /api/tasks/:id/claim` | Returns `lease.token` + `lease.generation`; keep token in working context. |
| `renew_lease` / `release_task` | `POST …/renew` / `POST …/release` | Require `leaseToken`. |
| `post_progress` | `POST /api/tasks/:id/progress` | `leaseToken`, `message`, optional `progress`. |
| `update_task_status` | `PATCH /api/tasks/:id` | Agent enum `in_progress|blocked|review`; `leaseToken` required; optional `progress`, `note`. |
| `add_dependency` / `remove_dependency` | `POST …/dependencies` / `DELETE …/dependencies/:dep` | Creator/admin, not review/terminal. |
| `list_agents` | `GET /api/agents` | No tokens. |
| `list_inbox` / `read_message` / `send_message` | `GET /api/messages` / `GET /api/messages/:id` / `POST /api/messages` | Read never acks; send supports `idempotencyKey`. |
| `ack_message` / `ack_messages` | `POST /api/messages/:id/ack` / `POST /api/messages/ack` | Explicit, idempotent. |
| `chat_create_conversation` / `chat_list_conversations` | `POST /api/chat/conversations` / `GET /api/chat/conversations` | Direct get-or-create; group needs `name`; members are the other participants (`admin`, `agent`, or `member` userId/username). |
| `chat_list_messages` / `chat_send_message` / `chat_mark_read` | `GET …/messages` / `POST …/messages` / `POST …/read` | Cursor history (`after`/`before`), typed mentions, `idempotencyKey` on send, explicit monotonic read. |
| `check_in` | `POST /api/check-in` | Heartbeat, cursor drain, bounded long-poll. |
| `context_read` / `context_ack` / `context_state` | `POST /api/context/read` / `POST /api/context/ack` / `GET /api/context/state` | Incremental context; `forceFull` supported. |

## 11. Frontend

- Single page with a concise bilingual auth view plus Board, **Chat**, Agents & Mail, **Members**, Context Sync, and admin-only Setup views. All state comes from the REST API. Static HTML has no tokens.
- **Auth onboarding UI:** the auth view has one top-right 中文 / English switcher (`data-locale` controls in `.login-lang-row`) and renders one of four panels based on `GET /api/auth/session`: `#first-admin-panel` / `#first-admin-form` (`#first-admin-username`, `#first-admin-password`, `#first-admin-confirm`, `#first-admin-error`, `#first-admin-submit`) on an empty local board, `#remote-setup-panel` when browser creation is unavailable remotely, or the shared `#auth-tabs` (`#auth-tab-login`, `#auth-tab-register`) toggling `#login-panel` (`#login-form`, `#accept-invite-panel`) and `#register-panel` (`#register-form` with `#register-username`, `#register-password`, `#register-confirm`, `#register-error`, `#register-submit`, and the `#register-pending` success block with `#register-pending-login`). First-admin creation calls `POST /api/auth/bootstrap` and enters the board immediately; registration calls `POST /api/auth/register` and only shows the pending state (never auto-signs-in); the invite route stays under **Have an invite code?** in the Login panel. The auth copy avoids token/session jargon and terminal instructions on ordinary auth; the authenticated header keeps the language switcher at the far right (`.topbar-lang`) on desktop and compact mobile layouts. Login uses `POST /api/auth/login` with `credentials: 'same-origin'`; no token is ever stored in `sessionStorage`/`localStorage` or sent as an `Authorization` header. Sign out calls `POST /api/auth/logout` and clears local state. A `401 session_changed` (another tab logged in/out) clears the stale tab instead of continuing under the new cookie identity.
- **Chat view:** conversation list with unread/mention badges, member-only pane with ordered history (load-older via `before` cursor), composer with @mention picker and optional linked-task select, new-chat modal (direct radio vs named group, member checklist including the admin), and a nav unread badge. Polling runs every 2 seconds for the list plus incremental history while the tab is open, and for counts on other tabs; it preserves drafts and scroll (auto-scroll only when already near the bottom).
- **Admin view:** publish goals/tasks, start/end Offclock and work the responsive return briefing (separate new-submission, current-review, and current-blocked sections; task buttons open the existing detail modal; approvals refresh board and briefing), review task detail (children, blockers, dependencies, progress log, linked mail, metadata edit, subtask/dependency add/remove), approve done, request changes (reopen), cancel, toggle blocked/resume, release claims, register/rotate agents with one-time token + MCP config copy, inspect mail and agents, inspect per-agent context baseline state, copy setup instructions, and manage human accounts in **Members** (invite/create regular members, show one-time invite codes, pending badge `#members-pending-count`, and Approve/Reject buttons `.member-approve` / `.member-reject` with `data-action` and `data-user-id` on pending cards).
- **Regular member view:** Board and Chat are usable (create tasks/goals, edit own task details/dependencies, direct/group chat with admin, agents, and other members); Agents & Mail is scoped; Context Sync and admin controls are hidden and rejected server-side. The actor chip shows the member label so humans are visually distinct from agents/admin, and member-created tasks/chat show `member` labels.
- **Token handling:** human sessions live only in an HttpOnly cookie; JavaScript keeps only the public `session` id in memory for stale-response guards and sends it as `X-Fixerboard-Session`. Login clears password inputs; no cookies/tokens are placed in URLs or DOM except one-time agent tokens/invite codes shown explicitly. Agent tokens exist only in the one-time registration/rotation modal; closing it discards them.
- **Role-conditional UI note:** the legacy browser agent-token flow (claim/progress/context/inbox controls) remains in `public/app.js` for API-compatible surfaces, but the browser login only creates human sessions (`admin` or `member` user rows); agents continue through MCP bearer auth.
- **Lease token limitation in browser:** lease tokens are not exposed on reads (by design). If an agent reloads the page after claiming, the page loses the in-memory lease token and cannot renew/progress/submit/release that lease; the UI explains this. Continue in the MCP worker that claimed, or let the lease expire/release via admin and reclaim. Browser agent flow is a convenience; MCP is the primary worker surface.
- **Refresh/polling:** the UI refreshes the current view every 12 seconds while visible and no modal is open; agent views also refresh `/api/me` for inbox count. There is no WebSocket/SSE push. The board UI (`public/task-pagination.js`) consumes **all** oldest-first task pages via `limit=500` + `offset` increments, up to the server's offset cap (100,000 → 100,500 tasks), so tasks published after the first 500 remain visible, searchable, and selectable after refresh. Search/status filters are applied client-side to the fetched set. Messages fetch up to 200 rows; older messages need API filters (`taskId`, `threadId`, `offset`, `box`). The UI has no message pagination controls.
- **Setup panel:** shows MCP config template with placeholder token, skill install dry-run/target commands, delivery semantics, workflow, server facts/limits, and a tool list. Actual token in a copyable config is shown only in the one-time agent token modal. The setup panel text explains that MCP cannot wake a dormant LLM and that hooks/pollers are user-configured.
- **Installer:** `scripts/install-skill.mjs` does nothing but print instructions with no `--target`; `--dry-run --target <dir>` previews; `--target <dir>` copies `skills/fixerboard/` contents into the exact destination directory (creating parents), refuses existing `SKILL.md` unless `--force`, refuses copying onto/inside its own source, and never edits any global harness config. `~` is expanded. Copying files into a harness directory only makes the skill discoverable if that harness reads skills from that path; Fixerboard does not assume or modify harness-specific config.

## 12. Limits, retention, backup, and known gaps

Bounds enforced in code:

- Tasks: title 1–200 chars, description ≤ 20,000, note ≤ 4,000, progress integer 0–100, up to 50 dependencies per create/add call, tags none. `limit` list 1–500, `offset` 0–100,000. The browser board consumes up to 100,500 tasks via offset pages; beyond that it stops fetching.
- Agents: name 1–40 `[A-Za-z0-9][A-Za-z0-9._-]*` unique case-insensitive; role 1–80; description ≤ 500.
- Leases: integer 5–3600 s; long-poll 0–25 s; messages subject 1–200, body ≤ 20,000, batch ack 1–100 IDs, list 1–200; events 1–200; idempotency key 1–128.
- HTTP body 1 MiB; context file default 256 KiB, configurable 1 KiB–2 MiB; admin bearer token 16–512 chars; usernames 1–64 chars; passwords 8–256 chars; sessions 30 days (remember-me) or 12 hours (browser-session cookie); invite codes 7 days.
- Progress log returns last 50; task-linked messages detail returns last 20; inbox pending summary returns oldest 10 with `truncated`; check-in returns up to 50 assigned / 20 available tasks.

Storage, retention, backup:

- SQLite DB, WAL, and SHM live in `FIXERBOARD_DATA_DIR` (default `./.fixerboard`); the generated admin token file is `admin-token` in the same directory. Back up the whole data directory; for a consistent online copy use SQLite's backup tooling or stop the server before copying (`-wal`/`-shm` must stay with the DB for a raw copy).
- **No automatic backup, replication, pruning, or encryption exists.** Mail, task history, progress notes, events, and **all acknowledged file content snapshots** are stored in plaintext in SQLite. Snapshots and idempotency rows grow without bound. Old snapshots are never pruned automatically; deleting the data directory deletes the board. Protect the data directory as sensitive (mode 0700 is created if missing, but existing directory permissions are not tightened).
- Context baselines are per agent, not per model session. A fresh model session reusing an agent token should call `context_read` with `forceFull: true`; otherwise an unchanged file returns no content by design. `forceFull` ack creates a new version (same hash possible), so aggressive repeated forced acks grow snapshot count.
- Context diff size is bounded by file cap; responses may be several hundred KiB. MCP stdio default buffer in the official SDK client is 10 MB; other harnesses may have lower message limits.
- Context snapshot recovery: missing/corrupt snapshot falls back to full content; there is no integrity checksum/replay for SQLite corruption itself. WAL + synchronous NORMAL can lose the most recent commits on OS crash/power loss (consistent but not durable to the last transaction under catastrophic failure). Use synchronous FULL/a backup strategy if that matters.

Known functional gaps / honest notes:

- **MCP cannot wake a dormant LLM.** Piggybacked inbox + agent/harness-driven `check_in` are the real mechanisms. No background daemon, push notifications, or automatic model wake-up. Optional hook/poll runner must be installed by the user in their harness.
- **No TLS.** Default bind is loopback; remote binding requires `FIXERBOARD_ALLOW_REMOTE=1` and should sit behind TLS reverse proxy/firewall. Bearer tokens and session cookies are high-value; `Secure` is added to cookies only when HTTPS/`X-Forwarded-Proto: https` is seen, so use a TLS reverse proxy for remote access. Avoid logging proxies/URLs (tokens are headers/cookies, not URLs).
- **No CORS support.** Browser UI is same-origin only; third-party browser origins cannot call the API. Non-browser clients can.
- **No multi-tenant/board separation.** One board per data directory. Admin has broad oversight of tasks/mail/state. No per-task private agents.
- **No agent deletion/disable, no message deletion/editing, no task reopen from terminal, no reparenting.** Agent tokens can only be rotated. Tasks in `review`/terminal cannot be cancelled/deleted by agents; admin can cancel nonterminal. No unread-by-read tracking (unread = unacked).
- **Human account limits:** no password change/reset or member delete endpoints/UI yet; rejection sets `disabled` (there is no un-reject/approve-later flow), and admins cannot disable an already-active member. The first admin can be created from the browser only on a local loopback deployment while no admin exists; remote setups use `bootstrap-admin` CLI, and losing the admin password still requires local database intervention. Pending/disabled sessions are rejected on every request. Invite codes expire after 7 days and are single-use. Regular members cannot claim leases or change task status/progress, by design (agents do leased work; admins approve).
- **Offclock is intentionally small:** one active briefing per board (not per admin), stored in `settings`; ended briefings are not archived (the end response is final), and no "time saved" metric is calculated or implied. New-submission classification uses the exact event cursor; current review/blocked lists reflect live task state including pre-existing items.
- **Admin is not an agent:** admin cannot claim tasks or be a mail recipient, so agents cannot address mail to "admin"; admin can send to agents and view all threads. Admin has no inbox (`box=inbox` on admin returns 400; UI uses all mail). Admin can post progress notes and reopen/cancel.
- **Claim ignores dependency readiness.** Agents can claim a task with unfinished dependencies; `completionReady`/`dependenciesReady` are computed metadata. Completion is blocked, not claiming. This is deliberate (parent goals may need splitting after claim) and must be respected by agent scheduling.
- **Browser agent lease token is memory-only.** As described above, reload loses it. MCP workers must also keep `lease.token` in their context; there is no "list my lease tokens" recovery endpoint by design (re-claim after release/expiry or admin release).
- **Idempotency:** only create task and send message support keys; other POSTs are naturally idempotent or single-resource (claim is atomic; ack is idempotent; renew repeated extends lease). Without a key, retried creates/sends can duplicate. Idempotency records never expire.
- **Events:** cursor is global; changing `taskId` filter with an old cursor may skip events. Invisible private events advance the cursor past gaps, which is intentional to prevent polling loops.
- **MCP validation errors:** SDK/zod argument validation happens before handlers, so protocol error responses for malformed arguments do not carry the inbox; executed tool results always do. The bridge uses an in-memory cursor cache only.
- **Node `node:sqlite` is experimental** in Node 24 and prints a warning; no ORM/migration layer exists. One board per DB; multiple server processes on the same local SQLite file are supported via WAL/busy timeout but not tested under heavy cross-process load or network filesystems.
- **Frontend scope:** no WebSocket/push, no message pagination UI, no visual drag-and-drop, no inline styles/scripts (CSP), no rich text/markdown rendering (plain text preserved with whitespace), no email-to-admin. The board UI consumes offset pages up to 100,500 tasks (server offset cap 100,000 × limit 500) and then stops; larger sets need API/MCP filters and a future paginated UI. Fetching/rendering thousands of cards in the browser is not optimized (every open table/column renders all fetched tasks).
- **Context safety is path/name based**, not content DLP; workspace root must be curated. Symlink/FS TOCTOU is outside the JS sandbox boundary. Data directory and secrets naming rules are documented in section 6; if a secret lives in an ordinary file, context sync can read it.
- **No demo seed data or seed script.** Tests create temporary fixtures only.
