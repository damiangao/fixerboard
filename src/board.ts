import { timingSafeEqualString, canonicalJson, iso, isRecord, newId, randomToken, sha256Hex, sleep } from './util.ts';
import type { Dict } from './util.ts';
import { BoardStore } from './store.ts';
import { ADMIN_TOKEN_HASH_KEY } from './auth.ts';
import { HttpError, conflict, forbidden, notFound, validationError } from './errors.ts';
import type { ChatDigest } from './chat.ts';
import {
  GroupAuthorizationService,
  GROUP_FREEZE_NO_HUMAN,
  TASK_FREEZE_LEVEL_EXCEEDED,
  operatorAuditData,
} from './group-authorization.ts';
import type { GroupLevel } from './group-authorization.ts';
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
export const AUTHORIZATION_LEVELS = ['L1', 'L2', 'L3'] as const;
export type AuthorizationLevel = (typeof AUTHORIZATION_LEVELS)[number];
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
  /** Only for session-authenticated admins; Bearer admins omit it. */
  userId?: string;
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
  authorization_level: AuthorizationLevel;
  responsible_group_id: string | null;
  remaining_work: string;
  resource_refs: string;
  deadline_at: number | null;
  executor_user_id: string | null;
  executor_name: string | null;
  frozen_at: string | null;
  freeze_reason: string | null;
  execution_paused: number;
  changes_requested_reason: string | null;
  changes_requested_at: string | null;
  changes_requested_by_name: string | null;
  group_name: string | null;
  group_level: GroupLevel | null;
  group_frozen_at: string | null;
  group_freeze_reason: string | null;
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
  authorizationLevel: AuthorizationLevel;
  responsibleGroupId: string | null;
  remainingWork: string;
  resourceRefs: string[];
  deadlineAt: string | null;
  executor: { userId: string; name: string } | null;
  frozenAt: string | null;
  freezeReason: string | null;
  executionPaused: boolean;
  /** Outstanding review-to-open return reason; null once resubmitted or closed. */
  changesRequestedReason: string | null;
  changesRequestedAt: string | null;
  changesRequestedByName: string | null;
  executionState: ExecutionState;
  responsibleGroup: {
    id: string;
    name: string | null;
    level: GroupLevel;
    frozen: boolean;
    frozenAt: string | null;
    freezeReason: string | null;
  } | null;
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
  /** 'return' entries carry a review return reason; others are reports. */
  kind: 'note' | 'return';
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

export interface TaskPermissions {
  /** Effective authorized group representative (or legacy ungrouped authority), false when frozen/terminal. */
  canDecide: boolean;
  canApprove: boolean;
  canRequestChanges: boolean;
  canCancel: boolean;
  canChangeFormalStatus: boolean;
  allowedFormalStatuses: TaskStatus[];
  canTakeOver: boolean;
  canReportProgress: boolean;
  canRelease: boolean;
  canToggleBlocked: boolean;
  canClaim: boolean;
  canTransfer: boolean;
}

export type ExecutionState = 'unclaimed' | 'agent' | 'awaiting_takeover' | 'human' | 'frozen' | 'terminal';

// Current-generation interruption metadata for an L3 execution waiting for
// human takeover. Read-only: derived from the server's lease alerts and
// existing business rules, never inferred by the browser from formal status.
export interface TaskExecutionInterruption {
  reason: string;
  detectedAt: string | null;
  previousAgentName: string | null;
  previousHumanName: string | null;
}

export interface TaskDetail extends TaskSummary {
  children: TaskSummary[];
  dependencies: TaskBlocker[];
  blockers: { children: TaskBlocker[]; dependencies: TaskBlocker[] };
  progressLog: ProgressEntry[];
  messages: MessagePublic[];
  permissions: TaskPermissions;
  executionInterruption: TaskExecutionInterruption | null;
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
  kind: 'note' | 'return';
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
  SELECT t.*, a.name AS assignee_name, a.role AS assignee_role,
         g.name AS group_name, g.group_level AS group_level,
         g.frozen_at AS group_frozen_at, g.freeze_reason AS group_freeze_reason
  FROM tasks t
  LEFT JOIN agents a ON a.id = t.assignee_agent_id
  LEFT JOIN chat_conversations g ON g.id = t.responsible_group_id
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
  private readonly groupAuth: GroupAuthorizationService;
  readonly defaultLeaseSeconds: number;

  constructor(store: BoardStore, options: BoardServiceOptions = {}) {
    this.store = store;
    this.now = options.now ?? (() => Date.now());
    this.chatSummaryProvider = options.chatSummary ?? null;
    this.defaultLeaseSeconds = options.defaultLeaseSeconds ?? DEFAULT_LEASE_SECONDS;
    this.groupAuth = new GroupAuthorizationService(store, { now: this.now });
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

  private authorizationLevelValue(value: unknown): AuthorizationLevel {
    if (!AUTHORIZATION_LEVELS.includes(value as AuthorizationLevel)) {
      throw validationError('authorizationLevel must be L1, L2, or L3');
    }
    return value as AuthorizationLevel;
  }

  private remainingWorkValue(value: unknown): string {
    if (typeof value !== 'string') throw validationError('remainingWork must be a string');
    const trimmed = value.trim();
    if (trimmed.length > 4000) throw validationError('remainingWork must be at most 4000 characters');
    return trimmed;
  }

  private resourceRefsValue(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 50) {
      throw validationError('resourceRefs must be an array of at most 50 strings');
    }
    const refs: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string' || item.trim().length === 0 || item.trim().length > 500) {
        throw validationError('Each resourceRefs entry must be a non-empty string of at most 500 characters');
      }
      refs.push(item.trim());
    }
    return refs;
  }

  private deadlineValue(value: unknown): number | null {
    if (value === null || value === '') return null;
    if (typeof value === 'number') {
      // Date's representable range is +/-8.64e15 ms; larger safe integers
      // would make iso() throw RangeError on later reads.
      if (!Number.isSafeInteger(value) || value < 0 || !Number.isFinite(new Date(value).getTime())) {
        throw validationError('deadlineAt must be an ISO date string or epoch milliseconds within the valid date range');
      }
      return value;
    }
    if (typeof value !== 'string') throw validationError('deadlineAt must be an ISO date string or epoch milliseconds');
    const parsed = Date.parse(value.trim());
    if (!Number.isFinite(parsed) || parsed < 0 || !Number.isFinite(new Date(parsed).getTime())) {
      throw validationError('deadlineAt must be a valid date');
    }
    return parsed;
  }

  private parseResourceRefs(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
    } catch {
      return [];
    }
    return [];
  }

  private isL3(row: Pick<TaskRow, 'authorization_level'>): boolean {
    return row.authorization_level === 'L3';
  }

  private leaseActiveFor(row: TaskRow, now: number): boolean {
    if (row.frozen_at !== null) return false;
    if (row.lease_expires_at === null || row.lease_expires_at <= now || row.lease_token === null) return false;
    if (row.assignee_agent_id === null) return false;
    if (this.isL3(row)) return row.executor_user_id === null;
    return row.status === 'in_progress' || row.status === 'blocked';
  }

  // One authoritative execution classification shared by list cards and
  // detail. Freezing and terminal closure take precedence over execution
  // details; only a lost current L3 generation awaiting a human is
  // 'awaiting_takeover', so explicit release, first-claim tasks, and L1/L2
  // work never masquerade as human-takeover interruptions.
  private executionStateFor(row: TaskRow, now: number): ExecutionState {
    if (TERMINAL_STATUSES.has(row.status)) return 'terminal';
    if (row.frozen_at !== null) return 'frozen';
    if (this.isL3(row)) {
      if (row.executor_user_id !== null) return 'human';
      if (this.isL3AwaitingTakeover(row)) return 'awaiting_takeover';
    }
    if (row.assignee_agent_id !== null && this.leaseActiveFor(row, now)) return 'agent';
    return 'unclaimed';
  }

  private assertTaskNotFrozen(row: TaskRow): void {
    if (row.frozen_at !== null) {
      throw conflict(
        'task_frozen',
        'Task is frozen with its responsible group; an admin must transfer it or downgrade/restore the group first',
        {
          taskId: row.id,
          frozenAt: row.frozen_at,
          freezeReason: row.freeze_reason,
          responsibleGroupId: row.responsible_group_id,
        },
      );
    }
  }

  private assertTaskGroupWritable(row: TaskRow): void {
    if (row.responsible_group_id) {
      this.groupAuth.assertTaskGroupWritable(row.responsible_group_id, row.authorization_level);
    }
  }

  // Trusted human: a session-authenticated person (member or session admin).
  // The bearer admin credential intentionally yields no trusted human.
  private trustedHuman(actor: Actor): { userId: string; username: string; memberKey: string } | null {
    if (actor.kind === 'member') {
      const row = this.store.get<{ status: string }>('SELECT status FROM users WHERE id = ?', actor.userId);
      if (!row || row.status !== 'active') return null;
      return { userId: actor.userId, username: actor.name, memberKey: actor.actorId };
    }
    if (actor.kind === 'admin' && actor.userId) {
      const row = this.store.get<{ username: string; status: string }>(
        'SELECT username, status FROM users WHERE id = ?',
        actor.userId,
      );
      if (!row || row.status !== 'active') return null;
      return { userId: actor.userId, username: row.username, memberKey: 'admin' };
    }
    return null;
  }

  private isWorkspaceAdminHuman(userId: string): boolean {
    const user = this.store.get<{ role: string; status: string }>(
      'SELECT role, status FROM users WHERE id = ?',
      userId,
    );
    return Boolean(user && user.role === 'admin' && user.status === 'active');
  }

  /**
   * Human business authority for a task. Grouped tasks require an explicit
   * effective authorized human representative of that group; ungrouped tasks
   * keep the legacy session-admin rule. Admin membership, admin bearer
   * tokens, ordinary group membership, and offline humans never substitute.
   */
  private requireAuthorizedHuman(
    row: TaskRow,
    actor: Actor,
  ): { userId: string; username: string; memberKey: string } {
    const human = this.trustedHuman(actor);
    if (!human) throw forbidden('This operation requires a signed-in human (session); bearer tokens cannot substitute');
    if (row.responsible_group_id) {
      if (!this.groupAuth.isEffectiveHumanRepresentative(row.responsible_group_id, human.userId)) {
        throw forbidden('This operation requires an effective authorized human representative of the responsible group');
      }
      return human;
    }
    if (!this.isWorkspaceAdminHuman(human.userId)) {
      throw forbidden('This operation requires an admin human when no responsible group is set');
    }
    return human;
  }

  private decisionAuthorityFor(
    row: TaskRow,
    actor: Actor,
  ):
    | { kind: 'human'; userId: string; username: string; name: string; memberKey: string }
    | { kind: 'agent'; agentId: string; name: string }
    | { kind: 'admin'; name: string } {
    if (row.responsible_group_id) {
      if (row.authorization_level === 'L1') {
        if (actor.kind === 'agent' && this.groupAuth.isEffectiveAgentRepresentative(row.responsible_group_id, actor.id)) {
          return { kind: 'agent', agentId: actor.id, name: actor.name };
        }
        const human = this.trustedHuman(actor);
        if (human && this.groupAuth.isEffectiveHumanRepresentative(row.responsible_group_id, human.userId)) {
          return {
            kind: 'human',
            userId: human.userId,
            username: human.username,
            name: human.username,
            memberKey: human.memberKey,
          };
        }
        throw forbidden('This operation requires an explicitly authorized representative of the responsible group');
      }
      const human = this.requireAuthorizedHuman(row, actor);
      return {
        kind: 'human',
        userId: human.userId,
        username: human.username,
        name: human.username,
        memberKey: human.memberKey,
      };
    }
    if (row.authorization_level === 'L1') {
      if (actor.kind !== 'admin') {
        throw forbidden('L1 decisions require the board admin when no responsible group is set');
      }
      return { kind: 'admin', name: actor.name };
    }
    const human = this.requireAuthorizedHuman(row, actor);
    return {
      kind: 'human',
      userId: human.userId,
      username: human.username,
      name: human.username,
      memberKey: human.memberKey,
    };
  }

  /**
   * Human-readable authorized decider for transition/reopen error messages,
   * matching the level and responsible-group authorization rules.
   */
  private deciderDescription(row: TaskRow): string {
    if (!row.responsible_group_id) {
      return row.authorization_level === 'L1' ? 'an admin' : 'a signed-in admin';
    }
    return row.authorization_level === 'L1'
      ? 'an explicitly authorized group representative (human or agent)'
      : 'an effective authorized human group representative';
  }

  private decisionAuthorityIfAny(row: TaskRow, actor: Actor): ReturnType<BoardService['decisionAuthorityFor']> | null {
    try {
      return this.decisionAuthorityFor(row, actor);
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) return null;
      throw error;
    }
  }

  private humanExecutionReporterIfAllowed(row: TaskRow, actor: Actor): { userId: string; username: string; memberKey: string } | null {
    if (row.executor_user_id === null) return null;
    const human = this.trustedHuman(actor);
    if (!human || human.userId !== row.executor_user_id) return null;
    if (row.responsible_group_id && !this.groupAuth.isEffectiveHumanRepresentative(row.responsible_group_id, human.userId)) {
      return null;
    }
    return human;
  }

  // L3 execution reports belong to the execution owner. For grouped tasks the
  // human executor must also remain an active, authorized representative and
  // group member, so leaving, revocation, or account disable cuts off reports
  // immediately even when another representative remains.
  private requireHumanExecutionReporter(row: TaskRow, actor: Actor): { userId: string; username: string; memberKey: string } {
    if (row.executor_user_id === null) {
      throw forbidden('L3 execution reports require the active agent lease; only the current human executor may report after takeover');
    }
    const human = this.humanExecutionReporterIfAllowed(row, actor);
    if (!human) {
      throw forbidden('Only the current, still-authorized human executor can update L3 execution reports');
    }
    return human;
  }

  // A lost L3 generation awaiting human takeover is not claimable again:
  // reaping records exactly one alert for the lost generation until a human
  // takes over (which sets executor_user_id) or an explicit release clears it.
  private isL3AwaitingTakeover(row: TaskRow): boolean {
    if (!this.isL3(row) || row.executor_user_id !== null || row.lease_generation === 0) return false;
    const alert = this.store.get<{ lease_generation: number }>(
      'SELECT lease_generation FROM task_lease_alerts WHERE task_id = ? AND lease_generation = ?',
      row.id,
      row.lease_generation,
    );
    return alert !== undefined;
  }

  private executionInterruptionFor(row: TaskRow): TaskExecutionInterruption | null {
    if (!this.isL3(row) || row.executor_user_id !== null || row.lease_generation === 0) return null;
    const alert = this.store.get<{
      reason: string;
      created_at: string;
      previous_assignee_name: string | null;
      previous_executor_name: string | null;
    }>(
      `SELECT reason, created_at, previous_assignee_name, previous_executor_name
       FROM task_lease_alerts WHERE task_id = ? AND lease_generation = ?`,
      row.id,
      row.lease_generation,
    );
    if (!alert) return null;
    return {
      reason: alert.reason,
      detectedAt: alert.created_at,
      previousAgentName: alert.previous_assignee_name,
      previousHumanName: alert.previous_executor_name,
    };
  }

  private leaseExpiredDataFor(taskId: string, generation: number): Dict | null {
    const rows = this.store.all<{ data_json: string }>(
      "SELECT data_json FROM events WHERE task_id = ? AND type = 'task.lease_expired' ORDER BY id DESC",
      taskId,
    );
    for (const row of rows) {
      try {
        const data = JSON.parse(row.data_json) as unknown;
        if (isRecord(data) && Number(data.leaseGeneration) === generation) return data;
      } catch {
        // Ignore malformed historical event data.
      }
    }
    const alert = this.store.get<{
      previous_assignee_agent_id: string | null;
      previous_assignee_name: string | null;
      previous_executor_user_id: string | null;
      previous_executor_name: string | null;
    }>(
      `SELECT previous_assignee_agent_id, previous_assignee_name, previous_executor_user_id, previous_executor_name
       FROM task_lease_alerts WHERE task_id = ? AND lease_generation = ?`,
      taskId,
      generation,
    );
    if (!alert) return null;
    return {
      leaseGeneration: generation,
      previousAssigneeId: alert.previous_assignee_agent_id,
      previousAssigneeName: alert.previous_assignee_name,
      previousExecutorUserId: alert.previous_executor_user_id,
      previousExecutorName: alert.previous_executor_name,
    };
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
      // L3 decouples execution from formal status: any non-terminal status
      // with an expired lease is reaped (formal status kept). L1/L2 keep the
      // legacy in_progress/blocked filter and return to open.
      const rows = this.store.all<TaskRow & { assignee_name: string | null }>(
        `${TASK_SELECT}
         WHERE t.lease_expires_at IS NOT NULL
           AND t.lease_expires_at <= ?
           AND t.lease_token IS NOT NULL
           AND t.assignee_agent_id IS NOT NULL
           AND ((t.authorization_level IN ('L1', 'L2') AND t.status IN ('in_progress', 'blocked'))
                OR (t.authorization_level = 'L3' AND t.status NOT IN ('done', 'cancelled')))
           AND t.executor_user_id IS NULL
           AND t.frozen_at IS NULL`,
        now,
      );
      let reaped = 0;
      for (const row of rows) {
        const l3 = this.isL3(row);
        const result = this.store.run(
          l3
            ? `UPDATE tasks
               SET assignee_agent_id = NULL, claimed_at = NULL,
                   lease_expires_at = NULL, lease_seconds = NULL, lease_token = NULL,
                   execution_paused = 0, updated_at = ?
               WHERE id = ? AND lease_expires_at = ? AND lease_token IS NOT NULL AND assignee_agent_id IS NOT NULL
                 AND frozen_at IS NULL`
            : `UPDATE tasks
               SET status = 'open', assignee_agent_id = NULL, claimed_at = NULL,
                   lease_expires_at = NULL, lease_seconds = NULL, lease_token = NULL,
                   execution_paused = 0, updated_at = ?
               WHERE id = ? AND status IN ('in_progress', 'blocked') AND lease_expires_at = ?
                 AND frozen_at IS NULL`,
          iso(now),
          row.id,
          row.lease_expires_at,
        );
        if (result.changes > 0) {
          reaped += 1;
          // Exactly one lost-lease alert per generation; repeated scans after
          // clearing see no lease and cannot re-alert.
          this.store.run(
            `INSERT OR IGNORE INTO task_lease_alerts (
               task_id, lease_generation, created_at, reason,
               previous_assignee_agent_id, previous_assignee_name
             ) VALUES (?, ?, ?, 'expired', ?, ?)`,
            row.id,
            row.lease_generation,
            iso(now),
            row.assignee_agent_id,
            row.assignee_name,
          );
          this.recordEvent({
            type: 'task.lease_expired',
            actor: { kind: 'system', id: null, name: 'system' },
            taskId: row.id,
            visibility: 'board',
            data: {
              previousStatus: row.status,
              formalStatus: row.status,
              authorizationLevel: row.authorization_level,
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
      leaseActive: this.leaseActiveFor(row, now),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      submittedAt: row.submitted_at,
      completedAt: row.completed_at,
      completedByName: row.completed_by_name,
      authorizationLevel: row.authorization_level,
      responsibleGroupId: row.responsible_group_id,
      remainingWork: row.remaining_work ?? '',
      resourceRefs: this.parseResourceRefs(row.resource_refs),
      deadlineAt: row.deadline_at !== null && row.deadline_at !== undefined ? iso(row.deadline_at) : null,
      executor: row.executor_user_id ? { userId: row.executor_user_id, name: row.executor_name ?? 'unknown' } : null,
      frozenAt: row.frozen_at,
      freezeReason: row.freeze_reason,
      executionPaused: Number(row.execution_paused) === 1,
      changesRequestedReason: row.changes_requested_reason ?? null,
      changesRequestedAt: row.changes_requested_at ?? null,
      changesRequestedByName: row.changes_requested_by_name ?? null,
      executionState: this.executionStateFor(row, now),
      responsibleGroup: row.responsible_group_id
        ? {
            id: row.responsible_group_id,
            name: row.group_name ?? null,
            level: row.group_level ?? 'G1',
            frozen: row.group_frozen_at !== null && row.group_frozen_at !== undefined,
            frozenAt: row.group_frozen_at ?? null,
            freezeReason: row.group_freeze_reason ?? null,
          }
        : null,
      ...counts,
      dependenciesReady: counts.unfinishedDependencyCount === 0,
      completionReady: counts.unfinishedChildrenCount === 0 && counts.unfinishedDependencyCount === 0,
    };
  }

  private taskProgressLog(taskId: string): ProgressEntry[] {
    const rows = this.store.all<ProgressRow>(
      `SELECT id, actor_kind, actor_agent_id, actor_name, message, progress, kind, created_at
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
        kind: row.kind === 'return' ? 'return' : 'note',
        createdAt: row.created_at,
      }));
  }

  private taskGroupQualified(row: TaskRow): boolean {
    if (!row.responsible_group_id) return true;
    try {
      this.groupAuth.assertTaskGroupWritable(row.responsible_group_id, row.authorization_level);
      return true;
    } catch (error) {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404 || error.status === 409)) return false;
      throw error;
    }
  }

  private taskPermissions(row: TaskRow, actor: Actor, now: number, completionReady: boolean): TaskPermissions {
    const terminal = TERMINAL_STATUSES.has(row.status);
    const frozen = row.frozen_at !== null;
    const l3 = this.isL3(row);
    const isAdmin = actor.kind === 'admin';
    const authority = !terminal && !frozen ? this.decisionAuthorityIfAny(row, actor) : null;
    const canDecide = !terminal && !frozen && authority !== null && this.taskGroupQualified(row);
    const canApprove = canDecide && row.status === 'review' && completionReady;
    const canRequestChanges = canDecide && row.status === 'review';
    const canCancel = canDecide;
    const allowedFormalStatuses: TaskStatus[] = [];
    if (l3 && canDecide) {
      for (const candidate of TASK_STATUSES) {
        if (candidate === row.status) continue;
        // Mirror humanTransition: formal done requires review first and
        // review/done require all completion gates to be clear.
        if (candidate === 'done' && row.status !== 'review') continue;
        if ((candidate === 'review' || candidate === 'done') && !completionReady) continue;
        allowedFormalStatuses.push(candidate);
      }
    }
    const canChangeFormalStatus = l3 && canDecide && allowedFormalStatuses.length > 0;
    const canTakeOver =
      l3 && canDecide && !frozen && !this.leaseActiveFor(row, now) && this.isL3AwaitingTakeover(row);
    let canReportProgress = false;
    if (!terminal && !frozen && this.taskGroupQualified(row)) {
      if (l3) {
        if (row.executor_user_id !== null) {
          canReportProgress = this.humanExecutionReporterIfAllowed(row, actor) !== null;
        } else if (this.leaseActiveFor(row, now)) {
          canReportProgress = actor.kind === 'agent' && actor.id === row.assignee_agent_id;
        }
      } else if (isAdmin) {
        canReportProgress = true;
      } else if (actor.kind === 'agent') {
        canReportProgress = this.leaseActiveFor(row, now) && actor.id === row.assignee_agent_id;
      }
    }
    // Non-holder (admin) release on grouped tasks requires the same
    // representative authority as a formal decision; ungrouped tasks keep
    // the legacy admin release. The agent holder branch is unchanged.
    const adminReleaseAllowed = isAdmin
      && (!row.responsible_group_id || this.decisionAuthorityIfAny(row, actor) !== null);
    const canRelease = !terminal && !frozen && (
      (adminReleaseAllowed && (l3 ? row.assignee_agent_id !== null : row.status === 'in_progress' || row.status === 'blocked'))
      || (actor.kind === 'agent' && actor.id === row.assignee_agent_id && this.leaseActiveFor(row, now))
    );
    const canToggleBlocked = !terminal && !frozen && isAdmin && !l3 && !row.responsible_group_id
      && (row.status === 'in_progress' || row.status === 'blocked');
    let canClaim = false;
    if (actor.kind === 'agent' && !terminal && !frozen && row.executor_user_id === null && !this.leaseActiveFor(row, now)) {
      if (this.taskGroupQualified(row)) {
        if (l3) {
          canClaim = ['open', 'in_progress', 'blocked'].includes(row.status) && !this.isL3AwaitingTakeover(row);
        } else {
          canClaim = row.status === 'open'
            || (Number(row.execution_paused) === 1 && (row.status === 'in_progress' || row.status === 'blocked'));
        }
      }
    }
    const canTransfer = isAdmin && !terminal && frozen;
    return {
      canDecide,
      canApprove,
      canRequestChanges,
      canCancel,
      canChangeFormalStatus,
      allowedFormalStatuses,
      canTakeOver,
      canReportProgress,
      canRelease,
      canToggleBlocked,
      canClaim,
      canTransfer,
    };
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
      permissions: this.taskPermissions(row, actor, now, summary.completionReady),
      executionInterruption: summary.executionState === 'awaiting_takeover'
        ? this.executionInterruptionFor(row)
        : null,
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
      authorizationLevel?: string;
      responsibleGroupId?: string;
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
        // Unassigned excludes frozen tasks and L3 generations awaiting human
        // takeover; execution_paused L1/L2 tasks remain resumable candidates.
        where.push(`t.assignee_agent_id IS NULL AND t.executor_user_id IS NULL AND t.frozen_at IS NULL
          AND (t.responsible_group_id IS NULL OR EXISTS (
            SELECT 1 FROM chat_conversations c WHERE c.id = t.responsible_group_id
              AND c.frozen_at IS NULL
              AND (CASE c.group_level WHEN 'G3' THEN 3 WHEN 'G2' THEN 2 ELSE 1 END)
                >= (CASE t.authorization_level WHEN 'L3' THEN 3 WHEN 'L2' THEN 2 ELSE 1 END)
          ))
          AND NOT (t.authorization_level = 'L3' AND t.lease_generation > 0 AND EXISTS (
            SELECT 1 FROM task_lease_alerts a WHERE a.task_id = t.id AND a.lease_generation = t.lease_generation
          ))`);
      } else {
        where.push('t.assignee_agent_id = ?');
        params.push(filters.assignee);
      }
    }
    if (filters.authorizationLevel !== undefined && filters.authorizationLevel !== '') {
      const level = filters.authorizationLevel as AuthorizationLevel;
      if (!AUTHORIZATION_LEVELS.includes(level)) throw validationError(`Invalid authorization level: ${filters.authorizationLevel}`);
      where.push('t.authorization_level = ?');
      params.push(level);
    }
    if (filters.responsibleGroupId !== undefined && filters.responsibleGroupId !== '') {
      where.push('t.responsible_group_id = ?');
      params.push(filters.responsibleGroupId);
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
    this.assertAllowedKeys(rawInput, [
      'kind', 'title', 'description', 'priority', 'parentId', 'dependsOn',
      'authorizationLevel', 'responsibleGroupId', 'remainingWork', 'resourceRefs', 'deadlineAt',
    ]);
    // Authorization never derives from priority: omitted means legacy L1.
    const authorizationLevel: AuthorizationLevel =
      rawInput.authorizationLevel === undefined ? 'L1' : this.authorizationLevelValue(rawInput.authorizationLevel);
    let responsibleGroupId: string | null = null;
    if (rawInput.responsibleGroupId !== undefined && rawInput.responsibleGroupId !== null && rawInput.responsibleGroupId !== '') {
      if (typeof rawInput.responsibleGroupId !== 'string' || rawInput.responsibleGroupId.length > 100) {
        throw validationError('responsibleGroupId must be a group conversation id string');
      }
      responsibleGroupId = rawInput.responsibleGroupId;
    }
    const remainingWork = rawInput.remainingWork === undefined ? '' : this.remainingWorkValue(rawInput.remainingWork);
    const resourceRefs = rawInput.resourceRefs === undefined ? [] : this.resourceRefsValue(rawInput.resourceRefs);
    const deadlineAt = rawInput.deadlineAt === undefined ? null : this.deadlineValue(rawInput.deadlineAt);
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
        if (parent.frozen_at !== null) this.assertTaskNotFrozen(parent);
      }
      for (const depId of dependsOn) {
        const dep = this.store.get<{ id: string }>('SELECT id FROM tasks WHERE id = ?', depId);
        if (!dep) throw notFound('task_not_found', `Dependency task not found: ${depId}`, { dependencyId: depId });
      }
      if (responsibleGroupId) this.groupAuth.assertGroupCanAcceptTask(responsibleGroupId, authorizationLevel);

      const now = this.nowMs();
      const nowText = iso(now);
      const taskId = newId('tsk');
      this.store.run(
        `INSERT INTO tasks (
           id, kind, title, description, status, priority, progress, parent_id,
           created_by_kind, created_by_agent_id, created_by_name,
           assignee_agent_id, claimed_at, lease_expires_at, lease_seconds, lease_token, lease_generation,
           created_at, updated_at, submitted_at, completed_at, completed_by_name,
           authorization_level, responsible_group_id, remaining_work, resource_refs, deadline_at,
           executor_user_id, executor_name
         ) VALUES (?, ?, ?, ?, 'open', ?, 0, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 0, ?, ?, NULL, NULL, NULL,
                   ?, ?, ?, ?, ?, NULL, NULL)`,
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
        authorizationLevel,
        responsibleGroupId,
        remainingWork,
        JSON.stringify(resourceRefs),
        deadlineAt,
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
        data: { kind, title, parentId, dependsOn, authorizationLevel, responsibleGroupId, remainingWork, resourceRefs, deadlineAt: deadlineAt !== null ? iso(deadlineAt) : null },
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
    if (!this.leaseActiveFor(row, now)) {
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
   * L3 formal-status transitions owned by an authorized human. Execution
   * (assignee/lease) and the executor's last reported progress are preserved:
   * a formal switch alone never rewrites execution reports. Terminal moves
   * clear the lease but keep execution history and human executor for audit.
   * Formal done requires review first.
   */
  private humanTransition(
    row: TaskRow,
    desired: TaskStatus,
    actorName: string,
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
    if (desired === row.status) {
      return {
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
    }
    if (desired === 'done' && row.status !== 'review') {
      throw conflict('invalid_transition', `L3 formal done requires review first; cannot move ${row.status} to done`, {
        from: row.status,
        to: desired,
      });
    }
    if (desired === 'review' || desired === 'done') this.assertCompletionReady(row.id);
    if (desired === 'done') {
      return {
        status: 'done', assigneeAgentId: row.assignee_agent_id, claimedAt: row.claimed_at,
        leaseExpiresAt: null, leaseSeconds: null, leaseToken: null,
        submittedAt: row.submitted_at, completedAt: nowText, completedByName: actorName,
        progress: row.progress, changed: true,
      };
    }
    if (desired === 'cancelled') {
      return {
        status: 'cancelled', assigneeAgentId: row.assignee_agent_id, claimedAt: row.claimed_at,
        leaseExpiresAt: null, leaseSeconds: null, leaseToken: null,
        submittedAt: row.submitted_at, completedAt: nowText, completedByName: actorName,
        progress: row.progress, changed: true,
      };
    }
    if (desired === 'review') {
      return {
        status: 'review', assigneeAgentId: row.assignee_agent_id, claimedAt: row.claimed_at,
        leaseExpiresAt: row.lease_expires_at, leaseSeconds: row.lease_seconds, leaseToken: row.lease_token,
        submittedAt: nowText, completedAt: row.completed_at, completedByName: row.completed_by_name,
        progress: row.progress, changed: true,
      };
    }
    // open / in_progress / blocked: keep execution; leaving review clears the marker.
    return {
      status: desired, assigneeAgentId: row.assignee_agent_id, claimedAt: row.claimed_at,
      leaseExpiresAt: row.lease_expires_at, leaseSeconds: row.lease_seconds, leaseToken: row.lease_token,
      submittedAt: row.status === 'review' ? null : row.submitted_at,
      completedAt: row.status === 'review' ? null : row.completed_at,
      completedByName: row.status === 'review' ? null : row.completed_by_name,
      progress: row.progress, changed: true,
    };
  }

  /**
   * Strict admin transition table. Locked tasks require review before done.
   * Returns the updated status fields; metadata/progress fields are handled by caller.
   */
  private adminTransition(
    actorName: string,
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
          completedByName: actorName,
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
          completedByName: actorName,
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
          completedByName: actorName,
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
          completedByName: actorName,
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
    this.assertAllowedKeys(rawInput, [
      'title', 'description', 'priority', 'status', 'progress', 'note', 'leaseToken', 'expectedLeaseGeneration',
      'responsibleGroupId', 'remainingWork', 'resourceRefs', 'deadlineAt', 'changesRequestedReason',
    ]);
    const hasExpectedLeaseGeneration = rawInput.expectedLeaseGeneration !== undefined;
    const hasTitle = rawInput.title !== undefined;
    const hasDescription = rawInput.description !== undefined;
    const hasPriority = rawInput.priority !== undefined;
    const hasStatus = rawInput.status !== undefined;
    const hasProgress = rawInput.progress !== undefined;
    const hasNote = rawInput.note !== undefined;
    const hasGroup = rawInput.responsibleGroupId !== undefined;
    const hasRemaining = rawInput.remainingWork !== undefined;
    const hasResources = rawInput.resourceRefs !== undefined;
    const hasDeadline = rawInput.deadlineAt !== undefined;
    const hasLeaseToken = rawInput.leaseToken !== undefined;
    if (!hasTitle && !hasDescription && !hasPriority && !hasStatus && !hasProgress && !hasNote && !hasGroup && !hasRemaining && !hasResources && !hasDeadline) {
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
    // Reasons are trimmed non-empty; whether they are required (or rejected)
    // depends on the actual transition and is enforced inside the transaction.
    const returnReason = rawInput.changesRequestedReason !== undefined
      ? this.requiredString(rawInput.changesRequestedReason, 'changesRequestedReason', 4000)
      : undefined;
    const groupValue = hasGroup ? rawInput.responsibleGroupId : undefined;
    let groupId: string | null | undefined;
    if (hasGroup) {
      if (groupValue === null || groupValue === '') groupId = null;
      else if (typeof groupValue !== 'string' || groupValue.length > 100) throw validationError('responsibleGroupId must be a group conversation id string or null');
      else groupId = groupValue;
    }
    const remaining = hasRemaining ? this.remainingWorkValue(rawInput.remainingWork) : undefined;
    const resourceRefs = hasResources ? this.resourceRefsValue(rawInput.resourceRefs) : undefined;
    const deadline = hasDeadline ? this.deadlineValue(rawInput.deadlineAt) : undefined;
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
    const hasReport = hasStatus || hasProgress || hasNote || hasRemaining || hasResources;
    const hasExecutionReport = hasProgress || hasNote || hasRemaining || hasResources;
    if (hasReport && hasLeaseToken) {
      // Validate shape now; admin/human callers may omit it, agents must supply it below.
      this.leaseTokenValue(rawInput.leaseToken, false);
    }

    this.store.transaction(() => {
      this.reapExpiredLeases();
      const now = this.nowMs();
      const nowText = iso(now);
      const row = this.requireTaskRow(taskId);
      if (TERMINAL_STATUSES.has(row.status)) throw conflict('terminal_task', 'Done or cancelled tasks are immutable');
      this.assertTaskNotFrozen(row);
      this.assertTaskGroupWritable(row);
      if (expectedLeaseGeneration !== undefined && expectedLeaseGeneration !== row.lease_generation) {
        throw conflict(
          'stale_lease_generation',
          'Task lease generation has changed; refresh the task before updating it',
          { status: row.status, leaseGeneration: row.lease_generation, expectedLeaseGeneration },
        );
      }

      const l3 = this.isL3(row);
      const l2 = row.authorization_level === 'L2';
      // Responsible-group changes are their own authorization boundary on
      // grouped tasks at any level; only ungrouped L1 keeps the legacy
      // metadata permission for the field (including unbinding to a group).
      const hasPlainMeta = hasTitle || hasDescription || hasPriority || hasDeadline;
      const legacyGroupMeta = hasGroup && !l2 && !l3 && !row.responsible_group_id;
      if ((hasPlainMeta || legacyGroupMeta) && actor.kind !== 'admin') {
        if (row.created_by_agent_id !== storedActorId(actor)) {
          throw forbidden('Only the task creator or admin can edit task details');
        }
        if (row.status === 'review') {
          throw conflict(
            'invalid_transition',
            `Only an admin can edit task details while the task is in review; ask ${this.deciderDescription(row)} to return it to open`,
            { status: row.status },
          );
        }
      }
      const groupChanged = hasGroup && groupId !== row.responsible_group_id;
      // Responsible-group reassignment and formal status changes are
      // separate authorization boundaries: the status authority above
      // is evaluated against the pre-change group, so the same PATCH
      // must never do both. Each change stays legitimate on its own
      // (group-only or status-only); a no-op status equal to the
      // current formal status is not a status change and stays allowed.
      if (groupChanged && hasStatus && status !== undefined && status !== row.status) {
        throw conflict(
          'group_and_status_mixed',
          'Responsible group and formal status cannot be changed in the same request; submit them separately',
          { fromGroupId: row.responsible_group_id, toGroupId: groupId ?? null, fromStatus: row.status, toStatus: status },
        );
      }
      let groupChanger: { userId: string; username: string; memberKey: string } | null = null;
      if (groupChanged && row.responsible_group_id) {
        // Already-grouped tasks: changing or clearing the responsible group
        // requires the current group's effective representative (human, or
        // agent for grouped L1), never a bare admin identity. Ungrouped
        // tasks keep the legacy rule above.
        const authority = this.decisionAuthorityFor(row, actor);
        if (authority.kind === 'human') {
          groupChanger = { userId: authority.userId, username: authority.username, memberKey: authority.memberKey };
        }
      } else if (groupChanged && (l2 || l3)) {
        groupChanger = this.requireAuthorizedHuman(row, actor);
      }
      // Target group capacity/qualification is validated for creation,
      // ordinary reassignment, and frozen governance transfer alike.
      if (hasGroup && groupId && groupChanged) {
        this.groupAuth.assertGroupCanAcceptTask(groupId, row.authorization_level);
      }

      let humanForStatus: { userId: string; username: string; memberKey: string; representative?: boolean } | null = null;
      // Ungrouped L2 keeps legacy human-owned completion decisions. Grouped
      // L1/L2 moves are owned by explicitly authorized representatives; the
      // old admin membership fallback is gone.
      const l2CompletionDecision =
        !row.responsible_group_id && l2 && status !== undefined && status !== row.status &&
        (status === 'done' || status === 'cancelled' || (row.status === 'review' && status === 'open'));
      if (l2CompletionDecision) {
        humanForStatus = this.requireAuthorizedHuman(row, actor);
      }

      if (actor.kind === 'agent') {
        if (hasReport) {
          if (hasStatus && status !== undefined && !AGENT_STATUS_TARGETS.has(status)) {
            throw forbidden(l3 ? 'Agents may only report in_progress, blocked, or review' : 'Agents may only set status to in_progress, blocked, or review');
          }
          const leaseToken = this.leaseTokenValue(rawInput.leaseToken, true);
          this.requireAgentLease(row, actor, leaseToken, now);
        }
      } else if (l3) {
        // L3 splits formal-status decisions from execution reports: formal
        // fields require an authorized effective human representative (or
        // session admin for ungrouped tasks); report fields require the
        // current still-authorized human executor.
        if (hasStatus) {
          humanForStatus = { ...this.requireAuthorizedHuman(row, actor), ...(row.responsible_group_id ? { representative: true } : {}) };
        }
        if (hasExecutionReport) {
          this.requireHumanExecutionReporter(row, actor);
        }
      } else if (row.responsible_group_id) {
        // Grouped L1/L2: effective human representatives own formal changes.
        if (hasStatus && status !== undefined && status !== row.status) {
          const authority = this.decisionAuthorityFor(row, actor);
          if (authority.kind !== 'human') {
            throw forbidden('This operation requires an effective authorized human representative');
          }
          humanForStatus = {
            userId: authority.userId,
            username: authority.username,
            memberKey: authority.memberKey,
            representative: true,
          };
          if (hasExecutionReport) {
            throw forbidden('Authorized representative decisions cannot also update execution report fields');
          }
        } else if (actor.kind === 'member' && hasReport) {
          throw forbidden('Regular members cannot change task status or progress');
        }
      } else if (!l3 && hasReport) {
        // Ungrouped L1/L2 legacy rules (session-admin completion decisions
        // on L2, bearer-admin in-flight legacy moves, admin L1 operations).
        if (actor.kind === 'member') {
          if (!l2CompletionDecision) {
            throw forbidden('Regular members cannot change task status or progress');
          }
          if (hasExecutionReport) {
            throw forbidden('Authorized completion decisions cannot also update execution report fields');
          }
        }
      }

      // A review-to-open return is the only transition that accepts (and
      // requires) a reason; supplying one anywhere else is rejected so the
      // reason can never be silently dropped. This runs after the authority
      // checks above so unauthorized callers still see 403, not 400.
      const isReturnToOpen = status !== undefined && status === 'open' && row.status === 'review';
      if (isReturnToOpen && returnReason === undefined) {
        throw validationError('changesRequestedReason is required when returning a task in review to open');
      }
      if (!isReturnToOpen && returnReason !== undefined) {
        throw validationError('changesRequestedReason is only allowed when returning a task in review to open');
      }

      let nextTitle = row.title;
      let nextDescription = row.description;
      let nextPriority = row.priority;
      let nextGroup = row.responsible_group_id;
      let nextRemaining = row.remaining_work ?? '';
      let nextResourceRefsJson = row.resource_refs ?? '[]';
      let nextDeadline = row.deadline_at;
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
      if (hasGroup && groupId !== row.responsible_group_id) {
        nextGroup = groupId as string | null;
        updatedFields.push('responsibleGroupId');
      }
      if (hasRemaining && remaining !== nextRemaining) {
        nextRemaining = remaining as string;
        updatedFields.push('remainingWork');
      }
      if (hasResources && JSON.stringify(resourceRefs) !== row.resource_refs) {
        nextResourceRefsJson = JSON.stringify(resourceRefs);
        updatedFields.push('resourceRefs');
      }
      if (hasDeadline && deadline !== row.deadline_at) {
        nextDeadline = deadline as number | null;
        updatedFields.push('deadlineAt');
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
      let l3ReportSubmit = false;
      let effectiveNote = note;

      // L3 agent status is always a report, even when it equals the current
      // formal status (for example a human already set review and the lease
      // is still active); handle it before the formal-change condition.
      if (l3 && actor.kind === 'agent' && status !== undefined) {
        if (status === 'review') {
          nextProgress = 100;
          l3ReportSubmit = true;
          effectiveNote = note ?? 'Submitted for human decision';
        } else {
          effectiveNote = note ?? `Agent reported ${status}`;
        }
      }

      if (status !== undefined && status !== row.status) {
        if (!l3) {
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
          } else if (humanForStatus) {
            const transition = this.adminTransition(humanForStatus.username, row, status, now, nowText);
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
          } else if (actor.kind === 'admin') {
            const transition = this.adminTransition(actor.name, row, status, now, nowText);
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
        } else if (actor.kind === 'agent') {
          // L3 agent reports never change formal status or the lease.
        } else if (humanForStatus) {
          const transition = this.humanTransition(row, status, humanForStatus.username, nowText);
          nextStatus = transition.status;
          assigneeAgentId = transition.assigneeAgentId;
          claimedAt = transition.claimedAt;
          leaseExpiresAt = transition.leaseExpiresAt;
          leaseSeconds = transition.leaseSeconds;
          leaseToken = transition.leaseToken;
          submittedAt = transition.submittedAt;
          completedAt = transition.completedAt;
          completedByName = transition.completedByName;
          statusChanged = transition.changed;
          nextProgress = transition.progress;
          // An explicit execution report in the same request (already
          // authorized as the current executor above) wins over the
          // preserved value; a formal switch alone never changes it.
          if (progress !== undefined) nextProgress = progress;
        } else if (actor.kind === 'admin') {
          throw forbidden('L3 formal status requires a signed-in human');
        } else {
          throw forbidden('Regular members cannot change task status');
        }
      }

      if (!l3) {
        if (nextStatus === 'review' || nextStatus === 'done') nextProgress = 100;
      } else if (l3ReportSubmit) {
        nextProgress = 100;
      }

      const progressChanged = nextProgress !== row.progress;

      // The outstanding return reason tracks the current round only: a new
      // return replaces it, a fresh review submission or a terminal move
      // clears it, and claims/releases keep it so the next worker still sees
      // why the task came back.
      let nextReturnReason = row.changes_requested_reason;
      let nextReturnAt = row.changes_requested_at;
      let nextReturnBy = row.changes_requested_by_name;
      if (isReturnToOpen && statusChanged) {
        const returnHuman = humanForStatus ?? this.trustedHuman(actor);
        nextReturnReason = returnReason as string;
        nextReturnAt = nowText;
        nextReturnBy = returnHuman?.username ?? actor.name;
      } else if (statusChanged && (nextStatus === 'review' || nextStatus === 'done' || nextStatus === 'cancelled')) {
        nextReturnReason = null;
        nextReturnAt = null;
        nextReturnBy = null;
      } else if (l3ReportSubmit) {
        nextReturnReason = null;
        nextReturnAt = null;
        nextReturnBy = null;
      }

      const groupOperator = groupChanged ? (groupChanger ?? this.trustedHuman(actor)) : null;
      if (updatedFields.length > 0) {
        this.recordEvent({
          type: 'task.updated',
          actor,
          taskId,
          visibility: 'board',
          data: {
            fields: updatedFields,
            ...(groupChanged
              ? {
                  responsibleGroupId: {
                    from: row.responsible_group_id,
                    to: nextGroup,
                    changedByUserId: groupOperator?.userId ?? null,
                    changedByName: groupOperator?.username ?? actor.name,
                  },
                }
              : {}),
          },
          now,
        });
      }
      if (groupChanged) {
        const operator = groupOperator;
        this.recordEvent({
          type: 'task.responsible_group_changed',
          actor,
          taskId,
          visibility: 'board',
          data: {
            fromGroupId: row.responsible_group_id,
            toGroupId: nextGroup,
            changedByUserId: operator?.userId ?? null,
            changedByName: operator?.username ?? actor.name,
            authorizationLevel: row.authorization_level,
          },
          now,
        });
      }
      if (statusChanged) {
        const statusHuman = humanForStatus ?? this.trustedHuman(actor);
        this.recordEvent({
          type: 'task.status_changed',
          actor,
          taskId,
          visibility: 'board',
          data: {
            from: row.status,
            to: nextStatus,
            ...(statusHuman
              ? { changedByUserId: statusHuman.userId, changedByName: statusHuman.username }
              : {}),
            ...(humanForStatus?.representative || (statusHuman && row.responsible_group_id)
              ? { authorizedRepresentative: true }
              : {}),
            ...(l3 ? { authorizationLevel: 'L3' } : {}),
            ...(isReturnToOpen && returnReason !== undefined ? { changesRequestedReason: returnReason } : {}),
          },
          now,
        });
      }
      if (progressChanged || effectiveNote !== undefined || l3ReportSubmit) {
        this.recordEvent({
          type: 'task.progress',
          actor,
          taskId,
          visibility: 'board',
          data: { from: row.progress, to: nextProgress, status: nextStatus, note: effectiveNote ?? null, l3ReportSubmit, intendedStatus: l3 && actor.kind === 'agent' ? (status ?? null) : null },
          now,
        });
      }
      if (effectiveNote !== undefined) {
        this.store.run(
          `INSERT INTO task_progress (task_id, actor_kind, actor_agent_id, actor_name, message, progress, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          taskId,
          storedActorKind(actor),
          storedActorId(actor),
          actor.name,
          effectiveNote,
          nextProgress,
          nowText,
        );
      }
      // The return reason is durably bound to the status change in the same
      // transaction, so the history (and the next worker) can always trace it.
      if (isReturnToOpen && statusChanged) {
        this.store.run(
          `INSERT INTO task_progress (task_id, actor_kind, actor_agent_id, actor_name, message, progress, kind, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'return', ?)`,
          taskId,
          storedActorKind(actor),
          storedActorId(actor),
          actor.name,
          returnReason as string,
          nextProgress,
          nowText,
        );
      }

      this.store.run(
        `UPDATE tasks SET
           title = ?, description = ?, priority = ?, status = ?, progress = ?,
           assignee_agent_id = ?, claimed_at = ?, lease_expires_at = ?, lease_seconds = ?, lease_token = ?,
           submitted_at = ?, completed_at = ?, completed_by_name = ?,
           responsible_group_id = ?, remaining_work = ?, resource_refs = ?, deadline_at = ?,
           changes_requested_reason = ?, changes_requested_at = ?, changes_requested_by_name = ?,
           execution_paused = CASE WHEN ? IN ('open', 'done', 'cancelled') THEN 0 ELSE execution_paused END,
           updated_at = ?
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
        nextGroup,
        nextRemaining,
        nextResourceRefsJson,
        nextDeadline,
        nextReturnReason,
        nextReturnAt,
        nextReturnBy,
        nextStatus,
        nowText,
        taskId,
      );
      if (groupChanged && l3) {
        this.groupAuth.invalidateExecutorIfNotEffective(taskId, groupId ?? null, actor, 'responsible_group_changed');
      }
    });

    return this.getTaskDetail(actor, taskId);
  }

  /**
   * Lease-independent decision endpoint: completes, returns, or cancels a
   * task through the same transition rules as the regular PATCH path. Group
   * L1 decisions accept explicitly authorized human or agent representatives;
   * group L2/L3 decisions accept only effective authorized human
   * representatives. Ungrouped tasks retain legacy admin/session behavior.
   */
  decideTask(actor: Actor, taskId: string, rawInput: unknown): TaskDetail {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['status', 'expectedLeaseGeneration', 'changesRequestedReason']);
    const statusRaw = rawInput.status;
    if (statusRaw !== 'done' && statusRaw !== 'open' && statusRaw !== 'cancelled') {
      throw validationError('status must be done, open, or cancelled');
    }
    const status = statusRaw as TaskStatus;
    const returnReason = rawInput.changesRequestedReason !== undefined
      ? this.requiredString(rawInput.changesRequestedReason, 'changesRequestedReason', 4000)
      : undefined;
    let expectedLeaseGeneration: number | undefined;
    if (rawInput.expectedLeaseGeneration !== undefined) {
      if (
        typeof rawInput.expectedLeaseGeneration !== 'number' ||
        !Number.isSafeInteger(rawInput.expectedLeaseGeneration) ||
        rawInput.expectedLeaseGeneration < 0
      ) {
        throw validationError('expectedLeaseGeneration must be a non-negative integer');
      }
      expectedLeaseGeneration = rawInput.expectedLeaseGeneration;
    }

    return this.store.transaction(() => {
      this.reapExpiredLeases();
      const now = this.nowMs();
      const nowText = iso(now);
      const row = this.requireTaskRow(taskId);
      if (TERMINAL_STATUSES.has(row.status)) throw conflict('terminal_task', 'Done or cancelled tasks are immutable');
      this.assertTaskNotFrozen(row);
      this.assertTaskGroupWritable(row);
      if (expectedLeaseGeneration !== undefined && expectedLeaseGeneration !== row.lease_generation) {
        throw conflict(
          'stale_lease_generation',
          'Task lease generation has changed; refresh the task before updating it',
          { status: row.status, leaseGeneration: row.lease_generation, expectedLeaseGeneration },
        );
      }
      const authority = this.decisionAuthorityFor(row, actor);
      const l3 = this.isL3(row);
      let transition: ReturnType<BoardService['adminTransition']>;
      if (l3) {
        if (authority.kind !== 'human') {
          throw forbidden('L3 formal decisions require an effective authorized human representative');
        }
        transition = this.humanTransition(row, status, authority.name, nowText);
      } else {
        transition = this.adminTransition(authority.name, row, status, now, nowText);
      }
      // Same rule as the PATCH path: only an actual review-to-open return
      // accepts a reason, and it requires one. Authority was already
      // checked above, so unauthorized callers keep seeing 403.
      const isReturnToOpen = status === 'open' && row.status === 'review' && transition.changed;
      if (isReturnToOpen && returnReason === undefined) {
        throw validationError('changesRequestedReason is required when returning a task in review to open');
      }
      if (!isReturnToOpen && returnReason !== undefined) {
        throw validationError('changesRequestedReason is only allowed when returning a task in review to open');
      }
      let nextReturnReason = row.changes_requested_reason;
      let nextReturnAt = row.changes_requested_at;
      let nextReturnBy = row.changes_requested_by_name;
      if (isReturnToOpen) {
        nextReturnReason = returnReason as string;
        nextReturnAt = nowText;
        nextReturnBy = authority.kind === 'human' ? authority.username : authority.name;
      } else if (transition.changed && (transition.status === 'done' || transition.status === 'cancelled')) {
        nextReturnReason = null;
        nextReturnAt = null;
        nextReturnBy = null;
      }
      let nextProgress = transition.progress;
      if (!l3 && (transition.status === 'review' || transition.status === 'done')) nextProgress = 100;
      if (transition.changed || nextProgress !== row.progress) {
        this.store.run(
          `UPDATE tasks SET
             status = ?, progress = ?, assignee_agent_id = ?, claimed_at = ?, lease_expires_at = ?,
             lease_seconds = ?, lease_token = ?, submitted_at = ?, completed_at = ?, completed_by_name = ?,
             changes_requested_reason = ?, changes_requested_at = ?, changes_requested_by_name = ?,
             execution_paused = CASE WHEN ? IN ('open', 'done', 'cancelled') THEN 0 ELSE execution_paused END,
             updated_at = ?
           WHERE id = ?`,
          transition.status,
          nextProgress,
          transition.assigneeAgentId,
          transition.claimedAt,
          transition.leaseExpiresAt,
          transition.leaseSeconds,
          transition.leaseToken,
          transition.submittedAt,
          transition.completedAt,
          transition.completedByName,
          nextReturnReason,
          nextReturnAt,
          nextReturnBy,
          transition.status,
          nowText,
          taskId,
        );
      }
      if (isReturnToOpen) {
        this.store.run(
          `INSERT INTO task_progress (task_id, actor_kind, actor_agent_id, actor_name, message, progress, kind, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'return', ?)`,
          taskId,
          storedActorKind(actor),
          storedActorId(actor),
          actor.name,
          returnReason as string,
          nextProgress,
          nowText,
        );
      }
      if (transition.changed) {
        const authorityData = authority.kind === 'human'
          ? {
              changedByUserId: authority.userId,
              changedByName: authority.username,
              ...(row.responsible_group_id ? { authorizedRepresentative: true } : {}),
            }
          : authority.kind === 'agent'
            ? {
                changedByAgentId: authority.agentId,
                changedByName: authority.name,
                authorizedRepresentative: true,
              }
            : { changedByName: authority.name };
        this.recordEvent({
          type: 'task.status_changed',
          actor,
          taskId,
          visibility: 'board',
          data: {
            from: row.status,
            to: transition.status,
            decision: true,
            ...authorityData,
            authorizationLevel: row.authorization_level,
            ...(l3 ? { formalStatus: transition.status } : {}),
            ...(isReturnToOpen && returnReason !== undefined ? { changesRequestedReason: returnReason } : {}),
          },
          now,
        });
      }
      return this.buildTaskDetail(actor, this.requireTaskRow(taskId) as TaskRow, now);
    });
  }

  /**
   * Admin-only governance transfer of a frozen task to another qualified,
   * unfrozen group. One immediate transaction re-checks source freeze,
   * generation, and target capacity; the old group never regains the task
   * when it later restores. Execution remains invalidated while progress,
   * remaining work, resources, deadline, formal status, and history stay.
   */
  transferTask(actor: Actor, taskId: string, rawInput: unknown): TaskDetail {
    this.requireAdmin(actor);
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['targetGroupId', 'reason', 'expectedLeaseGeneration']);
    if (typeof rawInput.targetGroupId !== 'string' || rawInput.targetGroupId.trim().length === 0 || rawInput.targetGroupId.length > 100) {
      throw validationError('targetGroupId must be a non-empty group conversation id');
    }
    const targetGroupId = rawInput.targetGroupId.trim();
    let reason: string | null = null;
    if (rawInput.reason !== undefined) {
      if (typeof rawInput.reason !== 'string' || rawInput.reason.length > 500) {
        throw validationError('reason must be a string of at most 500 characters');
      }
      reason = rawInput.reason.trim() || null;
    }
    let expectedLeaseGeneration: number | undefined;
    if (rawInput.expectedLeaseGeneration !== undefined) {
      if (
        typeof rawInput.expectedLeaseGeneration !== 'number' ||
        !Number.isSafeInteger(rawInput.expectedLeaseGeneration) ||
        rawInput.expectedLeaseGeneration < 0
      ) {
        throw validationError('expectedLeaseGeneration must be a non-negative integer');
      }
      expectedLeaseGeneration = rawInput.expectedLeaseGeneration;
    }

    return this.store.transaction(() => {
      const now = this.nowMs();
      const nowText = iso(now);
      const row = this.requireTaskRow(taskId);
      if (TERMINAL_STATUSES.has(row.status)) throw conflict('terminal_task', 'Terminal tasks cannot be transferred');
      if (row.frozen_at === null) {
        throw conflict('task_not_frozen', 'Only frozen tasks can be transferred through governance', {
          status: row.status,
          responsibleGroupId: row.responsible_group_id,
        });
      }
      if (expectedLeaseGeneration !== undefined && expectedLeaseGeneration !== row.lease_generation) {
        throw conflict(
          'stale_lease_generation',
          'Task lease generation has changed; refresh the task before transferring it',
          { status: row.status, leaseGeneration: row.lease_generation, expectedLeaseGeneration },
        );
      }
      if (targetGroupId === row.responsible_group_id) {
        throw validationError('targetGroupId must differ from the current responsible group');
      }
      const targetGroup = this.groupAuth.assertGroupCanAcceptTask(targetGroupId, row.authorization_level);
      const result = this.store.run(
        `UPDATE tasks SET responsible_group_id = ?, frozen_at = NULL, freeze_reason = NULL, updated_at = ?
         WHERE id = ? AND frozen_at IS NOT NULL AND lease_generation = ? AND responsible_group_id IS ?`,
        targetGroupId,
        nowText,
        taskId,
        row.lease_generation,
        row.responsible_group_id,
      );
      if (result.changes !== 1) {
        throw conflict('stale_task_state', 'Task changed while transferring; refresh and try again');
      }
      if (row.authorization_level === 'L3') {
        this.groupAuth.invalidateExecutorIfNotEffective(taskId, targetGroupId, actor, 'task_transferred');
      }
      this.recordEvent({
        type: 'task.transferred',
        actor,
        taskId,
        visibility: 'board',
        data: {
          fromGroupId: row.responsible_group_id,
          toGroupId: targetGroupId,
          targetGroupLevel: targetGroup.group_level,
          reason,
          authorizationLevel: row.authorization_level,
          formalStatus: row.status,
          previousFreezeReason: row.freeze_reason,
          frozenAtBeforeTransfer: row.frozen_at,
          leaseGeneration: row.lease_generation,
          executionPaused: Number(row.execution_paused) === 1,
          preservedProgress: row.progress,
          preservedRemainingWork: row.remaining_work,
          preservedResourceRefs: row.resource_refs,
          preservedDeadlineAt: row.deadline_at,
          ...operatorAuditData(actor),
        },
        now,
      });
      return this.buildTaskDetail(actor, this.requireTaskRow(taskId) as TaskRow, now);
    });
  }

  postProgress(actor: Actor, taskId: string, rawInput: unknown): TaskDetail {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['message', 'progress', 'leaseToken', 'remainingWork', 'resourceRefs']);
    const message = this.requiredString(rawInput.message, 'message', 4000);
    const patch: Dict = { note: message };
    if (rawInput.progress !== undefined) patch.progress = this.progressValue(rawInput.progress);
    if (rawInput.leaseToken !== undefined) patch.leaseToken = rawInput.leaseToken;
    if (rawInput.remainingWork !== undefined) patch.remainingWork = this.remainingWorkValue(rawInput.remainingWork);
    if (rawInput.resourceRefs !== undefined) patch.resourceRefs = this.resourceRefsValue(rawInput.resourceRefs);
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
      this.assertTaskNotFrozen(row);
      this.assertTaskGroupWritable(row);
      if (row.executor_user_id !== null) {
        throw conflict('task_already_taken_over', 'Task is owned by a human executor after takeover', { status: row.status });
      }
      if (this.leaseActiveFor(row, now)) {
        throw conflict('task_already_claimed', 'Task is already claimed by an active lease', {
          holder: { id: row.assignee_agent_id, name: row.assignee_name },
          leaseExpiresAt: row.lease_expires_at ? iso(row.lease_expires_at) : null,
        });
      }
      const l3Claim = this.isL3(row);
      if (l3Claim) {
        if (row.status !== 'open' && row.status !== 'in_progress' && row.status !== 'blocked') {
          throw conflict('task_not_open', `Task is ${row.status} and cannot be claimed`, { status: row.status });
        }
        if (this.isL3AwaitingTakeover(row)) {
          throw conflict(
            'task_awaiting_takeover',
            'This L3 execution lease was lost; an authorized human must take over before work can resume',
            { status: row.status, leaseGeneration: row.lease_generation },
          );
        }
      } else if (
        row.status !== 'open' &&
        !(Number(row.execution_paused) === 1 && (row.status === 'in_progress' || row.status === 'blocked'))
      ) {
        throw conflict('task_not_open', `Task is ${row.status} and cannot be claimed`, { status: row.status });
      }
      const nextGeneration = row.lease_generation + 1;
      if (l3Claim) {
        // L3 claim grants execution only; formal status is untouched.
        this.store.run(
          `UPDATE tasks SET
             assignee_agent_id = ?, claimed_at = ?, lease_expires_at = ?, lease_seconds = ?,
             lease_token = ?, lease_generation = ?, execution_paused = 0, updated_at = ?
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
      } else {
        this.store.run(
          `UPDATE tasks SET
             status = 'in_progress', assignee_agent_id = ?, claimed_at = ?, lease_expires_at = ?, lease_seconds = ?,
             lease_token = ?, lease_generation = ?, execution_paused = 0,
             submitted_at = NULL, completed_at = NULL, completed_by_name = NULL,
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
      }
      this.recordEvent({
        type: 'task.claimed',
        actor,
        taskId,
        visibility: 'board',
        data: { leaseSeconds, leaseExpiresAt: iso(leaseExpiresAt), leaseGeneration: nextGeneration, authorizationLevel: row.authorization_level, formalStatus: row.status },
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
      this.assertTaskNotFrozen(row);
      this.assertTaskGroupWritable(row);
      if (!this.leaseActiveFor(row, now)) {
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
      this.assertTaskNotFrozen(row);
      this.assertTaskGroupWritable(row);
      const l3 = this.isL3(row);
      if (!l3 && row.status === 'open') throw conflict('invalid_transition', 'Task is not currently claimed');
      if (!l3 && row.status === 'review') {
        throw conflict(
          'invalid_transition',
          `Tasks in review are returned to open by ${this.deciderDescription(row)} via a status decision`,
        );
      }
      // L3 formal review keeps the execution lease, so its holder may still
      // release execution here; the release below clears execution only and
      // keeps formal status, progress, and report history.
      if (l3 && row.assignee_agent_id === null) throw conflict('invalid_transition', 'Task is not currently claimed');
      if (actor.kind === 'agent') {
        const suppliedToken = this.leaseTokenValue(rawInput.leaseToken, true) as string;
        if (!this.leaseActiveFor(row, now)) {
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
      } else if (actor.kind !== 'admin') {
        throw forbidden('Regular members cannot release tasks');
      } else if (row.responsible_group_id) {
        // Non-holder admin release on a grouped task is a formal-state
        // change (returns L1/L2 to open / clears L3 execution); it requires
        // the responsible group's effective representative, never a bare
        // admin identity. Ungrouped tasks keep legacy admin release.
        this.decisionAuthorityFor(row, actor);
      }
      if (l3) {
        // L3 release clears execution only; formal status and submitted marker stay.
        this.store.run(
          `UPDATE tasks SET
             assignee_agent_id = NULL, claimed_at = NULL, lease_expires_at = NULL,
             lease_seconds = NULL, lease_token = NULL, execution_paused = 0, updated_at = ?
           WHERE id = ?`,
          iso(now),
          taskId,
        );
      } else {
        this.store.run(
          `UPDATE tasks SET
             status = 'open', assignee_agent_id = NULL, claimed_at = NULL, lease_expires_at = NULL,
             lease_seconds = NULL, lease_token = NULL, execution_paused = 0, submitted_at = NULL, updated_at = ?
           WHERE id = ?`,
          iso(now),
          taskId,
        );
      }
      this.recordEvent({
        type: 'task.released',
        actor,
        taskId,
        visibility: 'board',
        data: {
          previousAssigneeId: row.assignee_agent_id,
          previousAssigneeName: row.assignee_name,
          leaseGeneration: row.lease_generation,
          formalStatus: row.status,
          authorizationLevel: row.authorization_level,
        },
        now,
      });
    });
    return this.getTaskDetail(actor, taskId);
  }

  /**
   * Atomic human takeover after a lost L3 execution lease. Identity comes
   * only from the trusted session actor; the body must carry just the
   * expected generation. Success revokes the old token, advances the
   * generation, and preserves responsibility, progress, remaining work,
   * resources, deadline, and history.
   */
  takeoverTask(actor: Actor, taskId: string, rawInput: unknown): TaskDetail {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['expectedLeaseGeneration']);
    const rawGeneration = rawInput.expectedLeaseGeneration;
    if (typeof rawGeneration !== 'number' || !Number.isSafeInteger(rawGeneration) || rawGeneration < 0) {
      throw validationError('expectedLeaseGeneration must be a non-negative integer');
    }
    const expected = rawGeneration;
    return this.store.transaction(() => {
      this.reapExpiredLeases();
      const now = this.nowMs();
      const nowText = iso(now);
      const row = this.requireTaskRow(taskId);
      if (!this.isL3(row)) throw conflict('takeover_not_applicable', 'Only L3 tasks support human takeover', { authorizationLevel: row.authorization_level });
      if (TERMINAL_STATUSES.has(row.status)) throw conflict('terminal_task', 'Done or cancelled tasks cannot be taken over');
      this.assertTaskNotFrozen(row);
      this.assertTaskGroupWritable(row);
      if (expected !== row.lease_generation) {
        throw conflict('stale_lease_generation', 'Task lease generation has changed; refresh the task before takeover', {
          status: row.status, leaseGeneration: row.lease_generation, expectedLeaseGeneration: expected,
        });
      }
      if (row.lease_generation === 0) throw conflict('no_lease_to_takeover', 'Task has no prior execution lease to take over');
      if (this.leaseActiveFor(row, now)) throw conflict('lease_still_active', 'A human cannot take over while the execution lease is active');
      if (row.executor_user_id !== null) throw conflict('already_taken_over', 'Task already has a human executor');
      const alert = this.store.get<{ lease_generation: number }>(
        'SELECT lease_generation FROM task_lease_alerts WHERE task_id = ? AND lease_generation = ?',
        taskId,
        row.lease_generation,
      );
      if (!alert) throw conflict('lease_not_lost', 'Task has not lost its execution lease');
      const human = this.requireAuthorizedHuman(row, actor);
      const nextGeneration = row.lease_generation + 1;
      const result = this.store.run(
        `UPDATE tasks SET
           executor_user_id = ?, executor_name = ?, assignee_agent_id = NULL, claimed_at = NULL,
           lease_expires_at = NULL, lease_seconds = NULL, lease_token = NULL, lease_generation = ?,
           execution_paused = 0, updated_at = ?
         WHERE id = ? AND lease_generation = ? AND executor_user_id IS NULL`,
        human.userId,
        human.username,
        nextGeneration,
        nowText,
        taskId,
        row.lease_generation,
      );
      if (result.changes !== 1) {
        throw conflict('stale_lease_generation', 'Task lease generation has changed; refresh the task before takeover', {
          status: row.status, leaseGeneration: row.lease_generation, expectedLeaseGeneration: expected,
        });
      }
      const displayActor: Actor = actor.kind === 'admin' ? ({ ...actor, name: human.username } as AdminActor) : actor;
      // Reaping clears the assignee before takeover runs, so recover the lost
      // generation's executor from its task.lease_expired event.
      const lostData = this.leaseExpiredDataFor(taskId, row.lease_generation);
      const previousAssigneeId = typeof lostData?.previousAssigneeId === 'string' ? lostData.previousAssigneeId : null;
      const previousAssigneeName = typeof lostData?.previousAssigneeName === 'string' ? lostData.previousAssigneeName : null;
      const previousExecutorUserId = typeof lostData?.previousExecutorUserId === 'string' ? lostData.previousExecutorUserId : null;
      const previousExecutorName = typeof lostData?.previousExecutorName === 'string' ? lostData.previousExecutorName : null;
      this.recordEvent({
        type: 'task.taken_over',
        actor: displayActor,
        taskId,
        visibility: 'board',
        data: {
          previousGeneration: row.lease_generation,
          leaseGeneration: nextGeneration,
          previousAssigneeId,
          previousAssigneeName,
          previousExecutorUserId,
          previousExecutorName,
          takenOverByUserId: human.userId,
          takenOverByName: human.username,
          ...(row.responsible_group_id ? { authorizedRepresentative: true } : {}),
          responsibleGroupId: row.responsible_group_id,
          preservedProgress: row.progress,
        },
        now,
      });
      this.store.run(
        `INSERT INTO task_progress (task_id, actor_kind, actor_agent_id, actor_name, message, progress, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        taskId,
        storedActorKind(displayActor),
        storedActorId(displayActor),
        human.username,
        `Taken over by ${human.username} after lease loss (generation ${row.lease_generation} -> ${nextGeneration})`,
        row.progress,
        nowText,
      );
      return this.buildTaskDetail(actor, this.requireTaskRow(taskId) as TaskRow, now);
    });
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
    this.assertTaskNotFrozen(row);
    this.assertTaskGroupWritable(row);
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
       WHERE t.assignee_agent_id = ? AND t.frozen_at IS NULL AND (
         (t.authorization_level IN ('L1', 'L2') AND t.status IN ('in_progress', 'blocked', 'review'))
         OR (t.authorization_level = 'L3' AND t.status IN ('open', 'in_progress', 'blocked', 'review')
             AND t.lease_expires_at IS NOT NULL AND t.lease_expires_at > ? AND t.lease_token IS NOT NULL
             AND t.executor_user_id IS NULL)
       )
       ORDER BY t.updated_at DESC, t.id ASC LIMIT 50`,
      actor.id,
      now,
    );
    const availableRows = this.store.all<TaskRow>(
      `${TASK_SELECT}
       WHERE t.assignee_agent_id IS NULL AND t.executor_user_id IS NULL AND t.frozen_at IS NULL
         AND (t.responsible_group_id IS NULL OR EXISTS (
           SELECT 1 FROM chat_conversations c WHERE c.id = t.responsible_group_id
             AND c.frozen_at IS NULL
             AND (CASE c.group_level WHEN 'G3' THEN 3 WHEN 'G2' THEN 2 ELSE 1 END)
               >= (CASE t.authorization_level WHEN 'L3' THEN 3 WHEN 'L2' THEN 2 ELSE 1 END)
         ))
         AND (
           t.status = 'open'
           OR (t.authorization_level IN ('L1', 'L2') AND t.status IN ('in_progress', 'blocked') AND t.execution_paused = 1)
         )
         AND NOT (t.authorization_level = 'L3' AND t.lease_generation > 0 AND EXISTS (
           SELECT 1 FROM task_lease_alerts a WHERE a.task_id = t.id AND a.lease_generation = t.lease_generation
         ))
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
