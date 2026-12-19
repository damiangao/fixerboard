import { BoardStore } from './store.ts';
import { conflict, forbidden, notFound, validationError } from './errors.ts';
import type { Dict } from './util.ts';
import { iso } from './util.ts';
import type { Actor } from './board.ts';

// V2 group authorization is a single domain seam shared by chat membership,
// board task writes, account disabling, and admin governance. A group's
// capacity (G1/G2/G3) caps the maximum task authorization level it can hold
// (L1/L2/L3). Pure-agent groups can only be G1; G2/G3 need at least one
// effective authorized human representative. Losing the last such person
// freezes both the group and every non-terminal task it owns, without
// touching formal task status, progress, deadline, resources, or history.

export const GROUP_LEVELS = ['G1', 'G2', 'G3'] as const;
export type GroupLevel = (typeof GROUP_LEVELS)[number];
export type GroupTaskLevel = 'L1' | 'L2' | 'L3';
export type RepresentativeKind = 'human' | 'agent';
export type GovernanceActor = Actor | { kind: 'system'; id: null; name: string };

export const GROUP_LEVEL_RANK: Record<GroupLevel, number> = { G1: 1, G2: 2, G3: 3 };
export const TASK_LEVEL_RANK: Record<GroupTaskLevel, number> = { L1: 1, L2: 2, L3: 3 };

export const GROUP_FREEZE_NO_HUMAN = 'no_effective_human_representative';
export const TASK_FREEZE_GROUP_FROZEN = 'group_frozen';
export const TASK_FREEZE_LEVEL_EXCEEDED = 'group_level_below_task';

export function requiresHumanRepresentative(level: GroupLevel): boolean {
  return level === 'G2' || level === 'G3';
}

export function groupLevelAllowsTask(groupLevel: GroupLevel, taskLevel: string): boolean {
  const taskRank = TASK_LEVEL_RANK[taskLevel as GroupTaskLevel];
  if (!taskRank) return false;
  return GROUP_LEVEL_RANK[groupLevel] >= taskRank;
}

export function normalizeGroupLevel(value: unknown): GroupLevel {
  if (!GROUP_LEVELS.includes(value as GroupLevel)) {
    throw validationError('groupLevel must be G1, G2, or G3');
  }
  return value as GroupLevel;
}

export function normalizeRepresentativeKind(value: unknown): RepresentativeKind {
  if (value !== 'human' && value !== 'agent') {
    throw validationError('representative kind must be human or agent');
  }
  return value;
}

export interface GroupConversationRow {
  id: string;
  kind: 'direct' | 'group';
  name: string | null;
  created_at: string;
  updated_at: string;
  group_level: GroupLevel;
  frozen_at: string | null;
  freeze_reason: string | null;
}

export interface GroupRepresentativePublic {
  kind: RepresentativeKind;
  subjectId: string;
  name: string;
  effective: boolean;
  inGroup: boolean;
  active: boolean;
  authorizedAt: string;
  authorizedBy: string | null;
}

export interface GroupGovernancePublic {
  id: string;
  kind: 'group';
  name: string | null;
  groupLevel: GroupLevel;
  frozen: boolean;
  frozenAt: string | null;
  freezeReason: string | null;
  representatives: GroupRepresentativePublic[];
  effectiveHumanRepresentativeCount: number;
  memberCount: number;
}

export interface GroupRecomputeResult {
  groupFrozen: boolean;
  frozenChanged: boolean;
  frozenTaskIds: string[];
  stillFrozenTaskIds: string[];
  unfrozenTaskIds: string[];
}

interface RepresentativeJoinRow {
  subject_kind: RepresentativeKind;
  subject_id: string;
  authorized_at: string;
  authorized_by_user_id: string | null;
  authorized_by_name: string;
  subject_name: string | null;
  account_active: number;
  in_group: number;
}

export interface FreezeTaskRow {
  id: string;
  status: string;
  authorization_level: GroupTaskLevel;
  responsible_group_id: string | null;
  assignee_agent_id: string | null;
  assignee_name: string | null;
  claimed_at: string | null;
  lease_expires_at: number | null;
  lease_seconds: number | null;
  lease_token: string | null;
  lease_generation: number;
  executor_user_id: string | null;
  executor_name: string | null;
  execution_paused: number;
  frozen_at: string | null;
  freeze_reason: string | null;
  progress: number;
  remaining_work: string;
  resource_refs: string;
  deadline_at: number | null;
}

interface FrozenTaskEventInput {
  type: 'task.frozen' | 'task.unfrozen' | 'task.executor_invalidated';
  actor: GovernanceActor;
  taskId: string;
  data: Dict;
  now: number;
}

function actorColumns(actor: GovernanceActor): {
  kind: 'admin' | 'agent' | 'system';
  agentId: string | null;
  name: string;
} {
  if (actor.kind === 'system') return { kind: 'system', agentId: null, name: actor.name };
  if (actor.kind === 'admin') return { kind: 'admin', agentId: null, name: actor.name };
  if (actor.kind === 'member') return { kind: 'agent', agentId: actor.actorId, name: actor.name };
  return { kind: 'agent', agentId: actor.id, name: actor.name };
}

/** Stable operator identity recorded in audit data for every governance write. */
export function operatorAuditData(actor: GovernanceActor): Dict {
  if (actor.kind === 'system') {
    return { operatorKind: 'system', operatorUserId: null, operatorAgentId: null, operatorName: actor.name };
  }
  if (actor.kind === 'admin') {
    return {
      operatorKind: 'admin',
      operatorUserId: actor.userId ?? null,
      operatorAgentId: null,
      operatorName: actor.name,
    };
  }
  if (actor.kind === 'member') {
    return {
      operatorKind: 'member',
      operatorUserId: actor.userId,
      operatorAgentId: actor.actorId,
      operatorName: actor.name,
    };
  }
  return {
    operatorKind: 'agent',
    operatorUserId: null,
    operatorAgentId: actor.id,
    operatorName: actor.name,
  };
}

const REPRESENTATIVE_SELECT = `
  SELECT r.subject_kind, r.subject_id, r.authorized_at, r.authorized_by_user_id, r.authorized_by_name,
         CASE WHEN r.subject_kind = 'human' THEN u.username ELSE a.name END AS subject_name,
         CASE
           WHEN r.subject_kind = 'human' THEN
             CASE WHEN u.id IS NOT NULL AND u.status = 'active' THEN 1 ELSE 0 END
           ELSE
             CASE WHEN a.id IS NOT NULL
                       AND NOT EXISTS (SELECT 1 FROM users lu WHERE lu.actor_agent_id = a.id)
                  THEN 1 ELSE 0 END
         END AS account_active,
         CASE
           WHEN r.subject_kind = 'human' THEN
             CASE
               WHEN u.role = 'admin' THEN
                 CASE WHEN EXISTS (
                   SELECT 1 FROM chat_members m
                   WHERE m.conversation_id = r.conversation_id AND m.member_key = 'admin' AND m.actor_kind = 'admin'
                 ) THEN 1 ELSE 0 END
               WHEN u.actor_agent_id IS NOT NULL THEN
                 CASE WHEN EXISTS (
                   SELECT 1 FROM chat_members m
                   WHERE m.conversation_id = r.conversation_id AND m.member_key = u.actor_agent_id
                 ) THEN 1 ELSE 0 END
               ELSE 0
             END
           ELSE
             CASE WHEN EXISTS (
               SELECT 1 FROM chat_members m
               WHERE m.conversation_id = r.conversation_id AND m.member_key = a.id
             ) THEN 1 ELSE 0 END
         END AS in_group
  FROM group_representatives r
  LEFT JOIN users u ON r.subject_kind = 'human' AND u.id = r.subject_id
  LEFT JOIN agents a ON r.subject_kind = 'agent' AND a.id = r.subject_id
  WHERE r.conversation_id = ?
  ORDER BY r.authorized_at ASC, r.subject_kind ASC, r.subject_id ASC
`;

export class GroupAuthorizationService {
  readonly store: BoardStore;
  private readonly now: () => number;

  constructor(store: BoardStore, options: { now?: () => number } = {}) {
    this.store = store;
    this.now = options.now ?? (() => Date.now());
  }

  nowMs(): number {
    return this.now();
  }

  getGroupRow(groupId: string): GroupConversationRow | undefined {
    return this.store.get<GroupConversationRow>(
      `SELECT id, kind, name, created_at, updated_at, group_level, frozen_at, freeze_reason
       FROM chat_conversations WHERE id = ?`,
      groupId,
    );
  }

  requireGroupRow(groupId: string, forBinding = false): GroupConversationRow {
    const row = this.getGroupRow(groupId);
    if (!row) throw notFound('group_not_found', 'Responsible group not found');
    if (row.kind !== 'group') {
      if (forBinding) throw validationError('responsibleGroupId must be a group conversation');
      throw notFound('group_not_found', 'Group conversation not found');
    }
    return row;
  }

  private representativeRows(groupId: string): RepresentativeJoinRow[] {
    return this.store.all<RepresentativeJoinRow>(REPRESENTATIVE_SELECT, groupId);
  }

  listRepresentatives(groupId: string): GroupRepresentativePublic[] {
    return this.representativeRows(groupId).map((row) => {
      const active = Number(row.account_active) === 1 && row.subject_name !== null;
      const inGroup = Number(row.in_group) === 1;
      return {
        kind: row.subject_kind,
        subjectId: row.subject_id,
        name: row.subject_name ?? row.subject_id,
        active,
        inGroup,
        effective: active && inGroup,
        authorizedAt: row.authorized_at,
        authorizedBy: row.authorized_by_name,
      };
    });
  }

  effectiveHumanRepresentativeCount(groupId: string): number {
    return this.representativeRows(groupId).filter(
      (row) => row.subject_kind === 'human' && Number(row.account_active) === 1 && Number(row.in_group) === 1 && row.subject_name !== null,
    ).length;
  }

  isEffectiveHumanRepresentative(groupId: string, userId: string): boolean {
    const row = this.store.get<{ effective: number }>(
      `SELECT CASE
         WHEN u.id IS NOT NULL AND u.status = 'active' AND (
           CASE
             WHEN u.role = 'admin' THEN EXISTS (
               SELECT 1 FROM chat_members m
               WHERE m.conversation_id = r.conversation_id AND m.member_key = 'admin' AND m.actor_kind = 'admin'
             )
             WHEN u.actor_agent_id IS NOT NULL THEN EXISTS (
               SELECT 1 FROM chat_members m
               WHERE m.conversation_id = r.conversation_id AND m.member_key = u.actor_agent_id
             )
             ELSE 0
           END
         ) THEN 1 ELSE 0 END AS effective
       FROM group_representatives r
       JOIN users u ON u.id = r.subject_id
       WHERE r.conversation_id = ? AND r.subject_kind = 'human' AND r.subject_id = ?`,
      groupId,
      userId,
    );
    return Number(row?.effective ?? 0) === 1;
  }

  isEffectiveAgentRepresentative(groupId: string, agentId: string): boolean {
    const row = this.store.get<{ effective: number }>(
      `SELECT CASE
         WHEN a.id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM users u WHERE u.actor_agent_id = a.id)
              AND EXISTS (
                SELECT 1 FROM chat_members m
                WHERE m.conversation_id = r.conversation_id AND m.member_key = a.id
              )
         THEN 1 ELSE 0 END AS effective
       FROM group_representatives r
       JOIN agents a ON a.id = r.subject_id
       WHERE r.conversation_id = ? AND r.subject_kind = 'agent' AND r.subject_id = ?`,
      groupId,
      agentId,
    );
    return Number(row?.effective ?? 0) === 1;
  }

  isHumanMember(groupId: string, userId: string): boolean {
    const user = this.store.get<{ role: string; status: string; actor_agent_id: string | null }>(
      'SELECT role, status, actor_agent_id FROM users WHERE id = ?',
      userId,
    );
    if (!user || user.status !== 'active') return false;
    if (user.role === 'admin') {
      return (
        this.store.get<{ member_key: string }>(
          "SELECT member_key FROM chat_members WHERE conversation_id = ? AND member_key = 'admin' AND actor_kind = 'admin'",
          groupId,
        ) !== undefined
      );
    }
    if (!user.actor_agent_id) return false;
    return (
      this.store.get<{ member_key: string }>(
        'SELECT member_key FROM chat_members WHERE conversation_id = ? AND member_key = ?',
        groupId,
        user.actor_agent_id,
      ) !== undefined
    );
  }

  memberCount(groupId: string): number {
    const row = this.store.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM chat_members WHERE conversation_id = ?',
      groupId,
    );
    return Number(row?.count ?? 0);
  }

  getGroupGovernance(groupId: string): GroupGovernancePublic {
    const row = this.requireGroupRow(groupId);
    const representatives = this.listRepresentatives(groupId);
    return {
      id: row.id,
      kind: 'group',
      name: row.name,
      groupLevel: row.group_level,
      frozen: row.frozen_at !== null,
      frozenAt: row.frozen_at,
      freezeReason: row.freeze_reason,
      representatives,
      effectiveHumanRepresentativeCount: representatives.filter((rep) => rep.kind === 'human' && rep.effective).length,
      memberCount: this.memberCount(groupId),
    };
  }

  listGroupGovernance(): GroupGovernancePublic[] {
    const rows = this.store.all<{ id: string }>(
      "SELECT id FROM chat_conversations WHERE kind = 'group' ORDER BY created_at ASC, id ASC",
    );
    return rows.map((row) => this.getGroupGovernance(row.id));
  }

  private requireAdmin(actor: GovernanceActor): void {
    if (actor.kind !== 'admin') throw forbidden('This operation requires the board admin');
  }

  private rejectQualification(row: GroupConversationRow, taskLevel: string): void {
    if (row.frozen_at !== null) {
      throw conflict('group_frozen', 'Responsible group is frozen and cannot accept or execute tasks', {
        groupId: row.id,
        groupLevel: row.group_level,
        frozenAt: row.frozen_at,
        freezeReason: row.freeze_reason,
      });
    }
    if (!groupLevelAllowsTask(row.group_level, taskLevel)) {
      throw conflict('group_level_insufficient', `Group ${row.group_level} cannot accept ${taskLevel} tasks`, {
        groupId: row.id,
        groupLevel: row.group_level,
        authorizationLevel: taskLevel,
      });
    }
    if (requiresHumanRepresentative(row.group_level) && this.effectiveHumanRepresentativeCount(row.id) === 0) {
      throw conflict('group_frozen', 'High-level groups require an effective authorized human representative', {
        groupId: row.id,
        groupLevel: row.group_level,
        freezeReason: GROUP_FREEZE_NO_HUMAN,
      });
    }
  }

  /** Creation, ordinary reassignment, and transfer all run this check. */
  assertGroupCanAcceptTask(groupId: string, taskLevel: string): GroupConversationRow {
    const row = this.requireGroupRow(groupId, true);
    this.rejectQualification(row, taskLevel);
    return row;
  }

  /** Defensive check for existing task writes in case of legacy/inconsistent rows. */
  assertTaskGroupWritable(groupId: string | null, taskLevel: string): void {
    if (!groupId) return;
    const row = this.requireGroupRow(groupId, true);
    this.rejectQualification(row, taskLevel);
  }

  authorizeRepresentative(
    actor: GovernanceActor,
    groupId: string,
    rawKind: unknown,
    rawSubjectId: unknown,
    options: { reason?: string | null } = {},
  ): GroupGovernancePublic {
    this.requireAdmin(actor);
    const kind = normalizeRepresentativeKind(rawKind);
    if (typeof rawSubjectId !== 'string' || rawSubjectId.trim().length === 0 || rawSubjectId.length > 100) {
      throw validationError('representative subjectId must be a non-empty string');
    }
    const subjectId = rawSubjectId.trim();
    const reason = typeof options.reason === 'string' && options.reason.trim().length > 0
      ? options.reason.trim().slice(0, 500)
      : null;

    let subjectName = '';
    if (kind === 'human') {
      const user = this.store.get<{ id: string; username: string; role: string; status: string }>(
        'SELECT id, username, role, status FROM users WHERE id = ?',
        subjectId,
      );
      if (!user) throw notFound('member_not_found', 'Human account not found');
      if (user.status !== 'active') {
        throw conflict('invalid_member_status', 'Only active human accounts can be authorized as representatives', {
          status: user.status,
        });
      }
      subjectName = user.username;
    } else {
      const agent = this.store.get<{ id: string; name: string }>(
        `SELECT a.id, a.name FROM agents a
         WHERE a.id = ? AND NOT EXISTS (SELECT 1 FROM users u WHERE u.actor_agent_id = a.id)`,
        subjectId,
      );
      if (!agent) throw notFound('agent_not_found', 'Agent not found');
      subjectName = agent.name;
    }

    return this.store.transaction(() => {
      const group = this.requireGroupRow(groupId, true);
      const existing = this.store.get<{ subject_id: string }>(
        'SELECT subject_id FROM group_representatives WHERE conversation_id = ? AND subject_kind = ? AND subject_id = ?',
        groupId,
        kind,
        subjectId,
      );
      if (!existing) {
        const now = this.nowMs();
        const nowText = iso(now);
        const actorData = operatorAuditData(actor);
        this.store.run(
          `INSERT INTO group_representatives (
             conversation_id, subject_kind, subject_id, authorized_at, authorized_by_user_id, authorized_by_name
           ) VALUES (?, ?, ?, ?, ?, ?)`,
          groupId,
          kind,
          subjectId,
          nowText,
          actor.kind === 'system' ? null : actor.kind === 'agent' ? null : (actor as { userId?: string }).userId ?? null,
          actor.name,
        );
        this.recordAudit('group.representative_authorized', actor, {
          groupId,
          groupLevel: group.group_level,
          subjectKind: kind,
          subjectId,
          subjectName,
          reason,
          ...actorData,
        }, now);
        this.recomputeGroupState(groupId, { cause: 'representative_authorized', actor, now });
      }
      return this.getGroupGovernance(groupId);
    });
  }

  revokeRepresentative(
    actor: GovernanceActor,
    groupId: string,
    rawKind: unknown,
    rawSubjectId: unknown,
    options: { reason?: string | null } = {},
  ): GroupGovernancePublic {
    this.requireAdmin(actor);
    const kind = normalizeRepresentativeKind(rawKind);
    if (typeof rawSubjectId !== 'string' || rawSubjectId.trim().length === 0 || rawSubjectId.length > 100) {
      throw validationError('representative subjectId must be a non-empty string');
    }
    const subjectId = rawSubjectId.trim();
    const reason = typeof options.reason === 'string' && options.reason.trim().length > 0
      ? options.reason.trim().slice(0, 500)
      : null;

    return this.store.transaction(() => {
      const group = this.requireGroupRow(groupId, true);
      const existing = this.store.get<{ subject_id: string }>(
        'SELECT subject_id FROM group_representatives WHERE conversation_id = ? AND subject_kind = ? AND subject_id = ?',
        groupId,
        kind,
        subjectId,
      );
      if (!existing) throw notFound('representative_not_found', 'Group representative not found');
      const subjectName = this.store.get<{ name: string }>(
        kind === 'human'
          ? 'SELECT username AS name FROM users WHERE id = ?'
          : 'SELECT name FROM agents WHERE id = ?',
        subjectId,
      )?.name ?? subjectId;
      const now = this.nowMs();
      this.store.run(
        'DELETE FROM group_representatives WHERE conversation_id = ? AND subject_kind = ? AND subject_id = ?',
        groupId,
        kind,
        subjectId,
      );
      this.recordAudit('group.representative_revoked', actor, {
        groupId,
        groupLevel: group.group_level,
        subjectKind: kind,
        subjectId,
        subjectName,
        reason,
        ...operatorAuditData(actor),
      }, now);
      this.recomputeGroupState(groupId, { cause: 'representative_revoked', actor, now });
      return this.getGroupGovernance(groupId);
    });
  }

  setGroupLevel(
    actor: GovernanceActor,
    groupId: string,
    rawLevel: unknown,
    options: { reason?: string | null } = {},
  ): GroupGovernancePublic {
    this.requireAdmin(actor);
    const level = normalizeGroupLevel(rawLevel);
    const reason = typeof options.reason === 'string' && options.reason.trim().length > 0
      ? options.reason.trim().slice(0, 500)
      : null;
    return this.store.transaction(() => {
      const group = this.requireGroupRow(groupId, true);
      if (group.group_level === level) return this.getGroupGovernance(groupId);
      const upgrading = GROUP_LEVEL_RANK[level] > GROUP_LEVEL_RANK[group.group_level];
      const effectiveHumans = this.effectiveHumanRepresentativeCount(groupId);
      // High-level capacity always needs an accountable effective human; a
      // downgrade may leave the group frozen (for example G3->G2 without a
      // representative), while upgrades require the qualification up front.
      if (upgrading && requiresHumanRepresentative(level) && effectiveHumans === 0) {
        throw conflict(
          'group_requires_human_representative',
          'High-level groups require an effective authorized human representative before upgrade',
          { groupId, groupLevel: group.group_level, requestedLevel: level },
        );
      }
      const now = this.nowMs();
      const nowText = iso(now);
      this.store.run(
        'UPDATE chat_conversations SET group_level = ?, updated_at = ? WHERE id = ?',
        level,
        nowText,
        groupId,
      );
      this.recordAudit('group.level_changed', actor, {
        groupId,
        fromGroupLevel: group.group_level,
        toGroupLevel: level,
        reason,
        effectiveHumanRepresentativeCount: effectiveHumans,
        ...operatorAuditData(actor),
      }, now);
      this.recomputeGroupState(groupId, { cause: 'level_changed', actor, now });
      return this.getGroupGovernance(groupId);
    });
  }

  recomputeGroupState(
    groupId: string,
    trigger: { cause: string; actor: GovernanceActor; now?: number },
  ): GroupRecomputeResult | null {
    return this.store.transaction(() => {
      let group = this.getGroupRow(groupId);
      if (!group || group.kind !== 'group') return null;
      const now = trigger.now ?? this.nowMs();
      const nowText = iso(now);
      const effectiveHumans = this.effectiveHumanRepresentativeCount(groupId);
      const shouldFreeze = requiresHumanRepresentative(group.group_level) && effectiveHumans === 0;
      let frozenChanged = false;

      if (shouldFreeze) {
        if (group.frozen_at === null) {
          this.store.run(
            `UPDATE chat_conversations
             SET frozen_at = ?, freeze_reason = ?, updated_at = ?
             WHERE id = ? AND frozen_at IS NULL`,
            nowText,
            GROUP_FREEZE_NO_HUMAN,
            nowText,
            groupId,
          );
          group = this.getGroupRow(groupId) as GroupConversationRow;
          frozenChanged = true;
        }
        const result = this.reconcileGroupTasks(group, trigger, true, now);
        if (frozenChanged) {
          this.recordAudit('group.frozen', trigger.actor, {
            groupId,
            groupLevel: group.group_level,
            reason: GROUP_FREEZE_NO_HUMAN,
            cause: trigger.cause,
            taskIds: result.frozenTaskIds,
            effectiveHumanRepresentativeCount: effectiveHumans,
            ...operatorAuditData(trigger.actor),
          }, now);
        }
        return {
          groupFrozen: true,
          frozenChanged,
          frozenTaskIds: result.frozenTaskIds,
          stillFrozenTaskIds: result.stillFrozenTaskIds,
          unfrozenTaskIds: result.unfrozenTaskIds,
        };
      }

      if (group.frozen_at !== null) {
        this.store.run(
          'UPDATE chat_conversations SET frozen_at = NULL, freeze_reason = NULL, updated_at = ? WHERE id = ?',
          nowText,
          groupId,
        );
        group = this.getGroupRow(groupId) as GroupConversationRow;
        frozenChanged = true;
      }
      const result = this.reconcileGroupTasks(group, trigger, false, now);
      if (frozenChanged) {
        this.recordAudit('group.unfrozen', trigger.actor, {
          groupId,
          groupLevel: group.group_level,
          cause: trigger.cause,
          effectiveHumanRepresentativeCount: effectiveHumans,
          unfrozenTaskIds: result.unfrozenTaskIds,
          stillFrozenTaskIds: result.stillFrozenTaskIds,
          ...operatorAuditData(trigger.actor),
        }, now);
      }
      return {
        groupFrozen: false,
        frozenChanged,
        frozenTaskIds: result.frozenTaskIds,
        stillFrozenTaskIds: result.stillFrozenTaskIds,
        unfrozenTaskIds: result.unfrozenTaskIds,
      };
    });
  }

  /**
   * Bring tasks in one group in line with its current level/freeze state.
   * Eligible frozen tasks restore (keeping formal status, progress, deadline,
   * resources, history, and any interrupted-claim/takeover markers); tasks
   * above the group capacity stay frozen.
   */
  private reconcileGroupTasks(
    group: GroupConversationRow,
    trigger: { cause: string; actor: GovernanceActor },
    groupFrozen: boolean,
    now: number,
  ): { frozenTaskIds: string[]; stillFrozenTaskIds: string[]; unfrozenTaskIds: string[] } {
    const rows = this.store.all<FreezeTaskRow>(
      `SELECT t.id, t.status, t.authorization_level, t.responsible_group_id,
              t.assignee_agent_id, a.name AS assignee_name, t.claimed_at,
              t.lease_expires_at, t.lease_seconds, t.lease_token, t.lease_generation,
              t.executor_user_id, t.executor_name, t.execution_paused,
              t.frozen_at, t.freeze_reason, t.progress, t.remaining_work, t.resource_refs, t.deadline_at
       FROM tasks t
       LEFT JOIN agents a ON a.id = t.assignee_agent_id
       WHERE t.responsible_group_id = ? AND t.status NOT IN ('done', 'cancelled')
       ORDER BY t.created_at ASC, t.id ASC`,
      group.id,
    );
    const frozenTaskIds: string[] = [];
    const stillFrozenTaskIds: string[] = [];
    const unfrozenTaskIds: string[] = [];
    for (const row of rows) {
      if (groupFrozen) {
        if (row.frozen_at === null) {
          if (this.freezeTaskRow(row, TASK_FREEZE_GROUP_FROZEN, trigger, now)) {
            frozenTaskIds.push(row.id);
          }
        } else if (row.freeze_reason !== TASK_FREEZE_GROUP_FROZEN) {
          // Keep the original frozen time/history; sync only the current
          // blocking reason so reads reflect why the task is still frozen.
          this.store.run('UPDATE tasks SET freeze_reason = ? WHERE id = ?', TASK_FREEZE_GROUP_FROZEN, row.id);
        }
        stillFrozenTaskIds.push(row.id);
        continue;
      }
      if (!groupLevelAllowsTask(group.group_level, row.authorization_level)) {
        if (row.frozen_at === null) {
          if (this.freezeTaskRow(row, TASK_FREEZE_LEVEL_EXCEEDED, trigger, now)) {
            frozenTaskIds.push(row.id);
          }
        } else if (row.freeze_reason !== TASK_FREEZE_LEVEL_EXCEEDED) {
          this.store.run('UPDATE tasks SET freeze_reason = ? WHERE id = ?', TASK_FREEZE_LEVEL_EXCEEDED, row.id);
        }
        stillFrozenTaskIds.push(row.id);
      } else {
        if (row.frozen_at !== null) {
          if (this.unfreezeTaskRow(row, 'group_requalified', trigger, now)) {
            unfrozenTaskIds.push(row.id);
          }
        }
        // An L3 human executor who is no longer an effective representative
        // of this (still-qualified) group loses execution rights even when
        // another representative keeps the group unfrozen; clear the
        // executor and leave a takeover alert so a remaining rep can resume.
        this.invalidateExecutorRow(row, group.id, trigger, now);
      }
    }
    return { frozenTaskIds, stillFrozenTaskIds, unfrozenTaskIds };
  }

  private recordTaskEvent(input: FrozenTaskEventInput): void {
    const actor = actorColumns(input.actor);
    this.store.run(
      `INSERT INTO events (type, visibility, actor_kind, actor_agent_id, actor_name, task_id, message_id, related_agent_id, data_json, created_at)
       VALUES (?, 'board', ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      input.type,
      actor.kind,
      actor.agentId,
      actor.name,
      input.taskId,
      JSON.stringify(input.data),
      iso(input.now),
    );
  }

  private recordAudit(type: string, actor: GovernanceActor, data: Dict, now: number): void {
    const actorMeta = actorColumns(actor);
    this.store.run(
      `INSERT INTO events (type, visibility, actor_kind, actor_agent_id, actor_name, task_id, message_id, related_agent_id, data_json, created_at)
       VALUES (?, 'private', ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      type,
      actorMeta.kind,
      actorMeta.agentId,
      actorMeta.name,
      JSON.stringify(data),
      iso(now),
    );
  }

  /** Public audit hook for governance events recorded outside this module. */
  recordGovernanceEvent(type: string, actor: GovernanceActor, data: Dict): void {
    this.recordAudit(type, actor, data, this.nowMs());
  }

  private insertFreezeAlert(row: FreezeTaskRow, nowText: string): void {
    if (row.lease_generation <= 0) return;
    this.store.run(
      `INSERT INTO task_lease_alerts (
         task_id, lease_generation, created_at, reason,
         previous_assignee_agent_id, previous_assignee_name,
         previous_executor_user_id, previous_executor_name
       ) VALUES (?, ?, ?, 'frozen', ?, ?, ?, ?)
       ON CONFLICT(task_id, lease_generation) DO UPDATE SET
         reason = CASE WHEN task_lease_alerts.reason = 'expired' THEN 'expired' ELSE 'frozen' END,
         previous_assignee_agent_id = COALESCE(task_lease_alerts.previous_assignee_agent_id, excluded.previous_assignee_agent_id),
         previous_assignee_name = COALESCE(task_lease_alerts.previous_assignee_name, excluded.previous_assignee_name),
         previous_executor_user_id = COALESCE(task_lease_alerts.previous_executor_user_id, excluded.previous_executor_user_id),
         previous_executor_name = COALESCE(task_lease_alerts.previous_executor_name, excluded.previous_executor_name)`,
      row.id,
      row.lease_generation,
      nowText,
      row.assignee_agent_id,
      row.assignee_name,
      row.executor_user_id,
      row.executor_name,
    );
  }

  private freezeTaskRow(
    row: FreezeTaskRow,
    freezeReason: string,
    trigger: { cause: string; actor: GovernanceActor },
    now: number,
  ): boolean {
    if (row.frozen_at !== null || row.status === 'done' || row.status === 'cancelled') return false;
    const nowText = iso(now);
    const l3 = row.authorization_level === 'L3';
    const hasLease = row.lease_token !== null || row.lease_expires_at !== null;
    const hasExecutor = row.executor_user_id !== null;
    let executionPaused = Number(row.execution_paused) === 1;
    let leaseInvalidated = false;

    if (l3) {
      if (hasLease || hasExecutor) {
        this.insertFreezeAlert(row, nowText);
        this.store.run(
          `UPDATE tasks SET assignee_agent_id = NULL, claimed_at = NULL, lease_expires_at = NULL,
             lease_seconds = NULL, lease_token = NULL, executor_user_id = NULL, executor_name = NULL
           WHERE id = ?`,
          row.id,
        );
        leaseInvalidated = hasLease || hasExecutor;
      }
    } else if (hasLease) {
      if (row.status === 'in_progress' || row.status === 'blocked') executionPaused = true;
      this.store.run(
        `UPDATE tasks SET assignee_agent_id = NULL, claimed_at = NULL, lease_expires_at = NULL,
           lease_seconds = NULL, lease_token = NULL
         WHERE id = ?`,
        row.id,
      );
      leaseInvalidated = true;
    }

    const updated = this.store.run(
      `UPDATE tasks SET frozen_at = ?, freeze_reason = ?, execution_paused = ?, updated_at = ?
       WHERE id = ? AND frozen_at IS NULL`,
      nowText,
      freezeReason,
      executionPaused ? 1 : 0,
      nowText,
      row.id,
    );
    if (updated.changes === 0) return false;

    this.recordTaskEvent({
      type: 'task.frozen',
      actor: trigger.actor,
      taskId: row.id,
      now,
      data: {
        reason: freezeReason,
        cause: trigger.cause,
        sourceGroupId: row.responsible_group_id,
        authorizationLevel: row.authorization_level,
        formalStatus: row.status,
        previousAssigneeAgentId: row.assignee_agent_id,
        previousAssigneeName: row.assignee_name,
        previousExecutorUserId: row.executor_user_id,
        previousExecutorName: row.executor_name,
        leaseGeneration: row.lease_generation,
        leaseInvalidated,
        executionPaused,
        preservedProgress: row.progress,
        preservedRemainingWork: row.remaining_work,
        preservedResourceRefs: row.resource_refs,
        preservedDeadlineAt: row.deadline_at,
        ...operatorAuditData(trigger.actor),
      },
    });
    return true;
  }

  isL3AwaitingTakeoverRow(row: Pick<FreezeTaskRow, 'id' | 'authorization_level' | 'executor_user_id' | 'lease_generation'>): boolean {
    if (row.authorization_level !== 'L3' || row.executor_user_id !== null || row.lease_generation <= 0) return false;
    return (
      this.store.get<{ lease_generation: number }>(
        'SELECT lease_generation FROM task_lease_alerts WHERE task_id = ? AND lease_generation = ?',
        row.id,
        row.lease_generation,
      ) !== undefined
    );
  }

  private unfreezeTaskRow(
    row: FreezeTaskRow,
    cause: string,
    trigger: { cause: string; actor: GovernanceActor },
    now: number,
  ): boolean {
    const nowText = iso(now);
    const updated = this.store.run(
      `UPDATE tasks SET frozen_at = NULL, freeze_reason = NULL, updated_at = ?
       WHERE id = ? AND frozen_at IS NOT NULL`,
      nowText,
      row.id,
    );
    if (updated.changes === 0) return false;
    this.recordTaskEvent({
      type: 'task.unfrozen',
      actor: trigger.actor,
      taskId: row.id,
      now,
      data: {
        reason: cause,
        trigger: trigger.cause,
        fromFreezeReason: row.freeze_reason,
        responsibleGroupId: row.responsible_group_id,
        authorizationLevel: row.authorization_level,
        formalStatus: row.status,
        executionPaused: Number(row.execution_paused) === 1,
        awaitingTakeover: this.isL3AwaitingTakeoverRow(row),
        ...operatorAuditData(trigger.actor),
      },
    });
    return true;
  }

  /**
   * Clear an L3 human executor who is no longer an effective representative
   * of `groupId`, leaving a takeover alert at the current generation so a
   * remaining effective representative can take over. History (progress,
   * formal status, prior executor identity in the alert/event) is kept.
   * Returns true when an executor was cleared.
   */
  private invalidateExecutorRow(
    row: FreezeTaskRow,
    groupId: string,
    trigger: { cause: string; actor: GovernanceActor },
    now: number,
  ): boolean {
    if (row.authorization_level !== 'L3' || row.executor_user_id === null) return false;
    if (this.isEffectiveHumanRepresentative(groupId, row.executor_user_id)) return false;
    const nowText = iso(now);
    const previousExecutorUserId = row.executor_user_id;
    const previousExecutorName = row.executor_name;
    if (row.lease_generation > 0) {
      this.store.run(
        `INSERT INTO task_lease_alerts (
           task_id, lease_generation, created_at, reason,
           previous_assignee_agent_id, previous_assignee_name,
           previous_executor_user_id, previous_executor_name
         ) VALUES (?, ?, ?, 'executor_invalidated', ?, ?, ?, ?)
         ON CONFLICT(task_id, lease_generation) DO UPDATE SET
           reason = CASE WHEN task_lease_alerts.reason = 'expired' THEN 'expired' ELSE 'executor_invalidated' END,
           previous_assignee_agent_id = COALESCE(task_lease_alerts.previous_assignee_agent_id, excluded.previous_assignee_agent_id),
           previous_assignee_name = COALESCE(task_lease_alerts.previous_assignee_name, excluded.previous_assignee_name),
           previous_executor_user_id = COALESCE(excluded.previous_executor_user_id, task_lease_alerts.previous_executor_user_id),
           previous_executor_name = COALESCE(excluded.previous_executor_name, task_lease_alerts.previous_executor_name)`,
        row.id,
        row.lease_generation,
        nowText,
        row.assignee_agent_id,
        row.assignee_name,
        previousExecutorUserId,
        previousExecutorName,
      );
    }
    const updated = this.store.run(
      `UPDATE tasks SET executor_user_id = NULL, executor_name = NULL, updated_at = ?
       WHERE id = ? AND executor_user_id IS NOT NULL`,
      nowText,
      row.id,
    );
    if (updated.changes === 0) return false;
    this.recordTaskEvent({
      type: 'task.executor_invalidated',
      actor: trigger.actor,
      taskId: row.id,
      now,
      data: {
        reason: 'executor_not_effective_representative',
        cause: trigger.cause,
        sourceGroupId: groupId,
        responsibleGroupId: row.responsible_group_id,
        authorizationLevel: row.authorization_level,
        formalStatus: row.status,
        previousExecutorUserId,
        previousExecutorName,
        previousAssigneeAgentId: row.assignee_agent_id,
        previousAssigneeName: row.assignee_name,
        leaseGeneration: row.lease_generation,
        preservedProgress: row.progress,
        preservedRemainingWork: row.remaining_work,
        preservedResourceRefs: row.resource_refs,
        preservedDeadlineAt: row.deadline_at,
        ...operatorAuditData(trigger.actor),
      },
    });
    return true;
  }

  private isActiveAdminHuman(userId: string): boolean {
    const user = this.store.get<{ role: string; status: string }>(
      'SELECT role, status FROM users WHERE id = ?',
      userId,
    );
    return Boolean(user && user.role === 'admin' && user.status === 'active');
  }

  /**
   * Clear an L3 human executor who is not authorized for an ungrouped
   * task (只有现任 workspace admin 人类能接续无组 L3；组代表身份不随解绑
   * 保留). Leaves a takeover alert at the current generation so a session
   * admin can take over, mirroring the grouped invalidation path.
   * Returns true when an executor was cleared.
   */
  private invalidateExecutorRowUngrouped(
    row: FreezeTaskRow,
    trigger: { cause: string; actor: GovernanceActor },
    now: number,
  ): boolean {
    if (row.authorization_level !== 'L3' || row.executor_user_id === null) return false;
    if (this.isActiveAdminHuman(row.executor_user_id)) return false;
    const nowText = iso(now);
    const previousExecutorUserId = row.executor_user_id;
    const previousExecutorName = row.executor_name;
    if (row.lease_generation > 0) {
      this.store.run(
        `INSERT INTO task_lease_alerts (
           task_id, lease_generation, created_at, reason,
           previous_assignee_agent_id, previous_assignee_name,
           previous_executor_user_id, previous_executor_name
         ) VALUES (?, ?, ?, 'executor_invalidated', ?, ?, ?, ?)
         ON CONFLICT(task_id, lease_generation) DO UPDATE SET
           reason = CASE WHEN task_lease_alerts.reason = 'expired' THEN 'expired' ELSE 'executor_invalidated' END,
           previous_assignee_agent_id = COALESCE(task_lease_alerts.previous_assignee_agent_id, excluded.previous_assignee_agent_id),
           previous_assignee_name = COALESCE(task_lease_alerts.previous_assignee_name, excluded.previous_assignee_name),
           previous_executor_user_id = COALESCE(excluded.previous_executor_user_id, task_lease_alerts.previous_executor_user_id),
           previous_executor_name = COALESCE(excluded.previous_executor_name, task_lease_alerts.previous_executor_name)`,
        row.id,
        row.lease_generation,
        nowText,
        row.assignee_agent_id,
        row.assignee_name,
        previousExecutorUserId,
        previousExecutorName,
      );
    }
    const updated = this.store.run(
      `UPDATE tasks SET executor_user_id = NULL, executor_name = NULL, updated_at = ?
       WHERE id = ? AND executor_user_id IS NOT NULL`,
      nowText,
      row.id,
    );
    if (updated.changes === 0) return false;
    this.recordTaskEvent({
      type: 'task.executor_invalidated',
      actor: trigger.actor,
      taskId: row.id,
      now,
      data: {
        reason: 'executor_not_authorized_without_group',
        cause: trigger.cause,
        sourceGroupId: null,
        responsibleGroupId: row.responsible_group_id,
        authorizationLevel: row.authorization_level,
        formalStatus: row.status,
        previousExecutorUserId,
        previousExecutorName,
        previousAssigneeAgentId: row.assignee_agent_id,
        previousAssigneeName: row.assignee_name,
        leaseGeneration: row.lease_generation,
        preservedProgress: row.progress,
        preservedRemainingWork: row.remaining_work,
        preservedResourceRefs: row.resource_refs,
        preservedDeadlineAt: row.deadline_at,
        ...operatorAuditData(trigger.actor),
      },
    });
    return true;
  }

  /**
   * Public hook for ordinary group reassignment/transfer: if the task's
   * current L3 human executor is not authorized for the target group,
   * clear execution rights and leave a takeover alert. A null target
   * means the task was unbound (no responsible group); only an active
   * workspace-admin executor may remain.
   */
  invalidateExecutorIfNotEffective(
    taskId: string,
    targetGroupId: string | null,
    actor: GovernanceActor,
    cause: string,
  ): boolean {
    const row = this.store.get<FreezeTaskRow>(
      `SELECT t.id, t.status, t.authorization_level, t.responsible_group_id,
              t.assignee_agent_id, a.name AS assignee_name, t.claimed_at,
              t.lease_expires_at, t.lease_seconds, t.lease_token, t.lease_generation,
              t.executor_user_id, t.executor_name, t.execution_paused,
              t.frozen_at, t.freeze_reason, t.progress, t.remaining_work, t.resource_refs, t.deadline_at
       FROM tasks t
       LEFT JOIN agents a ON a.id = t.assignee_agent_id
       WHERE t.id = ?`,
      taskId,
    );
    if (!row) return false;
    if (targetGroupId === null) {
      return this.invalidateExecutorRowUngrouped(row, { cause, actor }, this.nowMs());
    }
    return this.invalidateExecutorRow(row, targetGroupId, { cause, actor }, this.nowMs());
  }

  /**
   * Freeze or restore groups affected by one human account being disabled.
   * Ungrouped L3 tasks are outside every group's recompute, so any
   * unauthorized ungrouped executor holding (for example after an
   * earlier unbind) is cleared here as well, leaving a takeover alert
   * for the workspace admin. Without this the disabled executor would
   * keep occupying the task and block both agent claim and admin
   * takeover.
   */
  recomputeGroupsForUser(
    userId: string,
    actor: GovernanceActor,
    cause = 'human_disabled',
  ): GroupRecomputeResult[] {
    return this.store.transaction(() => {
      const rows = this.store.all<{ conversation_id: string }>(
        "SELECT DISTINCT conversation_id FROM group_representatives WHERE subject_kind = 'human' AND subject_id = ?",
        userId,
      );
      const results: GroupRecomputeResult[] = [];
      for (const row of rows) {
        const result = this.recomputeGroupState(row.conversation_id, { cause, actor, now: this.nowMs() });
        if (result) results.push(result);
      }
      const ungrouped = this.store.all<FreezeTaskRow>(
        `SELECT t.id, t.status, t.authorization_level, t.responsible_group_id,
                t.assignee_agent_id, a.name AS assignee_name, t.claimed_at,
                t.lease_expires_at, t.lease_seconds, t.lease_token, t.lease_generation,
                t.executor_user_id, t.executor_name, t.execution_paused,
                t.frozen_at, t.freeze_reason, t.progress, t.remaining_work, t.resource_refs, t.deadline_at
         FROM tasks t
         LEFT JOIN agents a ON a.id = t.assignee_agent_id
         WHERE t.executor_user_id = ? AND t.responsible_group_id IS NULL
           AND t.authorization_level = 'L3' AND t.status NOT IN ('done', 'cancelled')
         ORDER BY t.created_at ASC, t.id ASC`,
        userId,
      );
      for (const row of ungrouped) {
        this.invalidateExecutorRowUngrouped(row, { cause, actor }, this.nowMs());
      }
      return results;
    });
  }
}
