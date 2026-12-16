# Reference Projects and Borrowed Patterns

Stars below were checked on **2026-12-14** via the public GitHub API (`stargazers_count`, read directly from each repository's API response), as recorded in the planning research for this repo. They are a snapshot and will drift. Only the eight named candidates in that research pass were reviewed; this is **not** a globally exhaustive star ranking. Third-party trackers differed slightly on the same day (e.g., CrewAI ±23, LangGraph ±113); the API values here are authoritative for that check.

These are **design references only**. No code, assets, or dependencies were copied from these projects; Fixerboard is implemented from scratch with Node 24, `node:sqlite`, `@modelcontextprotocol/sdk`, `zod`, and `diff`.

| Repository | Stars (2026-12-14) | License / status | Borrowed pattern |
| --- | --- | --- | --- |
| [OpenHands/OpenHands](https://github.com/OpenHands/OpenHands) | 95,547 | MIT, active | Server/SDK/CLI boundary for agent runtimes; event-driven workflows from external systems. Fixerboard borrows only the layered server + SDK/MCP + UI shape, not the agent runtime or sandbox. |
| [microsoft/autogen](https://github.com/microsoft/autogen) | 62,002 | CC-BY-4.0, **archived** | Cautionary only. Conversational multi-agent patterns are a negative lesson on coupling coordination to chat runtime lifetimes; no code or architecture dependency. |
| [crewAIInc/crewAI](https://github.com/crewAIInc/crewAI) | 61,871 | MIT | Role/task decomposition (agent role → task → crew/process) maps onto goals → subtasks → claims and agent roles. CrewAI is a Python framework, not a durable board/mail/context server. |
| [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) | 46,321 | MIT | Checkpointed, resumable state and explicit interrupts; informed versioned task snapshots, context baselines, human review gates, and lease/expiry recovery. No graph runtime dependency. |
| [gastownhall/beads](https://github.com/gastownhall/beads) | 29,638 | MIT | Closest task-graph analogue: hash-style IDs, atomic claim (`update --claim`), ready-work semantics, hierarchical epics → tasks → subtasks, dependency graph, HTTP serve/connect thin-client model, and workflow priming. Repo now lives under `gastownhall` (README badges may still mention the former owner). Fixerboard uses UUID-based stable IDs and SQLite instead of Dolt; its claim endpoint is atomic with fencing tokens, while ready metadata is advisory and completion is gated. |
| [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) | 28,993 | Apache-2.0, **sunsetting** | Kanban + per-agent workspace + diff-review UX and self-hosting host guards. Fixerboard borrows the responsive board, task detail, setup guidance, and diff display ideas; it does not embed agent workspaces or terminals. Verify shutdown status before treating it as a living reference. |
| [eyaltoledano/claude-task-master](https://github.com/eyaltoledano/claude-task-master) | 28,622 | MIT + Commons Clause (do not copy/sell as service) | PRD → tasks with dependencies, `next` selection, MCP + CLI + skill distribution, and selective tool loading to control token budget. Fixerboard borrows the MCP/skill setup flow and task breakdown; it has no PRD parser and currently exposes a single full tool set (no tool tiers). |
| [Dicklesworthstone/mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail) | 2,251 | **Deprecated/superseded** (successor `mcp_agent_mail_rust`, ~314 stars at check time) | Closest mail analogue: identities, inbox/outbox, searchable threads, SQLite persistence, task-id thread convention, advisory file leases, human overseer. Fixerboard borrows addressed durable mail + threads/task refs + explicit ack + per-claim lease fencing, but adds the piggybacked pending inbox and explicit `check_in` / bounded long-poll because dormant-LLM delivery is the gap none of these projects solved. No copying from the unmaintained Python repo. |

## What was actually borrowed

- **Durable server boundary** (OpenHands): keep orchestration in a REST server with a thin client, so multiple agents and harnesses share one source of truth.
- **Task graph + atomic claims** (beads): hierarchical IDs, dependency edges, cycle rejection, atomic claim in a transaction, ready/blocked metadata, actor/admin ownership. Fixerboard extends claim with per-claim fencing tokens/generation and requires children/dependencies to be finished before review or done.
- **Checkpoint/version semantics** (LangGraph): durable state, human-in-the-loop interrupts (`review`), and versioned context snapshots so agents resume safely after turnover.
- **Mail semantics** (mcp_agent_mail): durable addressed messages, threads, task references, and explicit acknowledgement instead of implicit read receipts. Fixerboard makes the delivery boundary explicit: pending inbox summary on every agent tool/API response plus a cursor-based `check_in` with a bounded long-poll, while stating plainly that MCP cannot wake a dormant LLM.
- **Role/task decomposition** (CrewAI) and **bidirectional planning→tasks** (Taskmaster): goals, subtasks, assignees, dependency ordering, and skill-based onboarding.
- **Board UX + diff review** (Vibe Kanban), **MCP + skill distribution** (Taskmaster): browser task board with setup panel, one-time MCP config copy, and a safe skill installer.

## Deliberate departures / non-goals

- No sandboxed agent runtime, terminal, repository checkout, or arbitrary command execution. Fixerboard is a task/mail/context coordination board.
- No Dolt/CRDT/version-control backend; SQLite WAL is the storage layer.
- No full-text search index, Git-backed mail archive, or multi-tenant server.
- No copying from AutoGen (archived, CC-BY-4.0), Vibe Kanban (sunsetting), mcp_agent_mail (deprecated), or Taskmaster (Commons Clause) — patterns only.
- The research found no existing candidate documenting delivery-at-tool-boundaries or a first-class hash/diff acknowledged-context protocol; those parts of Fixerboard are original design choices, not copied features. They are tested in `tests/domain.test.ts`, `tests/context.test.ts`, `tests/api.test.ts`, and `tests/mcp.test.ts`.

## Source links

- <https://api.github.com/repos/OpenHands/OpenHands>
- <https://api.github.com/repos/microsoft/autogen>
- <https://api.github.com/repos/crewAIInc/crewAI>
- <https://api.github.com/repos/langchain-ai/langgraph>
- <https://api.github.com/repos/gastownhall/beads>
- <https://api.github.com/repos/BloopAI/vibe-kanban>
- <https://api.github.com/repos/eyaltoledano/claude-task-master>
- <https://api.github.com/repos/Dicklesworthstone/mcp_agent_mail>
- <https://github.com/gastownhall/beads>
- <https://github.com/BloopAI/vibe-kanban>
- <https://github.com/eyaltoledano/claude-task-master>
- <https://github.com/Dicklesworthstone/mcp_agent_mail>
- <https://github.com/Dicklesworthstone/mcp_agent_mail_rust>
