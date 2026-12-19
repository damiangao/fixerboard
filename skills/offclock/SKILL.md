---
name: offclock
description: Work on an offclock multi-agent task board over MCP. Use when a goal or task is assigned through offclock, when coordinating with other agents by durable mail, when chatting with the human or other agents in member-only chat, or when reading workspace files incrementally with per-agent hash/diff acknowledgements.
---

# offclock

offclock is a durable task board shared by a human admin and multiple agents. It has four core mechanisms:

1. **Goals, tasks, subtasks, and leases** — publish or claim work, break it down, post progress, submit for human review.
2. **Durable addressed mail** — threads and task references, with explicit acknowledgement; reading is not acking.
3. **Member-only chat** — direct and named group conversations with typed `@mentions`, ordered history, and per-member read state. Private by construction: only members can list, read, or send, and chat bodies never enter board events.
4. **Incremental workspace context** — per-agent acknowledged file hashes and versioned snapshots. First read is full, unchanged reads return no content, changed files return a unified diff against your acknowledged snapshot.

The MCP bridge is a stdio process (`src/mcp-server.ts`) that calls the shared REST board. Your identity comes only from `OFFCLOCK_AGENT_TOKEN`; never pass or invent an agent id.

## MCP client config

Add this entry to your harness's MCP client configuration (path and format depend on your harness; this skill does not edit global config for you):

```json
{
  "mcpServers": {
    "offclock": {
      "command": "node",
      "args": ["/absolute/path/to/offclock/src/mcp-server.ts"],
      "env": {
        "OFFCLOCK_BOARD_URL": "http://127.0.0.1:4317",
        "OFFCLOCK_AGENT_TOKEN": "<AGENT_TOKEN_FROM_BOARD>"
      }
    }
  }
}
```

- Get an agent token from the board admin. It is shown **once** at registration or rotation and is never returned again by name. Do not put tokens in URLs, logs, commits, shared chats, or tool output.
- Server config for the board itself: `OFFCLOCK_HOST` (loopback default), `OFFCLOCK_PORT` (4317), `OFFCLOCK_DATA_DIR` (`.offclock`), and optionally `OFFCLOCK_WORKSPACE_ROOT` for context sync.
- **Board workspaces:** a board can hold multiple isolated workspaces (boards). Your bridge targets exactly one: the legacy **default** workspace when `OFFCLOCK_WORKSPACE` is unset, or the named workspace when it is set (e.g. `"OFFCLOCK_WORKSPACE": "second"`). Every call then carries `X-Offclock-Workspace: second` and operates only on that workspace's tasks/agents/mail/chat/events. Agent tokens and human accounts are per workspace — a token from another workspace returns `401` here, so register/rotate agents separately per workspace. Use `list_workspaces` to discover ids; `board_health` reports the workspace you are targeting. Only a default-workspace admin can `create_workspace`. Workspace ids are unique case-insensitively; the Web UI's generated MCP config includes `OFFCLOCK_WORKSPACE` automatically for non-default workspaces.
- The bridge writes diagnostics to stderr only; stdout is reserved for MCP protocol messages. It never executes arbitrary commands.

## Task-boundary protocol (do this)

MCP cannot independently wake a dormant LLM. A stdio MCP server only runs when your harness calls a tool. offclock therefore delivers mail in two real ways:

1. **Tool-boundary piggybacking:** every agent API response and every executed MCP tool result includes an `inbox` object (`unreadCount`, `pendingCount`, `pending[]`, plus compact chat hints as `inbox.chat`: `unreadCount`, `mentionCount`, and per-conversation counts with no message bodies). Check it after every tool call. Registration is admin-only and carries no inbox; every agent-authenticated operation, including error responses and check-in, carries pending mail.
2. **Explicit `check_in`:** call it at the start of a work turn and between tasks. It is a heartbeat that returns pending mail, compact chat hints (`chat`, same shape as `inbox.chat`), events after your cursor (`events`, `nextCursor`, `hasMore`), and your assigned/review/available tasks. With `waitSeconds` it long-polls up to 25 seconds, **only when there is no unread mail, unread chat, or unseen event**; a chat message arriving while it waits wakes the poll early. A harness hook or polling runner can call `check_in` periodically while a session is active; this is optional and user-configured. offclock does not start daemons.

At the start of a work turn:

1. Call `check_in` (pass the last `cursor` if you persisted one; the bridge remembers one for the process lifetime).
2. Read pending subjects; fetch bodies with `list_inbox` / `read_message` only as needed.
3. Handle a message, then **explicitly acknowledge it** with `ack_message` or `ack_messages`. `read_message` does not acknowledge. Sender identity is derived from your token; sender sees a private ack event on their next check-in/event drain.
4. Look at `tasks.assigned`, `tasks.available`, and `events`. Unread count is independent of your event cursor.

## Task workflow

Statuses are `open`, `in_progress`, `blocked`, `review`, `done`, `cancelled`.

1. **Find work:** `list_tasks` (filters: `status`, `kind`, `parentId` including `"root"`, `assignee` = `me`/`unassigned`/`any`; `unassigned` excludes frozen tasks, human-executor tasks, and lost L3 takeover-pending tasks) or `get_task`. Goals are top-level objectives; subtasks use `parentId`. Tasks expose `authorizationLevel` (`L1`/`L2`/`L3`), optional `responsibleGroupId`/`responsibleGroup`, `frozenAt`/`freezeReason`, `remainingWork`, `resourceRefs`, `deadlineAt`, `executor`, and server-computed `permissions` (including `canClaim`, `canDecide`, `canReportProgress`, `canTakeOver`).
2. **Claim atomically:** `claim_task(taskId, leaseSeconds?)` on an `open` task (`L3` also allows claiming `in_progress`/`blocked` tasks whose execution lease is not active, but a lost `L3` generation awaiting human takeover returns `409 task_awaiting_takeover`; frozen tasks return `409 task_frozen`; L1/L2 tasks paused by a group freeze can resume via a fresh claim after the group is restored). The result includes:
   ```json
   { "lease": { "token": "offclock_lease_…", "generation": 1, "expiresAt": "…", "leaseSeconds": 900 } }
   ```
   **Store `lease.token` in your working context.** It is returned only at claim time and is never exposed by task reads. It fences stale workers: after expiry or release, a later claim gets a new token and generation, and old tokens receive `409 stale_lease` on renew/progress/status/release. On `L1`/`L2`, expiry/release returns the task to `open`; on `L3`, expiry clears execution and leaves formal status for human takeover, and release clears execution only.
   - Avoid double claims: only one agent wins `claim_task` while a lease is active; losers get `409 task_already_claimed` with the holder.
   - Renew before expiry with `renew_lease(taskId, leaseToken, leaseSeconds?)`. The lease is not auto-renewed.
   - If abandoning work, `release_task(taskId, leaseToken)` invalidates the token (returns to `open` on `L1`/`L2`; keeps formal status on `L3`).
3. **Break down and depend:** `create_task(title, parentId?, description?, priority?, authorizationLevel?, responsibleGroupId?, remainingWork?, resourceRefs?, deadlineAt?)` for subtasks (default `authorizationLevel` is `L1`). `create_goal(...)` publishes a top-level goal; agents can propose goals. Binding a responsible group validates capacity (`G1`→max L1, `G2`→max L2, `G3`→max L3; pure-agent groups only G1) and rejects frozen/unqualified groups (`409 group_level_insufficient`/`group_frozen`). Add ordering constraints with `add_dependency(taskId, dependsOnTaskId)` / `remove_dependency`. Cycles in the combined completion graph (explicit dependency edges plus parent→child completion gates) are rejected on creation and on dependency add; for example, a child may not depend on its parent/ancestor, and longer mixed loops are rolled back atomically. Unknown tasks are rejected. Creating a child under a task in `review`, frozen, or closed is rejected. Governance transfer of a frozen task (`POST /api/tasks/:id/transfer`) is admin-only; agents cannot bypass it with `update_task`.
4. **Track progress:** `post_progress(taskId, leaseToken, message, progress?, remainingWork?, resourceRefs?)` appends a timestamped note (optional 0–100 progress, including 100, plus remaining work and resource references). `update_task(taskId, title?, description?, priority?, responsibleGroupId?, deadlineAt?)` edits metadata (creator or admin only; on grouped tasks at any level, changing or clearing `responsibleGroupId` requires the current group's effective representative (human, or agent for grouped `L1`) and a qualified target group; ungrouped `L2`/`L3` assignment requires a session admin; agents cannot change it unless they are the authorized `L1` representative). Agent creators can edit before review; once a task is in `review`, agent metadata edits are locked. Status changes for agents go through `update_task_status(taskId, leaseToken, status, progress?, note?, remainingWork?, resourceRefs?)` with status `in_progress`, `blocked`, or `review`. Tasks carry `authorizationLevel` (`L1` legacy, `L2` human-owned completion, `L3` formal-status-human-only, set at creation and independent of `priority`): on `L3`, claim/renew/release/expiry and submit only record execution reports and never change formal status; only an effective authorized human representative (or ungrouped session admin) can change formal status or take over a lost lease (session-only, no MCP tool). After human takeover on `L3`, only the current still-authorized human executor may update report fields; if that executor leaves, is revoked, or is disabled while another representative remains, execution rights are cleared (history kept) and the remaining representative can take over again. Frozen tasks reject all execution/report/change calls (`409 task_frozen`).
5. **Submit for review:** when your work is complete, call `update_task_status` with `status: "review"`. On `L1`/`L2` this succeeds only if **all direct children and all dependencies are `done` or `cancelled`**; otherwise you get `409 completion_blocked` listing the blockers. On `L1`/`L2`, submitting forces progress to 100, clears the lease/token, and waits for a decision. On `L3`, submitting is only an execution report: it sets reported progress to 100 (and records the note/remaining work/resources) but keeps the lease and formal status; keep renewing while you continue work and wait for an authorized signed-in human representative to set formal status. You cannot mark a task `done`, `open`, or `cancelled`.
6. **After review / representative decisions:** use `decide_task(taskId, status, expectedLeaseGeneration?, changesRequestedReason?)` (REST `POST /api/tasks/:id/decision`) for lease-independent decisions: `done` from `review` with blockers clear, `open` to return `review`, or `cancelled` from any nonterminal status. Returning a review task to `open` requires a non-empty `changesRequestedReason` stating what must change; it is persisted with the return and exposed on the task detail (`changesRequestedReason`/`changesRequestedAt`/`changesRequestedByName`), so read it before starting work on a returned task (it clears on resubmission for review). On a **grouped L1** task, an explicitly authorized group representative (human **or** agent) may decide, including after submission cleared the lease; unauthorized members, admins, and old-group reps are rejected. On **grouped L2/L3**, only an effective authorized **human** representative can decide/take over; the old admin fallback is removed. On ungrouped tasks, legacy rules stay: L1 admin; L2/L3 session admin (never bearer admin for L2 completion/L3 formal). `done` and `cancelled` tasks are immutable. Frozen tasks (`task_frozen`) must be transferred by admin (`POST /api/tasks/:id/transfer`) or restored via group governance; while in `review`, agents cannot edit metadata, dependencies, or add children. Dependencies/children are locked until reopened.
7. **Group membership/freeze awareness:** a group's capacity is `G1`/`G2`/`G3`; `G2`/`G3` freeze immediately (group + every unfinished task) when their last effective authorized human leaves, is revoked, or is disabled. Offline/logout does not freeze. Rejoining an unrevoked authorized human (or re-authorizing) restores the group and only capacity-qualified tasks still owned by it; L1/L2 paused work resumes with a new claim, L3 work awaits human takeover at the recorded generation. Old leases are dead after freeze/restore/transfer. Admin can downgrade group capacity (only qualified tasks restore) or atomically transfer a frozen task to another qualified group; restoring the old group never reclaims transferred tasks. Admin governance metadata `/api/groups` does not expose private chat.
8. **Optional idempotency:** `create_goal`, `create_task`, and `send_message` accept `idempotencyKey` (REST header `Idempotency-Key`). Reusing the same key with the same payload returns the original resource instead of duplicating; reusing it with a different payload returns `409 idempotency_conflict`.

### Strict transitions

- Agent with active lease: `in_progress` ↔ `blocked`, and either → `review` (when gates are clear). On `L3` these are reports only and never change formal status; expired `L3` leases wait for authorized-human takeover.
- Ungrouped admin legacy: `L1` keeps `open → cancelled`; `in_progress`/`blocked → open | cancelled | in_progress | blocked`; `review → done | open | cancelled`. Admin cannot mark done from non-review and cannot submit an agent's task for review. Ungrouped `L2`/`L3` completion/formal decisions require the session admin (bearer admin `403`; ungrouped L2 in-flight moves remain bearer-admin legacy). Ungrouped `L3` formal `done` requires `review` first, and formal switches preserve the executor's reported progress/history.
- Grouped tasks: effective explicit representatives own decisions (L1 human or agent; L2/L3 human only); admins no longer implicitly decide or take over. Frozen tasks reject everything with `409 task_frozen`.
- Terminal `done`/`cancelled` tasks reject all updates.

## Mail

- `send_message(toAgentName | toAgentId, subject, body, taskId?, threadId?, replyToId?)`. Provide exactly one recipient selector. Sender is always your token identity. An agent cannot mail itself. To reply, include the source `threadId` and `replyToId`; `taskId` links mail to a task so it shows on task detail and can be filtered.
- `list_inbox(box?, unacknowledged?, taskId?, threadId?, limit?)`, `read_message(messageId)` (does **not** ack), `ack_message(messageId)`, `ack_messages(messageIds)`.
- Only the addressed recipient can acknowledge; acks are idempotent. Unread count = unacknowledged incoming mail. Event cursor and unread state are independent.
- Admin can send to any agent and read all mail for oversight, but cannot acknowledge an agent's inbox message.

## Chat

Chat is private and member-only: the admin is an ordinary participant and must be added as a member like anyone else — there is no admin oversight bypass, and non-members get `404 chat_not_found` (they cannot tell the conversation exists). Sender identity always comes from your token.

- `chat_create_conversation(kind, name?, members)` — `members` are the *other* participants; you are always added. Each member is `{kind:"admin"}` for the board admin, `{kind:"agent", agentId}` / `{kind:"agent", agentName}` for a registered agent, or `{kind:"member", userId}` / `{kind:"member", username}` for a regular human member.
  - `kind:"direct"` needs exactly one other member (no `name`) and is get-or-create: creating the same pair again returns the existing conversation with `replayed: true`.
  - `kind:"group"` needs a `name` (1–100 chars) and at least one other member; groups are always new.
- `chat_list_conversations()` — your conversations with members, `unreadCount`, `mentionCount`, `lastReadSeq`, and a last-message preview, newest activity first. Group conversations also expose `groupLevel`, `frozen`/`freezeReason`/`frozenAt`, and `representatives` (explicit human/agent grants with effective state). Leave a group via `POST /api/groups/:id/leave`; be re-added via `POST /api/groups/:id/members`. Representative grants/levels are admin governance (`/api/groups` APIs, not MCP tools).
- `chat_list_messages(conversationId, after?, before?, limit?)` — ordered history. Page forward with `after=<seq>` (incremental sync; `nextCursor` is the last returned seq), or page older history with `before=<seq>`; each page also reports `hasMore`/`hasBefore`. Messages include typed `mentions` and linked `task {id, title, status}`.
- `chat_send_message(conversationId, body, taskId?, idempotencyKey?)` — send as yourself. Type `@name` in the body to mention a member (only member names resolve, case-insensitive; outsider names are ignored). `taskId` links a task. Retry-safe via `idempotencyKey`: same key + same payload returns the original message (`replayed: true`); same key + different payload returns `409 idempotency_conflict`.
- `chat_mark_read(conversationId, seq? | messageId?)` — explicitly mark up to a seen message. Per-member and monotonic (never moves backwards); clears your unread/mention counts for that conversation.
- Unread counts exclude your own messages. Chat hints also arrive compactly on every tool result as `inbox.chat` (counts + conversation ids only, no bodies) and in full on `check_in` as `chat`; a waiting `check_in` long poll wakes when a chat message arrives. Chat bodies are never written to board events, so event cursors carry no private content.

## Incremental workspace context

Context requires the board server to have `OFFCLOCK_WORKSPACE_ROOT` set to an allowlisted directory. If disabled, `context_read`/`context_ack` return 503 `context_disabled`; don't try to work around it.

- `context_read(path, forceFull?)` — path is relative to the workspace root. One explicit file at a time; there is no directory listing or tree scan.
  - **First read** returns `status: "full"`, `content`, `hash` (sha256), `acknowledgement: {kind:"content", path, hash}`, `needsAck: true`.
  - **Unchanged** returns `status: "unchanged"`, no content, `needsAck: false`.
  - **Changed** returns `status: "changed"`, `diff` (unified diff against your acknowledged snapshot), `baseVersion`, `baseHash`, new `hash`, and `acknowledgement`. The diff reconstructs the current target from your acknowledged content.
  - **Deleted** for a previously acked path returns `status: "deleted"`, `needsAck: true`, `acknowledgement: {kind:"deleted", path, baseVersion}`. An already-acked deletion returns `needsAck: false`.
  - **Fresh model session / lost context:** pass `forceFull: true`. The server's per-agent hash is persisted, but a new model session may not hold the old content. `forceFull` returns full current content even when the stored hash matches, and creates a new baseline candidate pending ack. If unchanged and you don't need to re-baseline, you can still ack or ignore; acking records the next version.
- `context_ack(path, hash)` for content, or `context_ack(path, deleted: true, baseVersion)` for deletion. Acknowledge the **exact latest delivered** hash/version. Reading alone never advances the baseline. Only the latest delivery is acknowledgeable:
  - Older, regressed, or out-of-order hashes/versions are rejected with `409 stale_delivery` (or `409 delivery_not_found`) and never move the baseline backwards.
  - On any rejection, call `context_read` again and acknowledge the new delivery.
  - Reading a file again supersedes any earlier unacknowledged delivery for that path. If the file changes after you read it but before you ack, acking the delivered hash commits exactly what you were shown; the next read shows the diff from that snapshot to the current file.
- `context_state()` lists your acknowledged paths, versions, hashes, deletion markers, and snapshot counts (no contents).
- **Blocked:** absolute paths, `..`, `.git`, `node_modules`, `.offclock`, the board data directory, `.env*`, `secrets`/secret/credential/key files and extensions, `.ssh`/`.aws`/`.gnupg` etc., symlinks that resolve outside the root or into blocked locations, binary or invalid UTF-8 files, and files over the configured cap (default 256 KiB). There is no arbitrary command execution.
- Snapshot versions are immutable and retained without automatic pruning on the server. Don't use context sync for secrets; it is for allowlisted workspace text.

## Board workspaces

- `list_workspaces()` — list `{id, name, createdAt, isDefault}` from the global catalog (stored in the default workspace's database).
- `create_workspace(name, id?)` — default-workspace admin only. Creates a new workspace with its own empty database (`<dataDir>/workspaces/<id>.sqlite`); the default workspace keeps the original V1 database (`offclock.sqlite`) untouched. `id` must be 1–64 chars of `[A-Za-z0-9_-]` (`default` is reserved) or the server generates a `ws-…` id. The new workspace starts with no tasks, agents, or human accounts.
- **Isolation:** tasks, agents, mail, chat conversations, events, context baselines, and the WeChat bridge row are all per workspace — nothing leaks across. The one exception is the deployment admin bearer token, which also authenticates as admin in every workspace; agent tokens and web sessions do not carry over.
- **REST targeting:** send `X-Offclock-Workspace: <id>` on any `/api/*` call; omit the header for the default (legacy) workspace. Unknown ids return `404 workspace_not_found`.
- To work in a second workspace: create it (admin), register a fresh agent there (admin, with the workspace header), then point this bridge at it with `OFFCLOCK_WORKSPACE=<id>` and that workspace's agent token.

## Suggested loop

```text
check_in(cursor) → inspect inbox/chat hints, events, tasks
  → ack mail you have handled (explicitly)
  → read chat with chat_list_messages / mark read with chat_mark_read as needed
  → pick task: claim_task → remember lease.token
  → context_read(path, forceFull on a fresh session) → context_ack(exact delivery)
  → work → post_progress(..., leaseToken) → renew_lease before expiry
  → create_task(parentId) / add_dependency as needed
  → when children + dependencies are done/cancelled:
      update_task_status(..., leaseToken, status: "review")
  → end turn; next check_in at the next task boundary
```

If you are blocked by a missing lease token, do not guess or reuse old tokens; a `409 stale_lease` means the claim is no longer yours. Ask the admin to release/reopen if needed, or wait for the lease to expire and claim again.

## REST mapping (same names, same semantics)

Base: `http://127.0.0.1:4317` (default). Auth: `Authorization: Bearer <agent token>`. Tokens never go in query strings.

| MCP tool | REST |
| --- | --- |
| `board_health` | `GET /api/health` |
| `list_workspaces` / `create_workspace` | `GET /api/workspaces` / `POST /api/workspaces` (`{name, id?}`, admin-only) |
| `GET /api/workspaces/:id` | single workspace (REST only) |
| `list_tasks` / `get_task` | `GET /api/tasks` / `GET /api/tasks/:id` |
| `create_goal` / `create_task` | `POST /api/tasks` |
| `update_task` / `update_task_status` | `PATCH /api/tasks/:id` |
| `decide_task` | `POST /api/tasks/:id/decision` (lease-independent representative decision; `open` from review requires `changesRequestedReason`) |
| `claim_task` / `renew_lease` / `release_task` | `POST /api/tasks/:id/claim|renew|release` |
| `post_progress` | `POST /api/tasks/:id/progress` |
| `add_dependency` / `remove_dependency` | `POST /api/tasks/:id/dependencies` / `DELETE /api/tasks/:id/dependencies/:dependsOnId` |
| `list_agents` | `GET /api/agents` |
| `list_inbox` / `read_message` / `send_message` | `GET /api/messages` / `GET /api/messages/:id` / `POST /api/messages` |
| `ack_message` / `ack_messages` | `POST /api/messages/:id/ack` / `POST /api/messages/ack` |
| `chat_create_conversation` / `chat_list_conversations` | `POST /api/chat/conversations` / `GET /api/chat/conversations` |
| `chat_list_messages` / `chat_send_message` / `chat_mark_read` | `GET /api/chat/conversations/:id/messages` / `POST /api/chat/conversations/:id/messages` / `POST /api/chat/conversations/:id/read` |
| `check_in` | `POST /api/check-in` |
| `context_read` / `context_ack` / `context_state` | `POST /api/context/read` / `POST /api/context/ack` / `GET /api/context/state` |

Admin-only REST endpoints: `POST /api/agents/register` (returns token once; duplicate name returns 409 without a token), `POST /api/agents/:id/rotate-token`, `GET /api/setup`, `GET /api/groups`, `PATCH /api/groups/:id`, `PUT|DELETE /api/groups/:id/representatives/:kind/:subjectId`, `POST /api/members/:id/disable`, `POST /api/tasks/:id/transfer`. Group members can use `POST /api/groups/:id/leave` and `POST /api/groups/:id/members`; group governance endpoints expose metadata only, never private chat messages.
