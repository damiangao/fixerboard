import { timingSafeEqualString, canonicalJson, iso, isRecord, newId, randomToken, sha256Hex, sleep } from './util.ts';
import type { Dict } from './util.ts';
import { BoardStore } from './store.ts';
import { ADMIN_TOKEN_HASH_KEY } from './auth.ts';
import { HttpError, conflict, forbidden, notFound, validationError } from './errors.ts';
import type { ChatDigest } from './chat.ts';
import {
  LONG_POLL_MAX_SECONDS,
  MAX_LEASE_SECONDS,
  MIN_LEASE_SECONDS,
  DEFAULT_LEASE_SECONDS,
} from './config.ts';

export const TASK_STATUSES = ['open', 'in_progress', 'blocked', 'review', 'done', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_KINDS = ['goal', 'task'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const PRIORITIES = ['low', 'normal', 'high'] as const;
export type Priority = (typeof PRIORITIES)[number];
const TERMINAL_STATUSES = new Set<TaskStatus>(['done', 'cancelled']);
const AGENT_STATUS_TARGETS = new Set<TaskStatus>(['in_progress', 'blocked', 'review']);
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RESERVED_AGENT_NAMES = new Set(['admin']);
const THREAD_PATTERN = /^[A-Za-z0-9._:-]+$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]+$/;
const ONLINE_WINDOW_MS = 2 * 60 * 1000;

export interface AdminActor {
  kind: 'admin';
  id: 'admin';
  name: 'admin';
  role: 'admin';
}

export interface AgentActor {
  kind: 'agent';
  id: string;
  name: string;
  role: string;
}

export interface MemberActor {
  kind: 'member';
  id: string; // human account id (users.id)
  name: string;
  role: 'member';
  userId: string;
  actorId: string; // linked internal actor row id (agents.id)
}

export type Actor = AdminActor | AgentActor | MemberActor;

export type PublicActorKind = 'admin' | 'agent' | 'member' | 'system';

export interface PublicActorRef {
  kind: PublicActorKind;
  agentId: string | null;
  name: string;
  userId?: string;
}

export function adminActor(): AdminActor {
  return { kind: 'admin', id: 'admin', name: 'admin', role: 'admin' };
}

export function storedActorKind(actor: Actor): 'admin' | 'agent' {
  return actor.kind === 'admin' ? 'admin' : 'agent';
}

export function storedActorId(actor: Actor): string | null {
  if (actor.kind === 'admin') return null;
  return actor.kind === 'member' ? actor.actorId : actor.id;
}

export interface AgentRow {
  id: string;
  name: string;
  role: string;
  description: string;
  token_hash: string;
  created_at: string;
  token_rotated_at: string;
  last_seen_at: string | null;
}

export interface AgentPublic {
  id: string;
  name: string;
  role: string;
  description: string;
  createdAt: string;
  tokenRotatedAt: string;
  lastSeenAt: string | null;
  online: boolean;
}

export interface TaskRow {
  id: string;
  kind: TaskKind;
  title: string;
  description: string;
  status: TaskStatus;
  priority: Priority;
  progress: number;
  parent_id: string | null;
  created_by_kind: 'admin' | 'agent';
  created_by_agent_id: string | null;
  created_by_name: string;
  assignee_agent_id: string | null;
  assignee_name: string | null;
  assignee_role: string | null;
  claimed_at: string | null;
  lease_expires_at: number | null;
  lease_seconds: number | null;
  lease_token: string | null;
  lease_generation: number;
  created_at: string;
  updated_at: string;
  submitted_at: string | null;
  completed_at: string | null;
  completed_by_name: string | null;
}

export interface TaskBlocker {
  id: string;
  title: string;
  status: TaskStatus;
  kind: TaskKind;
}

export interface TaskSummary {
  id: string;
  kind: TaskKind;
  title: string;
  description: string;
  status: TaskStatus;
  priority: Priority;
  progress: number;
  parentId: string | null;
  createdBy: PublicActorRef;
  assignee: { id: string; name: string; role: string } | null;
  claimedAt: string | null;
  leaseExpiresAt: string | null;
  leaseSeconds: number | null;
  leaseGeneration: number;
  leaseActive: boolean;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  completedAt: string | null;
  completedByName: string | null;
  childCount: number;
  unfinishedChildrenCount: number;
  dependencyCount: number;
  unfinishedDependencyCount: number;
  dependenciesReady: boolean;
  completionReady: boolean;
}

export interface ProgressEntry {
  id: number;
  actor: PublicActorRef;
  message: string;
  progress: number | null;
  createdAt: string;
}

export interface MessagePublic {
  id: string;
  threadId: string;
  replyToId: string | null;
  taskId: string | null;
  from: PublicActorRef;
  to: { agentId: string; name: string };
  subject: string;
  body: string;
  createdAt: string;
  ackedAt: string | null;
  ackedBy: { agentId: string; name: string } | null;
  status: 'pending' | 'acked';
}

export interface TaskDetail extends TaskSummary {
  children: TaskSummary[];
  dependencies: TaskBlocker[];
  blockers: { children: TaskBlocker[]; dependencies: TaskBlocker[] };
  progressLog: ProgressEntry[];
  messages: MessagePublic[];
}

export interface EventPublic {
  id: number;
  type: string;
  actor: PublicActorRef;
  taskId: string | null;
  messageId: string | null;
  data: Dict;
  createdAt: string;
}

export interface EventsPage {
  events: EventPublic[];
  nextCursor: number;
  hasMore: boolean;
}

export interface InboxPendingItem {
  id: string;
  from: PublicActorRef;
  subject: string;
  threadId: string;
  taskId: string | null;
  createdAt: string;
}

export const EMPTY_CHAT_DIGEST: ChatDigest = { unreadCount: 0, mentionCount: 0, conversations: [] };

export interface InboxSummary {
  unreadCount: number;
  pendingCount: number;
  pending: InboxPendingItem[];
  truncated: boolean;
  chat: ChatDigest;
  generatedAt: string;
}

export interface LeaseInfo {
  token: string;
  generation: number;
  expiresAt: string;
  leaseSeconds: number;
}

export interface CheckInResult {
  agent: AgentPublic;
  inbox: InboxSummary;
  chat: ChatDigest;
  events: EventPublic[];
  nextCursor: number;
  hasMore: boolean;
  tasks: { assigned: TaskSummary[]; available: TaskSummary[] };
  waitedMs: number;
  serverTime: string;
}

interface EventRow {
  id: number;
  type: string;
  visibility: 'board' | 'private';
  actor_kind: 'admin' | 'agent' | 'system';
  actor_agent_id: string | null;
  actor_name: string;
  task_id: string | null;
  message_id: string | null;
  related_agent_id: string | null;
  data_json: string;
  created_at: string;
}

interface MessageRow {
  id: string;
  thread_id: string;
  reply_to_id: string | null;
  sender_kind: 'admin' | 'agent';
  sender_agent_id: string | null;
  sender_name: string;
  recipient_agent_id: string;
  recipient_name: string;
  subject: string;
  body: string;
  task_id: string | null;
  created_at: string;
  acked_at: string | null;
  acked_by_agent_id: string | null;
  acked_by_name: string | null;
}

interface ProgressRow {
  id: number;
  actor_kind: 'admin' | 'agent';
  actor_agent_id: string | null;
  actor_name: string;
  message: string;
  progress: number | null;
  created_at: string;
}

interface IdempotencyRow {
  request_hash: string;
  resource_id: string;
}

export interface BoardServiceOptions {
  now?: () => number;
  defaultLeaseSeconds?: number;
  chatSummary?: (agentId: string, now: number) => ChatDigest;
}

const TASK_SELECT = `
  SELECT t.*, a.name AS assignee_name, a.role AS assignee_role
  FROM tasks t
  LEFT JOIN agents a ON a.id = t.assignee_agent_id
`;

const MESSAGE_SELECT = `
  SELECT m.*, r.name AS recipient_name, a.name AS acked_by_name
  FROM messages m
  JOIN agents r ON r.id = m.recipient_agent_id
  LEFT JOIN agents a ON a.id = m.acked_by_agent_id
`;

export class BoardService {
  readonly store: BoardStore;
  private readonly now: () => number;
  private chatSummaryProvider: ((agentId: string, now: number) => ChatDigest) | null;
  readonly defaultLeaseSeconds: number;

  constructor(store: BoardStore, options: BoardServiceOptions = {}) {
    this.store = store;
    this.now = options.now ?? (() => Date.now());
    this.chatSummaryProvider = options.chatSummary ?? null;
    this.defaultLeaseSeconds = options.defaultLeaseSeconds ?? DEFAULT_LEASE_SECONDS;
  }

  setChatSummaryProvider(provider: (agentId: string, now: number) => ChatDigest): void {
    this.chatSummaryProvider = provider;
  }

  private chatDigest(agentId: string, now: number): ChatDigest {
    if (!this.chatSummaryProvider) return { ...EMPTY_CHAT_DIGEST, conversations: [] };
    try {
      return this.chatSummaryProvider(agentId, now);
    } catch {
      return { ...EMPTY_CHAT_DIGEST, conversations: [] };
    }
  }

  nowMs(): number {
    return this.now();
  }

  nowIso(): string {
    return iso(this.nowMs());
  }

  // -------------------------------------------------------------------------
  // Validation helpers
  // -------------------------------------------------------------------------

  private requiredString(value: unknown, field: string, maxLength: number): string {
    if (typeof value !== 'string') throw validationError(`${field} must be a string`);
    const trimmed = value.trim();
    if (trimmed.length === 0) throw validationError(`${field} must not be empty`);
    if (trimmed.length > maxLength) throw validationError(`${field} must be at most ${maxLength} characters`);
    return trimmed;
  }

  private optionalString(value: unknown, field: string, maxLength: number): string {
    if (value === undefined) return '';
    if (typeof value !== 'string') throw validationError(`${field} must be a string`);
    const trimmed = value.trim();
    if (trimmed.length > maxLength) throw validationError(`${field} must be at most ${maxLength} characters`);
    return trimmed;
  }

  private leaseSecondsValue(value: unknown, fallback: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_LEASE_SECONDS || value > MAX_LEASE_SECONDS) {
      throw validationError(`leaseSeconds must be an integer between ${MIN_LEASE_SECONDS} and ${MAX_LEASE_SECONDS}`);
    }
    return value;
  }

  private progressValue(value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
      throw validationError('progress must be an integer between 0 and 100');
    }
    return value;
  }

  private leaseTokenValue(value: unknown, required: boolean): string | undefined {
    if (value === undefined || value === null) {
      if (required) throw new HttpError(400, 'lease_token_required', 'leaseToken is required for agent lease-authorized updates');
      return undefined;
    }
    if (typeof value !== 'string' || value.length < 1 || value.length > 200) {
      throw validationError('leaseToken must be a non-empty string');
    }
    return value;
  }

  private normalizeIdempotencyKey(raw: unknown): string | null {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string') throw validationError('Idempotency-Key must be a string');
    const key = raw.trim();
    if (key.length < 1 || key.length > 128 || !IDEMPOTENCY_PATTERN.test(key)) {
      throw validationError('Idempotency-Key must be 1-128 characters of [A-Za-z0-9._:-]');
    }
    return key;
  }

  private assertAllowedKeys(input: Dict, allowed: string[]): void {
    const unknown = Object.keys(input).filter((key) => input[key] !== undefined && !allowed.includes(key));
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
  }

  private actorKey(actor: Actor): string {
    if (actor.kind === 'admin') return 'admin';
    return actor.kind === 'member' ? `member:${actor.id}` : `agent:${actor.id}`;
  }

  private requireAdmin(actor: Actor): asserts actor is AdminActor {
    if (actor.kind !== 'admin') throw forbidden('This operation requires the board admin');
  }

  private requireAgent(actor: Actor): asserts actor is AgentActor {
    if (actor.kind !== 'agent') throw forbidden('This operation requires an agent token');
  }

  private publicActorRef(kind: 'admin' | 'agent' | 'system', agentId: string | null, name: string): PublicActorRef {
    if (kind === 'agent' && agentId) {
      const human = this.store.getUserByActorAgentId(agentId);
      if (human) {
        return { kind: 'member', agentId: null, userId: human.id, name };
      }
    }
    return {
      kind,
      agentId: kind === 'agent' ? agentId : null,
      name,
    };
  }

  // -------------------------------------------------------------------------
  // Authentication and agents
  // -------------------------------------------------------------------------

  authenticate(token: string): Actor | null {
    if (!token) return null;
    const hash = sha256Hex(token);
    const storedAdminHash = this.store.getSetting(ADMIN_TOKEN_HASH_KEY);
    if (storedAdminHash && timingSafeEqualString(hash, storedAdminHash)) {
      return adminActor();
    }
    const agent = this.store.get<AgentRow>(
      `SELECT * FROM agents
       WHERE token_hash = ?
         AND NOT EXISTS (SELECT 1 FROM users u WHERE u.actor_agent_id = agents.id)`,
      hash,
    );
    if (agent) {
      return { kind: 'agent', id: agent.id, name: agent.name, role: agent.role };
    }
    return null;
  }

  private getAgentRow(agentId: string): AgentRow | undefined {
    return this.store.get<AgentRow>(
      `SELECT * FROM agents
       WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM users u WHERE u.actor_agent_id = agents.id)`,
      agentId,
    );
  }

  private toAgentPublic(row: AgentRow, now = this.nowMs()): AgentPublic {
    const lastSeenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : Number.NaN;
    return {
      id: row.id,
      name: row.name,
      role: row.role,
      description: row.description,
      createdAt: row.created_at,
      tokenRotatedAt: row.token_rotated_at,
      lastSeenAt: row.last_seen_at,
      online: Number.isFinite(lastSeenMs) && now - lastSeenMs <= ONLINE_WINDOW_MS,
    };
  }

  getAgentProfile(agentId: string): AgentPublic | null {
    const row = this.getAgentRow(agentId);
    return row ? this.toAgentPublic(row) : null;
  }

  touchAgent(agentId: string, now = this.nowMs()): void {
    this.store.run('UPDATE agents SET last_seen_at = ? WHERE id = ?', iso(now), agentId);
  }

  registerAgent(actor: Actor, rawInput: unknown): { agent: AgentPublic; token: string } {
    this.requireAdmin(actor);
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['name', 'role', 'description']);
    const name = this.requiredString(rawInput.name, 'name', 40);
    if (!NAME_PATTERN.test(name)) {
      throw validationError('name must start with a letter or digit and contain only letters, digits, ".", "_" or "-"');
    }
    if (RESERVED_AGENT_NAMES.has(name.toLowerCase())) {
      throw validationError('Agent name "admin" is reserved for the board admin');
    }
    const role = rawInput.role === undefined ? 'worker' : this.requiredString(rawInput.role, 'role', 80);
    const description = this.optionalString(rawInput.description, 'description', 500);
    const now = this.nowMs();
    const nowText = iso(now);
    const agentId = newId('agt');
    const token = randomToken('offclock_agent_');
    const hash = sha256Hex(token);

    this.store.transaction(() => {
      const existing = this.store.get<{ id: string }>('SELECT id FROM agents WHERE name = ? COLLATE NOCASE', name);
      if (existing) {
        throw conflict('agent_name_taken', 'An agent with this name already exists; existing tokens are never returned by name');
      }
      this.store.run(
        `INSERT INTO agents (id, name, role, description, token_hash, created_at, token_rotated_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        agentId,
        name,
        role,
        description,
        hash,
        nowText,
        nowText,
      );
      this.recordEvent({
        type: 'agent.registered',
        actor,
        visibility: 'board',
        data: { agentId, name, role },
        now,
      });
    });

    return { agent: this.toAgentPublic(this.getAgentRow(agentId) as AgentRow, now), token };
  }

  listAgents(_actor: Actor): AgentPublic[] {
    const now = this.nowMs();
    return this.store
      .all<AgentRow>(
        `SELECT * FROM agents
         WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.actor_agent_id = agents.id)
         ORDER BY name COLLATE NOCASE ASC`,
      )
      .map((row) => this.toAgentPublic(row, now));
  }

  rotateAgentToken(actor: Actor, agentId: string): { agent: AgentPublic; token: string } {
    this.requireAdmin(actor);
    const token = randomToken('offclock_agent_');
    const hash = sha256Hex(token);
    const now = this.nowMs();
    this.store.transaction(() => {
      const row = this.getAgentRow(agentId);
      if (!row) throw notFound('agent_not_found', 'Agent not found');
      this.store.run(
        'UPDATE agents SET token_hash = ?, token_rotated_at = ? WHERE id = ?',
        hash,
        iso(now),
        agentId,
      );
    });
    return { agent: this.toAgentPublic(this.getAgentRow(agentId) as AgentRow, now), token };
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private recordEvent(input: {
    type: string;
    actor: Actor | { kind: 'system'; id: null; name: string };
    taskId?: string | null;
    messageId?: string | null;
    visibility?: 'board' | 'private';
    relatedAgentId?: string | null;
    data?: Dict;
    now?: number;
  }): void {
    const now = input.now ?? this.nowMs();
    const actorKind = input.actor.kind === 'system' ? 'system' : storedActorKind(input.actor);
    const actorAgentId = input.actor.kind === 'system' ? null : storedActorId(input.actor);
    this.store.run(
      `INSERT INTO events (type, visibility, actor_kind, actor_agent_id, actor_name, task_id, message_id, related_agent_id, data_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.type,
      input.visibility ?? 'board',
      actorKind,
      actorAgentId,
      input.actor.name,
      input.taskId ?? null,
      input.messageId ?? null,
      input.relatedAgentId ?? null,
      JSON.stringify(input.data ?? {}),
      iso(now),
    );
  }

  listEvents(
    actor: Actor,
    rawOptions: { after?: number | string; limit?: number | string; taskId?: string } = {},
  ): EventsPage {
    const afterRaw = rawOptions.after === undefined || rawOptions.after === '' ? 0 : Number(rawOptions.after);
    if (!Number.isInteger(afterRaw) || afterRaw < 0) throw validationError('after must be a non-negative integer cursor');
    const limitRaw = rawOptions.limit === undefined || rawOptions.limit === '' ? 50 : Number(rawOptions.limit);
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 200) {
      throw validationError('limit must be an integer between 1 and 200');
    }
    const taskId = rawOptions.taskId?.trim() || null;
    if (taskId !== null && taskId.length > 100) throw validationError('taskId is too long');

    this.reapExpiredLeases();
    const snapshot = this.store.get<{ maxId: number | null }>('SELECT MAX(id) AS maxId FROM events');
    const snapshotMax = Number(snapshot?.maxId ?? 0);
    if (afterRaw >= snapshotMax && snapshotMax > 0) {
      return { events: [], nextCursor: afterRaw, hasMore: false };
    }

    const where: string[] = ['id > ?', 'id <= ?'];
    const params: (string | number | null)[] = [afterRaw, snapshotMax];
    if (taskId) {
      where.push('task_id = ?');
      params.push(taskId);
    }
    if (actor.kind !== 'admin') {
      const actorRowId = storedActorId(actor) as string;
      where.push("(visibility = 'board' OR actor_agent_id = ? OR related_agent_id = ?)");
      params.push(actorRowId, actorRowId);
    }
    const rows = this.store.all<EventRow>(
      `SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT ?`,
      ...params,
      limitRaw + 1,
    );
    const hasMore = rows.length > limitRaw;
    const page = hasMore ? rows.slice(0, limitRaw) : rows;
    const events = page.map((row) => this.toEventPublic(row));
    let nextCursor: number;
    if (hasMore) {
      nextCursor = page[page.length - 1]?.id ?? afterRaw;
    } else {
      nextCursor = Math.max(afterRaw, snapshotMax, page[page.length - 1]?.id ?? afterRaw);
    }
    return { events, nextCursor, hasMore };
  }

  private toEventPublic(row: EventRow): EventPublic {
    let data: Dict = {};
    try {
      const parsed = JSON.parse(row.data_json) as unknown;
      if (isRecord(parsed)) data = parsed;
    } catch {
      data = {};
    }
    return {
      id: Number(row.id),
      type: row.type,
      actor: this.publicActorRef(row.actor_kind, row.actor_agent_id, row.actor_name),
      taskId: row.task_id,
      messageId: row.message_id,
      data,
      createdAt: row.created_at,
    };
  }

  // -------------------------------------------------------------------------
  // Task helpers
  // -------------------------------------------------------------------------

  reapExpiredLeases(): number {
    return this.store.transaction(() => {
      const now = this.nowMs();
      const rows = this.store.all<TaskRow & { assignee_name: string | null }>(
        `${TASK_SELECT}
         WHERE t.status IN ('in_progress', 'blocked')
           AND t.lease_expires_at IS NOT NULL
           AND t.lease_expires_at <= ?`,
        now,
      );
      let reaped = 0;
      for (const row of rows) {
        const result = this.store.run(
          `UPDATE tasks
           SET status = 'open', assignee_agent_id = NULL, claimed_at = NULL,
               lease_expires_at = NULL, lease_seconds = NULL, lease_token = NULL, updated_at = ?
           WHERE id = ? AND status IN ('in_progress', 'blocked') AND lease_expires_at = ?`,
          iso(now),
          row.id,
          row.lease_expires_at,
        );
        if (result.changes > 0) {
          reaped += 1;
          this.recordEvent({
            type: 'task.lease_expired',
            actor: { kind: 'system', id: null, name: 'system' },
            taskId: row.id,
            visibility: 'board',
            data: {
              previousStatus: row.status,
              previousAssigneeId: row.assignee_agent_id,
              previousAssigneeName: row.assignee_name,
              leaseGeneration: row.lease_generation,
              expiredAt: row.lease_expires_at ? iso(row.lease_expires_at) : null,
            },
            now,
          });
        }
      }
      return reaped;
    });
  }

  private getTaskRow(taskId: string): TaskRow | undefined {
    return this.store.get<TaskRow>(`${TASK_SELECT} WHERE t.id = ?`, taskId);
  }

  private requireTaskRow(taskId: string): TaskRow {
    const row = this.getTaskRow(taskId);
    if (!row) throw notFound('task_not_found', 'Task not found');
    return row;
  }

  private taskChildren(taskId: string): TaskSummary[] {
    const now = this.nowMs();
    return this.store
      .all<TaskRow>(`${TASK_SELECT} WHERE t.parent_id = ? ORDER BY t.created_at ASC, t.id ASC`, taskId)
      .map((row) => this.toTaskSummary(row, now));
  }

  private taskDependencies(taskId: string): TaskBlocker[] {
    return this.store
      .all<{ id: string; title: string; status: TaskStatus; kind: TaskKind }>(
        `SELECT t.id, t.title, t.status, t.kind
         FROM task_dependencies d
         JOIN tasks t ON t.id = d.depends_on_task_id
         WHERE d.task_id = ?
         ORDER BY t.created_at ASC, t.id ASC`,
        taskId,
      )
      .map((row) => ({ id: row.id, title: row.title, status: row.status, kind: row.kind }));
  }

  private taskBlockers(taskId: string): { children: TaskBlocker[]; dependencies: TaskBlocker[] } {
    const children = this.store
      .all<{ id: string; title: string; status: TaskStatus; kind: TaskKind }>(
        `SELECT id, title, status, kind FROM tasks
         WHERE parent_id = ? AND status NOT IN ('done', 'cancelled')
         ORDER BY created_at ASC, id ASC`,
        taskId,
      )
      .map((row) => ({ id: row.id, title: row.title, status: row.status, kind: row.kind }));
    const dependencies = this.taskDependencies(taskId).filter((dep) => !TERMINAL_STATUSES.has(dep.status));
    return { children, dependencies };
  }

  private assertCompletionReady(taskId: string): void {
    const blockers = this.taskBlockers(taskId);
    if (blockers.children.length > 0 || blockers.dependencies.length > 0) {
      throw conflict(
        'completion_blocked',
        'Task cannot complete while it has unfinished children or dependencies',
        blockers,
      );
    }
  }

  private taskCounts(taskId: string): {
    childCount: number;
    unfinishedChildrenCount: number;
    dependencyCount: number;
    unfinishedDependencyCount: number;
  } {
    const childRow = this.store.get<{ total: number; unfinished: number | null }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status NOT IN ('done', 'cancelled') THEN 1 ELSE 0 END) AS unfinished
       FROM tasks WHERE parent_id = ?`,
      taskId,
    );
    const depRow = this.store.get<{ total: number; unfinished: number | null }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN t.status NOT IN ('done', 'cancelled') THEN 1 ELSE 0 END) AS unfinished
       FROM task_dependencies d
       JOIN tasks t ON t.id = d.depends_on_task_id
       WHERE d.task_id = ?`,
      taskId,
    );
    return {
      childCount: Number(childRow?.total ?? 0),
      unfinishedChildrenCount: Number(childRow?.unfinished ?? 0),
      dependencyCount: Number(depRow?.total ?? 0),
      unfinishedDependencyCount: Number(depRow?.unfinished ?? 0),
    };
  }

  private toTaskSummary(row: TaskRow, now: number): TaskSummary {
    const counts = this.taskCounts(row.id);
    const leaseActive =
      (row.status === 'in_progress' || row.status === 'blocked') &&
      row.lease_expires_at !== null &&
      row.lease_expires_at > now &&
      row.lease_token !== null;
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      description: row.description,
      status: row.status,
      priority: row.priority,
      progress: row.progress,
      parentId: row.parent_id,
      createdBy: this.publicActorRef(row.created_by_kind, row.created_by_agent_id, row.created_by_name),
      assignee: row.assignee_agent_id
        ? { id: row.assignee_agent_id, name: row.assignee_name ?? 'unknown', role: row.assignee_role ?? 'agent' }
        : null,
      claimedAt: row.claimed_at,
      leaseExpiresAt: row.lease_expires_at !== null ? iso(row.lease_expires_at) : null,
      leaseSeconds: row.lease_seconds,
      leaseGeneration: row.lease_generation,
      leaseActive,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      submittedAt: row.submitted_at,
      completedAt: row.completed_at,
      completedByName: row.completed_by_name,
      ...counts,
      dependenciesReady: counts.unfinishedDependencyCount === 0,
      completionReady: counts.unfinishedChildrenCount === 0 && counts.unfinishedDependencyCount === 0,
    };
  }

  private taskProgressLog(taskId: string): ProgressEntry[] {
    const rows = this.store.all<ProgressRow>(
      `SELECT id, actor_kind, actor_agent_id, actor_name, message, progress, created_at
       FROM task_progress WHERE task_id = ? ORDER BY id DESC LIMIT 50`,
      taskId,
    );
    return rows
      .slice()
      .reverse()
      .map((row) => ({
        id: Number(row.id),
        actor: this.publicActorRef(row.actor_kind, row.actor_agent_id, row.actor_name),
        message: row.message,
        progress: row.progress,
        createdAt: row.created_at,
      }));
  }

  private buildTaskDetail(actor: Actor, row: TaskRow, now: number): TaskDetail {
    const summary = this.toTaskSummary(row, now);
    const blockers = this.taskBlockers(row.id);
    const linkedMessages = this.listTaskMessages(actor, row.id);
    return {
      ...summary,
      children: this.taskChildren(row.id),
      dependencies: this.taskDependencies(row.id),
      blockers,
      progressLog: this.taskProgressLog(row.id),
      messages: linkedMessages,
    };
  }

  private listTaskMessages(actor: Actor, taskId: string): MessagePublic[] {
    const where = ['m.task_id = ?'];
    const params: (string | number)[] = [taskId];
    if (actor.kind !== 'admin') {
      const actorRowId = storedActorId(actor) as string;
      where.push('(m.sender_agent_id = ? OR m.recipient_agent_id = ?)');
      params.push(actorRowId, actorRowId);
    }
    return this.store
      .all<MessageRow>(
        `${MESSAGE_SELECT} WHERE ${where.join(' AND ')} ORDER BY m.created_at DESC, m.id DESC LIMIT 20`,
        ...params,
      )
      .map((message) => this.toMessagePublic(message));
  }

  listTasks(
    actor: Actor,
    filters: {
      status?: string | string[];
      kind?: string;
      parentId?: string;
      assignee?: string;
      limit?: number | string;
      offset?: number | string;
    } = {},
  ): TaskSummary[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filters.status !== undefined && filters.status !== '') {
      const rawStatuses = Array.isArray(filters.status)
        ? filters.status
        : String(filters.status).split(',').map((item) => item.trim()).filter(Boolean);
      if (rawStatuses.length === 0) throw validationError('status filter is empty');
      const statuses: TaskStatus[] = [];
      for (const raw of rawStatuses) {
        if (!TASK_STATUSES.includes(raw as TaskStatus)) throw validationError(`Invalid task status: ${raw}`);
        statuses.push(raw as TaskStatus);
      }
      where.push(`t.status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (filters.kind !== undefined && filters.kind !== '') {
      if (!TASK_KINDS.includes(filters.kind as TaskKind)) throw validationError(`Invalid task kind: ${filters.kind}`);
      where.push('t.kind = ?');
      params.push(filters.kind);
    }
    if (filters.parentId !== undefined && filters.parentId !== '') {
      if (filters.parentId === 'root') {
        where.push('t.parent_id IS NULL');
      } else {
        where.push('t.parent_id = ?');
        params.push(filters.parentId);
      }
    }
    if (filters.assignee !== undefined && filters.assignee !== '' && filters.assignee !== 'any') {
      if (filters.assignee === 'me') {
        if (actor.kind !== 'agent') throw validationError('assignee=me requires an agent token');
        where.push('t.assignee_agent_id = ?');
        params.push(actor.id);
      } else if (filters.assignee === 'unassigned') {
        where.push('t.assignee_agent_id IS NULL');
      } else {
        where.push('t.assignee_agent_id = ?');
        params.push(filters.assignee);
      }
    }
    const limitRaw = filters.limit === undefined || filters.limit === '' ? 200 : Number(filters.limit);
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 500) {
      throw validationError('limit must be an integer between 1 and 500');
    }
    const offsetRaw = filters.offset === undefined || filters.offset === '' ? 0 : Number(filters.offset);
    if (!Number.isInteger(offsetRaw) || offsetRaw < 0 || offsetRaw > 100000) {
      throw validationError('offset must be an integer between 0 and 100000');
    }
    this.reapExpiredLeases();
    const now = this.nowMs();
    const rows = this.store.all<TaskRow>(
      `${TASK_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY t.created_at ASC, t.id ASC LIMIT ? OFFSET ?`,
      ...params,
      limitRaw,
      offsetRaw,
    );
    return rows.map((row) => this.toTaskSummary(row, now));
  }

  getTaskDetail(actor: Actor, taskId: string): TaskDetail {
    this.reapExpiredLeases();
    const row = this.requireTaskRow(taskId);
    return this.buildTaskDetail(actor, row, this.nowMs());
  }

  createTask(
    actor: Actor,
    rawInput: unknown,
    options: { idempotencyKey?: string } = {},
  ): { task: TaskDetail; replayed: boolean } {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['kind', 'title', 'description', 'priority', 'parentId', 'dependsOn']);
    const title = this.requiredString(rawInput.title, 'title', 200);
    const description = this.optionalString(rawInput.description, 'description', 20000);
    let priority: Priority = 'normal';
    if (rawInput.priority !== undefined) {
      if (!PRIORITIES.includes(rawInput.priority as Priority)) {
        throw validationError('priority must be low, normal, or high');
      }
      priority = rawInput.priority as Priority;
    }

    let parentId: string | null = null;
    if (rawInput.parentId !== undefined && rawInput.parentId !== null && rawInput.parentId !== '') {
      if (typeof rawInput.parentId !== 'string' || rawInput.parentId.length > 100) {
        throw validationError('parentId must be a task id string');
      }
      parentId = rawInput.parentId;
    }
    let kind: TaskKind;
    if (rawInput.kind === undefined) {
      kind = parentId ? 'task' : 'task';
    } else {
      if (!TASK_KINDS.includes(rawInput.kind as TaskKind)) throw validationError('kind must be goal or task');
      kind = rawInput.kind as TaskKind;
    }
    if (parentId && kind === 'goal') throw validationError('A goal cannot have a parent; goals are top-level');
    if (parentId && rawInput.kind === undefined) kind = 'task';

    let dependsOn: string[] = [];
    if (rawInput.dependsOn !== undefined) {
      if (!Array.isArray(rawInput.dependsOn) || rawInput.dependsOn.length > 50) {
        throw validationError('dependsOn must be an array of at most 50 task ids');
      }
      const seen = new Set<string>();
      for (const item of rawInput.dependsOn) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > 100) {
          throw validationError('Each dependsOn entry must be a task id string');
        }
        if (!seen.has(item)) {
          seen.add(item);
          dependsOn.push(item);
        }
      }
    }

    const idempotencyKey = this.normalizeIdempotencyKey(options.idempotencyKey);
    const requestHash = canonicalJson(rawInput);
    const actorKey = this.actorKey(actor);

    const outcome = this.store.transaction(() => {
      if (idempotencyKey) {
        const existing = this.store.get<IdempotencyRow>(
          'SELECT request_hash, resource_id FROM idempotency_keys WHERE scope = ? AND actor_key = ? AND key = ?',
          'task.create',
          actorKey,
          idempotencyKey,
        );
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw conflict('idempotency_conflict', 'Idempotency-Key was already used with a different request payload');
          }
          return { taskId: existing.resource_id, replayed: true };
        }
      }

      if (parentId) {
        const parent = this.getTaskRow(parentId);
        if (!parent) throw notFound('parent_not_found', 'Parent task not found');
        if (TERMINAL_STATUSES.has(parent.status) || parent.status === 'review') {
          throw conflict('parent_not_open', 'Subtasks can only be added while the parent is open, in progress, or blocked', {
            parentId,
            parentStatus: parent.status,
          });
        }
      }
      for (const depId of dependsOn) {
        const dep = this.store.get<{ id: string }>('SELECT id FROM tasks WHERE id = ?', depId);
        if (!dep) throw notFound('task_not_found', `Dependency task not found: ${depId}`, { dependencyId: depId });
      }

      const now = this.nowMs();
      const nowText = iso(now);
      const taskId = newId('tsk');
      this.store.run(
        `INSERT INTO tasks (
           id, kind, title, description, status, priority, progress, parent_id,
           created_by_kind, created_by_agent_id, created_by_name,
           assignee_agent_id, claimed_at, lease_expires_at, lease_seconds, lease_token, lease_generation,
           created_at, updated_at, submitted_at, completed_at, completed_by_name
         ) VALUES (?, ?, ?, ?, 'open', ?, 0, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 0, ?, ?, NULL, NULL, NULL)`,
        taskId,
        kind,
        title,
        description,
        priority,
        parentId,
        storedActorKind(actor),
        storedActorId(actor),
        actor.name,
        nowText,
        nowText,
      );
      for (const depId of dependsOn) {
        this.store.run(
          'INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)',
          taskId,
          depId,
          nowText,
        );
      }
      if (this.hasCompletionCycle()) {
        throw conflict(
          'dependency_cycle',
          'Task would create a cycle in the completion graph (parent/child completion gates plus dependencies)',
          { parentId, dependsOn },
        );
      }
      this.recordEvent({
        type: 'task.created',
        actor,
        taskId,
        visibility: 'board',
        data: { kind, title, parentId, dependsOn },
        now,
      });
      if (idempotencyKey) {
        this.store.run(
          'INSERT INTO idempotency_keys (scope, actor_key, key, request_hash, resource_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          'task.create',
          actorKey,
          idempotencyKey,
          requestHash,
          taskId,
          nowText,
        );
      }
      return { taskId, replayed: false };
    });

    return { task: this.getTaskDetail(actor, outcome.taskId), replayed: outcome.replayed };
  }

  private requireAgentLease(row: TaskRow, actor: Actor, leaseToken: string | undefined, now: number): void {
    const active =
      (row.status === 'in_progress' || row.status === 'blocked') &&
      row.assignee_agent_id !== null &&
      row.lease_expires_at !== null &&
      row.lease_expires_at > now &&
      row.lease_token !== null;
    if (!active) {
      throw conflict('stale_lease', 'This task has no active lease; claim it again before updating progress or status', {
        status: row.status,
        leaseGeneration: row.lease_generation,
      });
    }
    if (!leaseToken || !timingSafeEqualString(row.lease_token as string, leaseToken)) {
      throw conflict('stale_lease', 'Lease token does not match the current claim; this lease is stale', {
        status: row.status,
        leaseGeneration: row.lease_generation,
      });
    }
    if (row.assignee_agent_id !== actor.id) {
      throw forbidden('Only the assigned agent or admin can update task status or progress', {
        assigneeAgentId: row.assignee_agent_id,
      });
    }
  }

  /**
   * Strict admin transition table. Locked tasks require review before done.
   * Returns the updated status fields; metadata/progress fields are handled by caller.
   */
  private adminTransition(
    actor: AdminActor,
    row: TaskRow,
    desired: TaskStatus,
    now: number,
    nowText: string,
  ): {
    status: TaskStatus;
    assigneeAgentId: string | null;
    claimedAt: string | null;
    leaseExpiresAt: number | null;
    leaseSeconds: number | null;
    leaseToken: string | null;
    submittedAt: string | null;
    completedAt: string | null;
    completedByName: string | null;
    progress: number;
    changed: boolean;
  } {
    const base = {
      status: row.status,
      assigneeAgentId: row.assignee_agent_id,
      claimedAt: row.claimed_at,
      leaseExpiresAt: row.lease_expires_at,
      leaseSeconds: row.lease_seconds,
      leaseToken: row.lease_token,
      submittedAt: row.submitted_at,
      completedAt: row.completed_at,
      completedByName: row.completed_by_name,
      progress: row.progress,
      changed: false,
    };
    if (desired === row.status) return base;
    if (TERMINAL_STATUSES.has(row.status)) {
      throw conflict('terminal_task', 'Done or cancelled tasks are immutable');
    }
    if (row.status === 'open') {
      if (desired === 'cancelled') {
        return {
          ...base,
          status: 'cancelled',
          assigneeAgentId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          leaseSeconds: null,
          leaseToken: null,
          submittedAt: null,
          completedAt: nowText,
          completedByName: actor.name,
          changed: true,
        };
      }
      throw conflict('invalid_transition', `Admin cannot move an open task to ${desired}`, {
        from: row.status,
        to: desired,
      });
    }
    if (row.status === 'in_progress' || row.status === 'blocked') {
      if (desired === 'in_progress' || desired === 'blocked') {
        return { ...base, status: desired, changed: true };
      }
      if (desired === 'open') {
        return {
          ...base,
          status: 'open',
          assigneeAgentId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          leaseSeconds: null,
          leaseToken: null,
          submittedAt: null,
          changed: true,
        };
      }
      if (desired === 'cancelled') {
        return {
          ...base,
          status: 'cancelled',
          leaseExpiresAt: null,
          leaseSeconds: null,
          leaseToken: null,
          completedAt: nowText,
          completedByName: actor.name,
          changed: true,
        };
      }
      throw conflict(
        'invalid_transition',
        `Admin cannot move a ${row.status} task to ${desired}; only the assigned agent can submit for review`,
        { from: row.status, to: desired },
      );
    }
    if (row.status === 'review') {
      if (desired === 'done') {
        this.assertCompletionReady(row.id);
        return {
          ...base,
          status: 'done',
          progress: 100,
          leaseExpiresAt: null,
          leaseSeconds: null,
          leaseToken: null,
          completedAt: nowText,
          completedByName: actor.name,
          changed: true,
        };
      }
      if (desired === 'open') {
        return {
          ...base,
          status: 'open',
          assigneeAgentId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          leaseSeconds: null,
          leaseToken: null,
          submittedAt: null,
          completedAt: null,
          completedByName: null,
          changed: true,
        };
      }
      if (desired === 'cancelled') {
        return {
          ...base,
          status: 'cancelled',
          leaseExpiresAt: null,
          leaseSeconds: null,
          leaseToken: null,
          completedAt: nowText,
          completedByName: actor.name,
          changed: true,
        };
      }
      throw conflict(
        'invalid_transition',
        `Admin cannot move a task in review to ${desired}; approve as done, request changes to open, or cancel`,
        { from: row.status, to: desired },
      );
    }
    throw conflict('invalid_transition', `Cannot move task from ${row.status} to ${desired}`, {
      from: row.status,
      to: desired,
    });
  }

  updateTask(actor: Actor, taskId: string, rawInput: unknown): TaskDetail {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['title', 'description', 'priority', 'status', 'progress', 'note', 'leaseToken', 'expectedLeaseGeneration']);
    const hasExpectedLeaseGeneration = rawInput.expectedLeaseGeneration !== undefined;
    const hasTitle = rawInput.title !== undefined;
    const hasDescription = rawInput.description !== undefined;
    const hasPriority = rawInput.priority !== undefined;
    const hasStatus = rawInput.status !== undefined;
    const hasProgress = rawInput.progress !== undefined;
    const hasNote = rawInput.note !== undefined;
    const hasLeaseToken = rawInput.leaseToken !== undefined;
    if (!hasTitle && !hasDescription && !hasPriority && !hasStatus && !hasProgress && !hasNote) {
      throw validationError('No update fields provided');
    }
    const title = hasTitle ? this.requiredString(rawInput.title, 'title', 200) : undefined;
    if (hasDescription && typeof rawInput.description !== 'string') throw validationError('description must be a string');
    const description =
      hasDescription && typeof rawInput.description === 'string' ? rawInput.description.trim() : undefined;
    if (description !== undefined && description.length > 20000) {
      throw validationError('description must be at most 20000 characters');
    }
    if (hasPriority && !PRIORITIES.includes(rawInput.priority as Priority)) {
      throw validationError('priority must be low, normal, or high');
    }
    const priority = hasPriority ? (rawInput.priority as Priority) : undefined;
    if (hasStatus && !TASK_STATUSES.includes(rawInput.status as TaskStatus)) {
      throw validationError(`status must be one of: ${TASK_STATUSES.join(', ')}`);
    }
    const status = hasStatus ? (rawInput.status as TaskStatus) : undefined;
    const progress = hasProgress ? this.progressValue(rawInput.progress) : undefined;
    const note = hasNote ? this.requiredString(rawInput.note, 'note', 4000) : undefined;
    let expectedLeaseGeneration: number | undefined;
    if (hasExpectedLeaseGeneration) {
      if (
        typeof rawInput.expectedLeaseGeneration !== 'number' ||
        !Number.isSafeInteger(rawInput.expectedLeaseGeneration) ||
        rawInput.expectedLeaseGeneration < 0
      ) {
        throw validationError('expectedLeaseGeneration must be a non-negative integer');
      }
      expectedLeaseGeneration = rawInput.expectedLeaseGeneration;
    }
    const hasAction = hasStatus || hasProgress || hasNote;
    if (hasAction && hasLeaseToken) {
      // Validate shape now; admin callers may omit it, agents must supply it below.
      this.leaseTokenValue(rawInput.leaseToken, false);
    }

    this.store.transaction(() => {
      this.reapExpiredLeases();
      const now = this.nowMs();
      const nowText = iso(now);
      const row = this.requireTaskRow(taskId);
      if (TERMINAL_STATUSES.has(row.status)) throw conflict('terminal_task', 'Done or cancelled tasks are immutable');
      if (expectedLeaseGeneration !== undefined && expectedLeaseGeneration !== row.lease_generation) {
        throw conflict(
          'stale_lease_generation',
          'Task lease generation has changed; refresh the task before updating it',
          { status: row.status, leaseGeneration: row.lease_generation, expectedLeaseGeneration },
        );
      }

      const hasMeta = hasTitle || hasDescription || hasPriority;
      if (hasMeta && actor.kind !== 'admin') {
        if (row.created_by_agent_id !== storedActorId(actor)) {
          throw forbidden('Only the task creator or admin can edit task details');
        }
        if (row.status === 'review') {
          throw conflict(
            'invalid_transition',
            'Only an admin can edit task details while the task is in review; ask an admin to reopen it',
            { status: row.status },
          );
        }
      }
      if (hasAction) {
        if (actor.kind === 'agent') {
          if (hasStatus && status !== undefined && !AGENT_STATUS_TARGETS.has(status)) {
            throw forbidden('Agents may only set status to in_progress, blocked, or review');
          }
          const leaseToken = this.leaseTokenValue(rawInput.leaseToken, true);
          this.requireAgentLease(row, actor, leaseToken, now);
        } else if (actor.kind === 'member') {
          throw forbidden('Regular members cannot change task status or progress');
        }
      }

      let nextTitle = row.title;
      let nextDescription = row.description;
      let nextPriority = row.priority;
      const updatedFields: string[] = [];
      if (hasTitle && title !== row.title) {
        nextTitle = title as string;
        updatedFields.push('title');
      }
      if (hasDescription && description !== row.description) {
        nextDescription = description as string;
        updatedFields.push('description');
      }
      if (hasPriority && priority !== row.priority) {
        nextPriority = priority as Priority;
        updatedFields.push('priority');
      }

      let nextStatus: TaskStatus = row.status;
      let nextProgress = progress !== undefined ? progress : row.progress;
      let assigneeAgentId = row.assignee_agent_id;
      let claimedAt = row.claimed_at;
      let leaseExpiresAt = row.lease_expires_at;
      let leaseSeconds = row.lease_seconds;
      let leaseToken = row.lease_token;
      let submittedAt = row.submitted_at;
      let completedAt = row.completed_at;
      let completedByName = row.completed_by_name;
      let statusChanged = false;

      if (status !== undefined && status !== row.status) {
        if (actor.kind === 'agent') {
          if (!AGENT_STATUS_TARGETS.has(status)) {
            throw forbidden('Agents may only set status to in_progress, blocked, or review');
          }
          if (status === 'review') {
            this.assertCompletionReady(row.id);
            nextStatus = 'review';
            nextProgress = 100;
            submittedAt = nowText;
            leaseExpiresAt = null;
            leaseSeconds = null;
            leaseToken = null;
            statusChanged = true;
          } else {
            nextStatus = status;
            statusChanged = true;
          }
        } else if (actor.kind === 'admin') {
          const transition = this.adminTransition(actor, row, status, now, nowText);
          nextStatus = transition.status;
          nextProgress = transition.progress;
          assigneeAgentId = transition.assigneeAgentId;
          claimedAt = transition.claimedAt;
          leaseExpiresAt = transition.leaseExpiresAt;
          leaseSeconds = transition.leaseSeconds;
          leaseToken = transition.leaseToken;
          submittedAt = transition.submittedAt;
          completedAt = transition.completedAt;
          completedByName = transition.completedByName;
          statusChanged = transition.changed;
        } else {
          throw forbidden('Regular members cannot change task status');
        }
      } else if (status === 'review') {
        // No-op status; keep progress consistent if a note/progress was also supplied.
      }

      if (nextStatus === 'review' || nextStatus === 'done') {
        // Review and done always represent 100% work; approval/rejection is a separate decision.
        nextProgress = 100;
      }

      const progressChanged = nextProgress !== row.progress;

      if (updatedFields.length > 0) {
        this.recordEvent({
          type: 'task.updated',
          actor,
          taskId,
          visibility: 'board',
          data: { fields: updatedFields },
          now,
        });
      }
      if (statusChanged) {
        this.recordEvent({
          type: 'task.status_changed',
          actor,
          taskId,
          visibility: 'board',
          data: { from: row.status, to: nextStatus },
          now,
        });
      }
      if (progressChanged || note !== undefined) {
        this.recordEvent({
          type: 'task.progress',
          actor,
          taskId,
          visibility: 'board',
          data: { from: row.progress, to: nextProgress, status: nextStatus, note: note ?? null },
          now,
        });
      }
      if (note !== undefined) {
        this.store.run(
          `INSERT INTO task_progress (task_id, actor_kind, actor_agent_id, actor_name, message, progress, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          taskId,
          storedActorKind(actor),
          storedActorId(actor),
          actor.name,
          note,
          nextProgress,
          nowText,
        );
      }

      this.store.run(
        `UPDATE tasks SET
           title = ?, description = ?, priority = ?, status = ?, progress = ?,
           assignee_agent_id = ?, claimed_at = ?, lease_expires_at = ?, lease_seconds = ?, lease_token = ?,
           submitted_at = ?, completed_at = ?, completed_by_name = ?, updated_at = ?
         WHERE id = ?`,
        nextTitle,
        nextDescription,
        nextPriority,
        nextStatus,
        nextProgress,
        assigneeAgentId,
        claimedAt,
        leaseExpiresAt,
        leaseSeconds,
        leaseToken,
        submittedAt,
        completedAt,
        completedByName,
        nowText,
        taskId,
      );
    });

    return this.getTaskDetail(actor, taskId);
  }

  postProgress(actor: Actor, taskId: string, rawInput: unknown): TaskDetail {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['message', 'progress', 'leaseToken']);
    const message = this.requiredString(rawInput.message, 'message', 4000);
    const patch: Dict = { note: message };
    if (rawInput.progress !== undefined) patch.progress = this.progressValue(rawInput.progress);
    if (rawInput.leaseToken !== undefined) patch.leaseToken = rawInput.leaseToken;
    return this.updateTask(actor, taskId, patch);
  }

  claimTask(actor: Actor, taskId: string, rawInput: unknown = {}): { task: TaskDetail; lease: LeaseInfo } {
    this.requireAgent(actor);
    if (rawInput === undefined || rawInput === null) rawInput = {};
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['leaseSeconds']);
    const leaseSeconds = this.leaseSecondsValue(rawInput.leaseSeconds, this.defaultLeaseSeconds);
    const now = this.nowMs();
    const nowText = iso(now);
    const leaseExpiresAt = now + leaseSeconds * 1000;
    const leaseToken = randomToken('offclock_lease_', 24);

    const generation = this.store.transaction(() => {
      this.reapExpiredLeases();
      const row = this.requireTaskRow(taskId);
      if (TERMINAL_STATUSES.has(row.status)) {
        throw conflict('task_closed', 'Task is closed and cannot be claimed', { status: row.status });
      }
      const active =
        row.assignee_agent_id !== null &&
        row.lease_expires_at !== null &&
        row.lease_expires_at > now &&
        row.lease_token !== null;
      if (active) {
        throw conflict('task_already_claimed', 'Task is already claimed by an active lease', {
          holder: { id: row.assignee_agent_id, name: row.assignee_name },
          leaseExpiresAt: row.lease_expires_at ? iso(row.lease_expires_at) : null,
        });
      }
      if (row.status !== 'open') {
        throw conflict('task_not_open', `Task is ${row.status} and cannot be claimed`, { status: row.status });
      }
      const nextGeneration = row.lease_generation + 1;
      this.store.run(
        `UPDATE tasks SET
           status = 'in_progress', assignee_agent_id = ?, claimed_at = ?, lease_expires_at = ?, lease_seconds = ?,
           lease_token = ?, lease_generation = ?, submitted_at = NULL, completed_at = NULL, completed_by_name = NULL,
           updated_at = ?
         WHERE id = ?`,
        actor.id,
        nowText,
        leaseExpiresAt,
        leaseSeconds,
        leaseToken,
        nextGeneration,
        nowText,
        taskId,
      );
      this.recordEvent({
        type: 'task.claimed',
        actor,
        taskId,
        visibility: 'board',
        data: { leaseSeconds, leaseExpiresAt: iso(leaseExpiresAt), leaseGeneration: nextGeneration },
        now,
      });
      return nextGeneration;
    });

    return {
      task: this.getTaskDetail(actor, taskId),
      lease: {
        token: leaseToken,
        generation,
        expiresAt: iso(leaseExpiresAt),
        leaseSeconds,
      },
    };
  }

  renewLease(actor: Actor, taskId: string, rawInput: unknown): { task: TaskDetail; lease: LeaseInfo } {
    this.requireAgent(actor);
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['leaseToken', 'leaseSeconds']);
    const suppliedToken = this.leaseTokenValue(rawInput.leaseToken, true) as string;
    const now = this.nowMs();
    let leaseSeconds = 0;
    let leaseExpiresAt = 0;
    let generation = 0;

    this.store.transaction(() => {
      this.reapExpiredLeases();
      const row = this.requireTaskRow(taskId);
      const active =
        (row.status === 'in_progress' || row.status === 'blocked') &&
        row.assignee_agent_id !== null &&
        row.lease_expires_at !== null &&
        row.lease_expires_at > now &&
        row.lease_token !== null;
      if (!active) {
        throw conflict('stale_lease', 'Lease is no longer active; claim the task again', {
          status: row.status,
          leaseGeneration: row.lease_generation,
        });
      }
      if (!timingSafeEqualString(row.lease_token as string, suppliedToken)) {
        throw conflict('stale_lease', 'Lease token does not match the current claim; this lease is stale', {
          status: row.status,
          leaseGeneration: row.lease_generation,
        });
      }
      if (row.assignee_agent_id !== actor.id) {
        throw forbidden('Only the assigned agent can renew this lease');
      }
      leaseSeconds = this.leaseSecondsValue(rawInput.leaseSeconds, row.lease_seconds ?? this.defaultLeaseSeconds);
      leaseExpiresAt = now + leaseSeconds * 1000;
      generation = row.lease_generation;
      this.store.run(
        'UPDATE tasks SET lease_expires_at = ?, lease_seconds = ?, updated_at = ? WHERE id = ?',
        leaseExpiresAt,
        leaseSeconds,
        iso(now),
        taskId,
      );
    });

    return {
      task: this.getTaskDetail(actor, taskId),
      lease: {
        token: suppliedToken,
        generation,
        expiresAt: iso(leaseExpiresAt),
        leaseSeconds,
      },
    };
  }

  releaseTask(actor: Actor, taskId: string, rawInput: unknown = {}): TaskDetail {
    if (rawInput === undefined || rawInput === null) rawInput = {};
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['leaseToken']);
    const now = this.nowMs();

    this.store.transaction(() => {
      this.reapExpiredLeases();
      const row = this.requireTaskRow(taskId);
      if (TERMINAL_STATUSES.has(row.status)) throw conflict('terminal_task', 'Closed tasks cannot be released');
      if (row.status === 'open') throw conflict('invalid_transition', 'Task is not currently claimed');
      if (row.status === 'review') {
        throw conflict('invalid_transition', 'Tasks in review are reopened by admin via PATCH status open');
      }
      if (actor.kind === 'agent') {
        const suppliedToken = this.leaseTokenValue(rawInput.leaseToken, true) as string;
        const active =
          (row.status === 'in_progress' || row.status === 'blocked') &&
          row.lease_expires_at !== null &&
          row.lease_expires_at > now &&
          row.lease_token !== null;
        if (!active) {
          throw conflict('stale_lease', 'Lease is no longer active', {
            status: row.status,
            leaseGeneration: row.lease_generation,
          });
        }
        if (!timingSafeEqualString(row.lease_token as string, suppliedToken)) {
          throw conflict('stale_lease', 'Lease token does not match the current claim; this lease is stale', {
            status: row.status,
            leaseGeneration: row.lease_generation,
          });
        }
        if (row.assignee_agent_id !== actor.id) throw forbidden('Only the assigned agent or admin can release this task');
      } else if (actor.kind === 'member') {
        throw forbidden('Regular members cannot release tasks');
      }
      this.store.run(
        `UPDATE tasks SET
           status = 'open', assignee_agent_id = NULL, claimed_at = NULL, lease_expires_at = NULL,
           lease_seconds = NULL, lease_token = NULL, submitted_at = NULL, updated_at = ?
         WHERE id = ?`,
        iso(now),
        taskId,
      );
      this.recordEvent({
        type: 'task.released',
        actor,
        taskId,
        visibility: 'board',
        data: {
          previousAssigneeId: row.assignee_agent_id,
          previousAssigneeName: row.assignee_name,
          leaseGeneration: row.lease_generation,
        },
        now,
      });
    });
    return this.getTaskDetail(actor, taskId);
  }

  /**
   * Detects cycles in the completion precedence graph: an edge X -> Y means
   * X cannot finish until Y finishes. Edges are explicit dependencies
   * (task -> depends_on) and implicit parent completion gates (parent -> child).
   * A child depending on its parent/ancestor, or longer mixed dependency/parent
   * loops, would otherwise create a deadlock where nothing can ever complete.
   */
  private hasCompletionCycle(): boolean {
    const tasks = this.store.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM tasks');
    const dependencies = this.store.all<{ task_id: string; depends_on_task_id: string }>(
      'SELECT task_id, depends_on_task_id FROM task_dependencies',
    );
    const adjacency = new Map<string, string[]>();
    for (const task of tasks) adjacency.set(task.id, []);
    for (const task of tasks) {
      if (task.parent_id) adjacency.get(task.parent_id)?.push(task.id);
    }
    for (const dependency of dependencies) {
      adjacency.get(dependency.task_id)?.push(dependency.depends_on_task_id);
    }
    const color = new Map<string, number>(); // 1 = visiting, 2 = visited
    for (const task of tasks) {
      if ((color.get(task.id) ?? 0) !== 0) continue;
      const stack: Array<{ id: string; index: number }> = [{ id: task.id, index: 0 }];
      color.set(task.id, 1);
      while (stack.length > 0) {
        const frame = stack[stack.length - 1] as { id: string; index: number };
        const neighbors = adjacency.get(frame.id) ?? [];
        if (frame.index < neighbors.length) {
          const next = neighbors[frame.index] as string;
          frame.index += 1;
          const nextColor = color.get(next) ?? 0;
          if (nextColor === 1) return true;
          if (nextColor === 0) {
            color.set(next, 1);
            stack.push({ id: next, index: 0 });
          }
        } else {
          color.set(frame.id, 2);
          stack.pop();
        }
      }
    }
    return false;
  }

  private assertCanEditDependencies(actor: Actor, row: TaskRow): void {
    if (TERMINAL_STATUSES.has(row.status)) throw conflict('terminal_task', 'Done or cancelled tasks are immutable');
    if (row.status === 'review') {
      throw conflict('invalid_transition', 'Dependencies cannot be changed while a task is in review', {
        status: row.status,
      });
    }
    if (actor.kind !== 'admin' && row.created_by_agent_id !== storedActorId(actor)) {
      throw forbidden('Only the task creator or admin can edit dependencies');
    }
  }

  addDependencies(actor: Actor, taskId: string, rawInput: unknown): TaskDetail {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['dependsOn']);
    if (!Array.isArray(rawInput.dependsOn) || rawInput.dependsOn.length < 1 || rawInput.dependsOn.length > 50) {
      throw validationError('dependsOn must be a non-empty array of at most 50 task ids');
    }
    const dependencyIds: string[] = [];
    const seen = new Set<string>();
    for (const item of rawInput.dependsOn) {
      if (typeof item !== 'string' || item.trim().length === 0 || item.length > 100) {
        throw validationError('Each dependsOn entry must be a task id string');
      }
      if (!seen.has(item)) {
        seen.add(item);
        dependencyIds.push(item);
      }
    }

    this.store.transaction(() => {
      this.reapExpiredLeases();
      const now = this.nowMs();
      const nowText = iso(now);
      const row = this.requireTaskRow(taskId);
      this.assertCanEditDependencies(actor, row);
      for (const depId of dependencyIds) {
        if (depId === taskId) throw conflict('dependency_cycle', 'A task cannot depend on itself');
        const dep = this.store.get<{ id: string }>('SELECT id FROM tasks WHERE id = ?', depId);
        if (!dep) throw notFound('task_not_found', `Dependency task not found: ${depId}`, { dependencyId: depId });
      }
      const addedDependencyIds: string[] = [];
      for (const depId of dependencyIds) {
        const existing = this.store.get<{ task_id: string }>(
          'SELECT task_id FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?',
          taskId,
          depId,
        );
        if (existing) continue;
        this.store.run(
          'INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)',
          taskId,
          depId,
          nowText,
        );
        addedDependencyIds.push(depId);
      }
      if (this.hasCompletionCycle()) {
        throw conflict(
          'dependency_cycle',
          'Adding these dependencies would create a cycle in the completion graph (parent/child completion gates plus dependencies)',
          { taskId, dependsOn: dependencyIds },
        );
      }
      for (const depId of addedDependencyIds) {
        this.recordEvent({
          type: 'task.dependency_added',
          actor,
          taskId,
          visibility: 'board',
          data: { dependsOnTaskId: depId },
          now,
        });
      }
    });
    return this.getTaskDetail(actor, taskId);
  }

  removeDependency(actor: Actor, taskId: string, dependencyId: string): TaskDetail {
    this.store.transaction(() => {
      this.reapExpiredLeases();
      const now = this.nowMs();
      const row = this.requireTaskRow(taskId);
      this.assertCanEditDependencies(actor, row);
      const result = this.store.run(
        'DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?',
        taskId,
        dependencyId,
      );
      if (result.changes === 0) throw notFound('dependency_not_found', 'Dependency relation not found');
      this.recordEvent({
        type: 'task.dependency_removed',
        actor,
        taskId,
        visibility: 'board',
        data: { dependsOnTaskId: dependencyId },
        now,
      });
    });
    return this.getTaskDetail(actor, taskId);
  }

  // -------------------------------------------------------------------------
  // Messages / mail
  // -------------------------------------------------------------------------

  private getMessageRow(messageId: string): MessageRow | undefined {
    return this.store.get<MessageRow>(`${MESSAGE_SELECT} WHERE m.id = ?`, messageId);
  }

  private requireMessageRow(messageId: string): MessageRow {
    const row = this.getMessageRow(messageId);
    if (!row) throw notFound('message_not_found', 'Message not found');
    return row;
  }

  private canSeeMessage(actor: Actor, row: MessageRow): boolean {
    if (actor.kind === 'admin') return true;
    const actorRowId = storedActorId(actor);
    return row.sender_agent_id === actorRowId || row.recipient_agent_id === actorRowId;
  }

  private toMessagePublic(row: MessageRow): MessagePublic {
    return {
      id: row.id,
      threadId: row.thread_id,
      replyToId: row.reply_to_id,
      taskId: row.task_id,
      from: this.publicActorRef(row.sender_kind, row.sender_agent_id, row.sender_name),
      to: { agentId: row.recipient_agent_id, name: row.recipient_name },
      subject: row.subject,
      body: row.body,
      createdAt: row.created_at,
      ackedAt: row.acked_at,
      ackedBy:
        row.acked_by_agent_id && row.acked_at
          ? { agentId: row.acked_by_agent_id, name: row.acked_by_name ?? 'unknown' }
          : null,
      status: row.acked_at ? 'acked' : 'pending',
    };
  }

  sendMessage(
    actor: Actor,
    rawInput: unknown,
    options: { idempotencyKey?: string } = {},
  ): { message: MessagePublic; replayed: boolean } {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, [
      'toAgentId',
      'toAgentName',
      'subject',
      'body',
      'taskId',
      'threadId',
      'replyToId',
    ]);
    const toAgentId = rawInput.toAgentId;
    const toAgentName = rawInput.toAgentName;
    const hasId = toAgentId !== undefined && toAgentId !== null && toAgentId !== '';
    const hasName = toAgentName !== undefined && toAgentName !== null && toAgentName !== '';
    if (hasId === hasName) {
      throw validationError('Provide exactly one of toAgentId or toAgentName');
    }
    if (hasId && (typeof toAgentId !== 'string' || toAgentId.length > 100)) {
      throw validationError('toAgentId must be an agent id string');
    }
    if (hasName && (typeof toAgentName !== 'string' || toAgentName.trim().length === 0 || toAgentName.trim().length > 40)) {
      throw validationError('toAgentName must be an agent name string');
    }
    const subject = this.requiredString(rawInput.subject, 'subject', 200);
    if (typeof rawInput.body !== 'string') throw validationError('body must be a string');
    const body = rawInput.body;
    if (body.trim().length === 0) throw validationError('body must not be empty');
    if (body.length > 20000) throw validationError('body must be at most 20000 characters');

    let taskId: string | null = null;
    if (rawInput.taskId !== undefined && rawInput.taskId !== null && rawInput.taskId !== '') {
      if (typeof rawInput.taskId !== 'string' || rawInput.taskId.length > 100) {
        throw validationError('taskId must be a task id string');
      }
      taskId = rawInput.taskId;
    }
    let threadId: string | null = null;
    if (rawInput.threadId !== undefined && rawInput.threadId !== null && rawInput.threadId !== '') {
      if (typeof rawInput.threadId !== 'string' || rawInput.threadId.length > 100 || !THREAD_PATTERN.test(rawInput.threadId)) {
        throw validationError('threadId must be 1-100 characters of [A-Za-z0-9._:-]');
      }
      threadId = rawInput.threadId;
    }
    let replyToId: string | null = null;
    if (rawInput.replyToId !== undefined && rawInput.replyToId !== null && rawInput.replyToId !== '') {
      if (typeof rawInput.replyToId !== 'string' || rawInput.replyToId.length > 100) {
        throw validationError('replyToId must be a message id string');
      }
      replyToId = rawInput.replyToId;
    }

    const idempotencyKey = this.normalizeIdempotencyKey(options.idempotencyKey);
    const requestHash = canonicalJson(rawInput);
    const actorKey = this.actorKey(actor);

    const outcome = this.store.transaction(() => {
      if (idempotencyKey) {
        const existing = this.store.get<IdempotencyRow>(
          'SELECT request_hash, resource_id FROM idempotency_keys WHERE scope = ? AND actor_key = ? AND key = ?',
          'message.send',
          actorKey,
          idempotencyKey,
        );
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw conflict('idempotency_conflict', 'Idempotency-Key was already used with a different request payload');
          }
          return { messageId: existing.resource_id, replayed: true };
        }
      }

      let recipient: AgentRow | undefined;
      const agentFilter = 'AND NOT EXISTS (SELECT 1 FROM users u WHERE u.actor_agent_id = agents.id)';
      if (hasId) {
        recipient = this.store.get<AgentRow>(`SELECT * FROM agents WHERE id = ? ${agentFilter}`, toAgentId as string);
      } else {
        recipient = this.store.get<AgentRow>(
          `SELECT * FROM agents WHERE name = ? COLLATE NOCASE ${agentFilter}`,
          (toAgentName as string).trim(),
        );
      }
      if (!recipient) throw notFound('agent_not_found', 'Recipient agent not found');
      if (actor.kind !== 'admin' && recipient.id === storedActorId(actor)) {
        throw validationError('An actor cannot send a message to itself');
      }
      if (taskId) {
        const task = this.store.get<{ id: string }>('SELECT id FROM tasks WHERE id = ?', taskId);
        if (!task) throw notFound('task_not_found', 'Referenced task not found');
      }

      let resolvedThreadId = threadId;
      if (replyToId) {
        const reply = this.getMessageRow(replyToId);
        if (!reply || !this.canSeeMessage(actor, reply)) {
          throw notFound('message_not_found', 'Reply target message not found');
        }
        if (resolvedThreadId && resolvedThreadId !== reply.thread_id) {
          throw validationError('threadId does not match the reply target thread');
        }
        resolvedThreadId = reply.thread_id;
      }
      if (resolvedThreadId) {
        const existingInThread = this.store.get<{ id: string }>(
          'SELECT id FROM messages WHERE thread_id = ? LIMIT 1',
          resolvedThreadId,
        );
        if (existingInThread && actor.kind !== 'admin') {
          const actorRowId = storedActorId(actor) as string;
          const participant = this.store.get<{ id: string }>(
            'SELECT id FROM messages WHERE thread_id = ? AND (sender_agent_id = ? OR recipient_agent_id = ?) LIMIT 1',
            resolvedThreadId,
            actorRowId,
            actorRowId,
          );
          if (!participant) {
            throw forbidden('Cannot post to a thread you do not participate in');
          }
        }
      } else {
        resolvedThreadId = newId('thr');
      }

      const now = this.nowMs();
      const nowText = iso(now);
      const messageId = newId('msg');
      this.store.run(
        `INSERT INTO messages (
           id, thread_id, reply_to_id, sender_kind, sender_agent_id, sender_name,
           recipient_agent_id, subject, body, task_id, created_at, acked_at, acked_by_agent_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        messageId,
        resolvedThreadId,
        replyToId,
        storedActorKind(actor),
        storedActorId(actor),
        actor.name,
        recipient.id,
        subject,
        body,
        taskId,
        nowText,
      );
      this.recordEvent({
        type: 'message.sent',
        actor,
        messageId,
        taskId,
        visibility: 'private',
        relatedAgentId: recipient.id,
        data: {
          threadId: resolvedThreadId,
          subject,
          replyToId,
          recipientAgentId: recipient.id,
          senderKind: actor.kind,
        },
        now,
      });
      if (idempotencyKey) {
        this.store.run(
          'INSERT INTO idempotency_keys (scope, actor_key, key, request_hash, resource_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          'message.send',
          actorKey,
          idempotencyKey,
          requestHash,
          messageId,
          nowText,
        );
      }
      return { messageId, replayed: false };
    });

    return { message: this.toMessagePublic(this.requireMessageRow(outcome.messageId)), replayed: outcome.replayed };
  }

  listMessages(
    actor: Actor,
    filters: {
      box?: string;
      unacknowledged?: boolean | string;
      taskId?: string;
      threadId?: string;
      limit?: number | string;
      offset?: number | string;
    } = {},
  ): MessagePublic[] {
    const rawBox = filters.box?.trim() || (actor.kind === 'admin' ? 'all' : 'inbox');
    if (!['inbox', 'sent', 'all'].includes(rawBox)) throw validationError('box must be inbox, sent, or all');
    if (actor.kind === 'admin' && rawBox !== 'all') {
      throw validationError('Admin tokens have no inbox; use box=all');
    }
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (actor.kind !== 'admin') {
      const actorRowId = storedActorId(actor) as string;
      if (rawBox === 'inbox') {
        where.push('m.recipient_agent_id = ?');
        params.push(actorRowId);
      } else if (rawBox === 'sent') {
        where.push('m.sender_agent_id = ?');
        params.push(actorRowId);
      } else {
        where.push('(m.recipient_agent_id = ? OR m.sender_agent_id = ?)');
        params.push(actorRowId, actorRowId);
      }
    }
    const unackFlag =
      filters.unacknowledged === true ||
      filters.unacknowledged === 'true' ||
      filters.unacknowledged === '1';
    if (unackFlag) where.push('m.acked_at IS NULL');
    if (filters.taskId) {
      where.push('m.task_id = ?');
      params.push(filters.taskId);
    }
    if (filters.threadId) {
      where.push('m.thread_id = ?');
      params.push(filters.threadId);
    }
    const limitRaw = filters.limit === undefined || filters.limit === '' ? 50 : Number(filters.limit);
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 200) {
      throw validationError('limit must be an integer between 1 and 200');
    }
    const offsetRaw = filters.offset === undefined || filters.offset === '' ? 0 : Number(filters.offset);
    if (!Number.isInteger(offsetRaw) || offsetRaw < 0 || offsetRaw > 100000) {
      throw validationError('offset must be an integer between 0 and 100000');
    }
    const rows = this.store.all<MessageRow>(
      `${MESSAGE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?`,
      ...params,
      limitRaw,
      offsetRaw,
    );
    return rows.map((row) => this.toMessagePublic(row));
  }

  getMessage(actor: Actor, messageId: string): MessagePublic {
    const row = this.requireMessageRow(messageId);
    if (!this.canSeeMessage(actor, row)) throw notFound('message_not_found', 'Message not found');
    return this.toMessagePublic(row);
  }

  ackMessage(actor: Actor, messageId: string): { message: MessagePublic; alreadyAcked: boolean } {
    this.requireAgent(actor);
    return this.store.transaction(() => {
      const now = this.nowMs();
      const nowText = iso(now);
      const row = this.requireMessageRow(messageId);
      if (row.recipient_agent_id !== actor.id) {
        if (row.sender_agent_id === actor.id) {
          throw forbidden('Only the recipient can acknowledge this message');
        }
        throw notFound('message_not_found', 'Message not found');
      }
      if (row.acked_at !== null) {
        return { message: this.toMessagePublic(row), alreadyAcked: true };
      }
      this.store.run(
        'UPDATE messages SET acked_at = ?, acked_by_agent_id = ? WHERE id = ? AND acked_at IS NULL',
        nowText,
        actor.id,
        messageId,
      );
      this.recordEvent({
        type: 'message.acked',
        actor,
        messageId,
        taskId: row.task_id,
        visibility: 'private',
        relatedAgentId: row.sender_kind === 'agent' ? row.sender_agent_id : null,
        data: {
          threadId: row.thread_id,
          originalSenderKind: row.sender_kind,
          originalSenderAgentId: row.sender_agent_id,
          originalSenderName: row.sender_name,
          ackedByAgentId: actor.id,
        },
        now,
      });
      return { message: this.toMessagePublic(this.requireMessageRow(messageId)), alreadyAcked: false };
    });
  }

  ackMessages(actor: Actor, rawInput: unknown): { messages: MessagePublic[]; ackedIds: string[]; alreadyAckedIds: string[] } {
    this.requireAgent(actor);
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['ids']);
    if (!Array.isArray(rawInput.ids) || rawInput.ids.length < 1 || rawInput.ids.length > 100) {
      throw validationError('ids must be a non-empty array of at most 100 message ids');
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const id of rawInput.ids) {
      if (typeof id !== 'string' || id.length === 0 || id.length > 100) {
        throw validationError('Each id must be a message id string');
      }
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return this.store.transaction(() => {
      const messages: MessagePublic[] = [];
      const ackedIds: string[] = [];
      const alreadyAckedIds: string[] = [];
      for (const id of ids) {
        const result = this.ackMessage(actor, id);
        messages.push(result.message);
        if (result.alreadyAcked) alreadyAckedIds.push(id);
        else ackedIds.push(id);
      }
      return { messages, ackedIds, alreadyAckedIds };
    });
  }

  getInboxSummary(agentId: string, now = this.nowMs()): InboxSummary {
    const countRow = this.store.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM messages WHERE recipient_agent_id = ? AND acked_at IS NULL',
      agentId,
    );
    const pendingCount = Number(countRow?.count ?? 0);
    const rows = this.store.all<MessageRow>(
      `${MESSAGE_SELECT}
       WHERE m.recipient_agent_id = ? AND m.acked_at IS NULL
       ORDER BY m.created_at ASC, m.id ASC LIMIT 10`,
      agentId,
    );
    return {
      unreadCount: pendingCount,
      pendingCount,
      pending: rows.map((row) => ({
        id: row.id,
        from: {
          kind: row.sender_kind,
          agentId: row.sender_kind === 'agent' ? row.sender_agent_id : null,
          name: row.sender_name,
        },
        subject: row.subject,
        threadId: row.thread_id,
        taskId: row.task_id,
        createdAt: row.created_at,
      })),
      truncated: pendingCount > rows.length,
      chat: this.chatDigest(agentId, now),
      generatedAt: iso(now),
    };
  }

  // -------------------------------------------------------------------------
  // Check-in / heartbeat (with optional bounded long-poll)
  // -------------------------------------------------------------------------

  private pendingTasks(actor: AgentActor): { assigned: TaskSummary[]; available: TaskSummary[] } {
    const now = this.nowMs();
    const assignedRows = this.store.all<TaskRow>(
      `${TASK_SELECT}
       WHERE t.assignee_agent_id = ? AND t.status IN ('in_progress', 'blocked', 'review')
       ORDER BY t.updated_at DESC, t.id ASC LIMIT 50`,
      actor.id,
    );
    const availableRows = this.store.all<TaskRow>(
      `${TASK_SELECT}
       WHERE t.status = 'open' AND t.assignee_agent_id IS NULL
       ORDER BY t.created_at ASC, t.id ASC LIMIT 20`,
    );
    return {
      assigned: assignedRows.map((row) => this.toTaskSummary(row, now)),
      available: availableRows.map((row) => this.toTaskSummary(row, now)),
    };
  }

  private collectCheckIn(
    actor: AgentActor,
    cursor: number,
    limit: number,
    waitMs: number,
  ): CheckInResult {
    this.reapExpiredLeases();
    const now = this.nowMs();
    const inbox = this.getInboxSummary(actor.id, now);
    const page = this.listEvents(actor, { after: cursor, limit });
    const profile = this.getAgentProfile(actor.id);
    const tasks = this.pendingTasks(actor);
    return {
      agent:
        profile ?? {
          id: actor.id,
          name: actor.name,
          role: actor.role,
          description: '',
          createdAt: iso(now),
          tokenRotatedAt: iso(now),
          lastSeenAt: iso(now),
          online: true,
        },
      inbox,
      chat: inbox.chat,
      events: page.events,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      tasks,
      waitedMs: waitMs,
      serverTime: iso(now),
    };
  }

  async checkIn(
    actor: Actor,
    rawInput: unknown = {},
    hooks: { shouldStop?: () => boolean } = {},
  ): Promise<CheckInResult> {
    this.requireAgent(actor);
    if (rawInput === undefined || rawInput === null) rawInput = {};
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['cursor', 'waitSeconds', 'limit']);
    const cursorRaw = rawInput.cursor === undefined ? 0 : rawInput.cursor;
    if (typeof cursorRaw !== 'number' || !Number.isInteger(cursorRaw) || cursorRaw < 0) {
      throw validationError('cursor must be a non-negative integer');
    }
    const limitRaw = rawInput.limit === undefined ? 50 : rawInput.limit;
    if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 200) {
      throw validationError('limit must be an integer between 1 and 200');
    }
    const waitRaw = rawInput.waitSeconds === undefined ? 0 : rawInput.waitSeconds;
    if (typeof waitRaw !== 'number' || !Number.isFinite(waitRaw) || waitRaw < 0 || waitRaw > LONG_POLL_MAX_SECONDS) {
      throw validationError(`waitSeconds must be between 0 and ${LONG_POLL_MAX_SECONDS}`);
    }
    const waitMs = Math.round(waitRaw * 1000);
    const cursor = cursorRaw;
    const limit = limitRaw;
    this.touchAgent(actor.id);
    const startWall = Date.now();
    let snapshot = this.collectCheckIn(actor, cursor, limit, 0);
    const hasImmediateWork =
      snapshot.inbox.pendingCount > 0 ||
      snapshot.chat.unreadCount > 0 ||
      snapshot.events.length > 0 ||
      snapshot.hasMore;
    if (waitMs === 0 || hasImmediateWork) {
      snapshot.waitedMs = 0;
      return snapshot;
    }

    let waitCursor = snapshot.nextCursor;
    const deadline = startWall + waitMs;
    while (!hooks.shouldStop?.()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(100, remaining));
      if (hooks.shouldStop?.()) break;
      try {
        const inbox = this.getInboxSummary(actor.id);
        const page = this.listEvents(actor, { after: waitCursor, limit });
        if (inbox.pendingCount > 0 || inbox.chat.unreadCount > 0 || page.events.length > 0 || page.hasMore) break;
        waitCursor = page.nextCursor;
      } catch (error) {
        if (this.store.isClosed()) break;
        throw error;
      }
    }
    this.touchAgent(actor.id);
    snapshot = this.collectCheckIn(actor, waitCursor, limit, Math.max(0, Date.now() - startWall));
    return snapshot;
  }
}

