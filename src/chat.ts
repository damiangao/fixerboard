import { canonicalJson, iso, isRecord, newId } from './util.ts';
import type { Dict } from './util.ts';
import { BoardStore } from './store.ts';
import { HttpError, conflict, forbidden, notFound, validationError } from './errors.ts';
import type { Actor } from './board.ts';
import { storedActorId, storedActorKind } from './board.ts';
import {
  GroupAuthorizationService,
  operatorAuditData,
} from './group-authorization.ts';
import type {
  GroupGovernancePublic,
  GroupLevel,
  GroupRepresentativePublic,
} from './group-authorization.ts';

// Private member-only chat: direct and named group conversations. The admin
// is an ordinary participant and must be added as a member like anyone else;
// there is no admin oversight bypass. Chat content is never written to the
// board events stream; only members can list, read, or send.

export type ChatKind = 'direct' | 'group';
export type ChatActorKind = 'admin' | 'agent' | 'member';
export type StoredChatActorKind = 'admin' | 'agent';

export interface ChatActorRef {
  kind: ChatActorKind;
  agentId: string | null;
  name: string;
  userId?: string;
}

export interface ChatMember extends ChatActorRef {
  kind: ChatActorKind;
  agentId: string | null;
  name: string;
  userId?: string;
}

export interface ChatConversationPublic {
  id: string;
  kind: ChatKind;
  name: string | null;
  createdBy: ChatActorRef;
  createdAt: string;
  updatedAt: string;
  members: ChatMember[];
  groupLevel: GroupLevel | null;
  frozen: boolean;
  frozenAt: string | null;
  freezeReason: string | null;
  representatives: GroupRepresentativePublic[];
  lastReadSeq: number;
  unreadCount: number;
  mentionCount: number;
  lastMessage: {
    id: string;
    seq: number;
    sender: ChatActorRef;
    preview: string;
    taskId: string | null;
    createdAt: string;
  } | null;
}

export interface ChatMessagePublic {
  id: string;
  seq: number;
  conversationId: string;
  sender: ChatActorRef;
  body: string;
  taskId: string | null;
  task: { id: string; title: string; status: string } | null;
  mentions: ChatMember[];
  createdAt: string;
}

export interface ChatHistoryPage {
  conversationId: string;
  messages: ChatMessagePublic[];
  nextCursor: number;
  prevCursor: number;
  hasMore: boolean;
  hasBefore: boolean;
}

export interface ChatDigestConversation {
  id: string;
  kind: ChatKind;
  name: string | null;
  unreadCount: number;
  mentionCount: number;
}

export interface ChatDigest {
  unreadCount: number;
  mentionCount: number;
  conversations: ChatDigestConversation[];
}

interface ConversationRow {
  id: string;
  kind: ChatKind;
  name: string | null;
  created_by_kind: StoredChatActorKind;
  created_by_agent_id: string | null;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  group_level: GroupLevel;
  frozen_at: string | null;
  freeze_reason: string | null;
}

interface MemberRow {
  member_key: string;
  actor_kind: StoredChatActorKind;
  actor_agent_id: string | null;
  actor_name: string;
  joined_at: string;
}

interface MessageRow {
  seq: number;
  id: string;
  conversation_id: string;
  sender_kind: StoredChatActorKind;
  sender_agent_id: string | null;
  sender_name: string;
  body: string;
  task_id: string | null;
  created_at: string;
}

interface MentionRow {
  message_id: string;
  member_key: string;
  actor_kind: StoredChatActorKind;
  actor_agent_id: string | null;
  actor_name: string;
}

interface IdempotencyRow {
  request_hash: string;
  resource_id: string;
}

// Mention candidates keep trailing periods so a member literally named
// "bob." can outrank "bob". Resolution first tries the exact token, then
// strips trailing sentence periods one at a time as a legacy fallback.
const MENTION_PATTERN = /@([A-Za-z0-9][A-Za-z0-9._-]*)/g;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_MEMBERS = 50;
const PREVIEW_LENGTH = 140;

interface ResolvedMember {
  key: string;
  kind: ChatActorKind;
  storedKind: StoredChatActorKind;
  storedAgentId: string | null;
  userId: string | null;
  name: string;
}

function actorMember(actor: Actor): ResolvedMember {
  if (actor.kind === 'admin') {
    return { key: 'admin', kind: 'admin', storedKind: 'admin', storedAgentId: null, userId: null, name: actor.name };
  }
  if (actor.kind === 'member') {
    return {
      key: actor.actorId,
      kind: 'member',
      storedKind: 'agent',
      storedAgentId: actor.actorId,
      userId: actor.userId,
      name: actor.name,
    };
  }
  return {
    key: actor.id,
    kind: 'agent',
    storedKind: 'agent',
    storedAgentId: actor.id,
    userId: null,
    name: actor.name,
  };
}

export class ChatService {
  readonly store: BoardStore;
  private readonly now: () => number;
  private readonly groupAuth: GroupAuthorizationService;

  constructor(store: BoardStore, options: { now?: () => number } = {}) {
    this.store = store;
    this.now = options.now ?? (() => Date.now());
    this.groupAuth = new GroupAuthorizationService(store, { now: this.now });
  }

  nowMs(): number {
    return this.now();
  }

  // -------------------------------------------------------------------------
  // Validation helpers
  // -------------------------------------------------------------------------

  private assertAllowedKeys(input: Dict, allowed: string[]): void {
    const unknown = Object.keys(input).filter((key) => input[key] !== undefined && !allowed.includes(key));
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
  }

  private requiredString(value: unknown, field: string, maxLength: number): string {
    if (typeof value !== 'string') throw validationError(`${field} must be a string`);
    const trimmed = value.trim();
    if (trimmed.length === 0) throw validationError(`${field} must not be empty`);
    if (trimmed.length > maxLength) throw validationError(`${field} must be at most ${maxLength} characters`);
    return trimmed;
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

  private actorKey(actor: Actor): string {
    if (actor.kind === 'admin') return 'admin';
    return actor.kind === 'member' ? `member:${actor.id}` : `agent:${actor.id}`;
  }

  private publicActorRef(kind: StoredChatActorKind, agentId: string | null, name: string): ChatActorRef {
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
  // Membership lookups
  // -------------------------------------------------------------------------

  private getConversationRow(conversationId: string): ConversationRow | undefined {
    return this.store.get<ConversationRow>('SELECT * FROM chat_conversations WHERE id = ?', conversationId);
  }

  private memberRows(conversationId: string): MemberRow[] {
    return this.store.all<MemberRow>(
      'SELECT * FROM chat_members WHERE conversation_id = ? ORDER BY joined_at ASC, member_key ASC',
      conversationId,
    );
  }

  private isMember(conversationId: string, key: string): boolean {
    const row = this.store.get<{ member_key: string }>(
      'SELECT member_key FROM chat_members WHERE conversation_id = ? AND member_key = ?',
      conversationId,
      key,
    );
    return row !== undefined;
  }

  private requireMemberConversation(actor: Actor, conversationId: string): ConversationRow {
    const row = this.getConversationRow(conversationId);
    if (!row) throw notFound('chat_not_found', 'Chat conversation not found');
    const me = actorMember(actor);
    if (!this.isMember(conversationId, me.key)) {
      // Non-members get the same 404 as a missing conversation so private
      // conversation existence is never disclosed.
      throw notFound('chat_not_found', 'Chat conversation not found');
    }
    return row;
  }

  private lastReadSeq(conversationId: string, key: string): number {
    const row = this.store.get<{ last_read_seq: number }>(
      'SELECT last_read_seq FROM chat_reads WHERE conversation_id = ? AND member_key = ?',
      conversationId,
      key,
    );
    return Number(row?.last_read_seq ?? 0);
  }

  private maxSeq(conversationId: string): number {
    const row = this.store.get<{ maxSeq: number | null }>(
      'SELECT MAX(seq) AS maxSeq FROM chat_messages WHERE conversation_id = ?',
      conversationId,
    );
    return Number(row?.maxSeq ?? 0);
  }

  private unreadCounts(conversationId: string, key: string, lastRead: number): { unread: number; mentions: number } {
    const unreadRow = this.store.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM chat_messages
       WHERE conversation_id = ? AND seq > ? AND sender_kind || ':' || COALESCE(sender_agent_id, '') <> ?`,
      conversationId,
      lastRead,
      key === 'admin' ? 'admin:' : `agent:${key}`,
    );
    const mentionRow = this.store.get<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM chat_mentions m
       JOIN chat_messages msg ON msg.id = m.message_id
       WHERE m.conversation_id = ? AND m.member_key = ? AND msg.seq > ?
         AND NOT (msg.sender_kind = ? AND COALESCE(msg.sender_agent_id, '') = ?)`,
      conversationId,
      key,
      lastRead,
      key === 'admin' ? 'admin' : 'agent',
      key === 'admin' ? '' : key,
    );
    return { unread: Number(unreadRow?.count ?? 0), mentions: Number(mentionRow?.count ?? 0) };
  }

  private lastMessageRow(conversationId: string): MessageRow | undefined {
    return this.store.get<MessageRow>(
      'SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1',
      conversationId,
    );
  }

  private mentionsFor(messageId: string): ChatMember[] {
    return this.store
      .all<MentionRow>(
        'SELECT * FROM chat_mentions WHERE message_id = ? ORDER BY actor_name COLLATE NOCASE ASC',
        messageId,
      )
      .map((row) => this.publicActorRef(row.actor_kind, row.actor_agent_id, row.actor_name));
  }

  private toMessagePublic(row: MessageRow): ChatMessagePublic {
    let task: ChatMessagePublic['task'] = null;
    if (row.task_id) {
      const taskRow = this.store.get<{ id: string; title: string; status: string }>(
        'SELECT id, title, status FROM tasks WHERE id = ?',
        row.task_id,
      );
      if (taskRow) task = { id: taskRow.id, title: taskRow.title, status: taskRow.status };
    }
    return {
      id: row.id,
      seq: Number(row.seq),
      conversationId: row.conversation_id,
      sender: this.publicActorRef(row.sender_kind, row.sender_agent_id, row.sender_name),
      body: row.body,
      taskId: row.task_id,
      task,
      mentions: this.mentionsFor(row.id),
      createdAt: row.created_at,
    };
  }

  private toConversationPublic(row: ConversationRow, actor: Actor): ChatConversationPublic {
    const me = actorMember(actor);
    const members = this.memberRows(row.id).map((member) =>
      this.publicActorRef(member.actor_kind, member.actor_agent_id, member.actor_name),
    );
    const lastRead = this.lastReadSeq(row.id, me.key);
    const counts = this.unreadCounts(row.id, me.key, lastRead);
    const last = this.lastMessageRow(row.id);
    const governance = row.kind === 'group' ? this.groupAuth.getGroupGovernance(row.id) : null;
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      createdBy: this.publicActorRef(row.created_by_kind, row.created_by_agent_id, row.created_by_name),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      members,
      groupLevel: governance ? governance.groupLevel : null,
      frozen: governance ? governance.frozen : false,
      frozenAt: governance ? governance.frozenAt : null,
      freezeReason: governance ? governance.freezeReason : null,
      representatives: governance ? governance.representatives : [],
      lastReadSeq: lastRead,
      unreadCount: counts.unread,
      mentionCount: counts.mentions,
      lastMessage: last
        ? {
            id: last.id,
            seq: Number(last.seq),
            sender: this.publicActorRef(last.sender_kind, last.sender_agent_id, last.sender_name),
            preview: last.body.length > PREVIEW_LENGTH ? `${last.body.slice(0, PREVIEW_LENGTH)}…` : last.body,
            taskId: last.task_id,
            createdAt: last.created_at,
          }
        : null,
    };
  }

  // -------------------------------------------------------------------------
  // Create / list / detail
  // -------------------------------------------------------------------------

  private resolveMembers(rawMembers: unknown): ResolvedMember[] {
    if (!Array.isArray(rawMembers)) throw validationError('members must be an array');
    if (rawMembers.length < 1 || rawMembers.length > MAX_MEMBERS) {
      throw validationError(`members must contain between 1 and ${MAX_MEMBERS} entries`);
    }
    const resolved: ResolvedMember[] = [];
    const seen = new Set<string>();
    for (const item of rawMembers) {
      if (!isRecord(item)) throw validationError('Each member must be an object');
      this.assertAllowedKeys(item, ['kind', 'agentId', 'agentName', 'userId', 'username']);
      const kind = item.kind;
      if (kind !== 'admin' && kind !== 'agent' && kind !== 'member') {
        throw validationError('Each member kind must be admin, member, or agent');
      }
      if (kind === 'admin') {
        if (item.agentId !== undefined || item.agentName !== undefined || item.userId !== undefined || item.username !== undefined) {
          throw validationError('Admin members must not carry member selectors');
        }
        const ref: ResolvedMember = {
          key: 'admin',
          kind: 'admin',
          storedKind: 'admin',
          storedAgentId: null,
          userId: null,
          name: 'admin',
        };
        if (!seen.has(ref.key)) {
          seen.add(ref.key);
          resolved.push(ref);
        }
        continue;
      }
      if (kind === 'member') {
        if (item.agentId !== undefined || item.agentName !== undefined) {
          throw validationError('Member entries must use userId or username, not agent selectors');
        }
        const hasUserId = item.userId !== undefined && item.userId !== null && item.userId !== '';
        const hasUsername = item.username !== undefined && item.username !== null && item.username !== '';
        if (hasUserId === hasUsername) {
          throw validationError('Member entries must provide exactly one of userId or username');
        }
        let user: { id: string; username: string; actor_agent_id: string } | undefined;
        if (hasUserId) {
          if (typeof item.userId !== 'string' || item.userId.length > 100) {
            throw validationError('userId must be a user id string');
          }
          user = this.store.get<{ id: string; username: string; actor_agent_id: string }>(
            "SELECT id, username, actor_agent_id FROM users WHERE id = ? AND role = 'member' AND status = 'active'",
            item.userId,
          );
          if (!user) throw notFound('member_not_found', `Member not found: ${item.userId}`);
        } else {
          if (typeof item.username !== 'string' || item.username.trim().length === 0 || item.username.trim().length > 64) {
            throw validationError('username must be a member username string');
          }
          user = this.store.get<{ id: string; username: string; actor_agent_id: string }>(
            "SELECT id, username, actor_agent_id FROM users WHERE username = ? COLLATE NOCASE AND role = 'member' AND status = 'active'",
            item.username.trim(),
          );
          if (!user) throw notFound('member_not_found', `Member not found: ${String(item.username).trim()}`);
        }
        if (!user.actor_agent_id) throw notFound('member_not_found', 'Member actor is unavailable');
        const key = user.actor_agent_id;
        if (!seen.has(key)) {
          seen.add(key);
          resolved.push({
            key,
            kind: 'member',
            storedKind: 'agent',
            storedAgentId: user.actor_agent_id,
            userId: user.id,
            name: user.username,
          });
        }
        continue;
      }
      if (item.userId !== undefined || item.username !== undefined) {
        throw validationError('Agent members must not carry member selectors');
      }
      const hasId = item.agentId !== undefined && item.agentId !== null && item.agentId !== '';
      const hasName = item.agentName !== undefined && item.agentName !== null && item.agentName !== '';
      if (hasId === hasName) {
        throw validationError('Agent members must provide exactly one of agentId or agentName');
      }
      const agentFilter = 'AND NOT EXISTS (SELECT 1 FROM users u WHERE u.actor_agent_id = agents.id)';
      let agent: { id: string; name: string } | undefined;
      if (hasId) {
        if (typeof item.agentId !== 'string' || item.agentId.length > 100) {
          throw validationError('agentId must be an agent id string');
        }
        agent = this.store.get<{ id: string; name: string }>(
          `SELECT id, name FROM agents WHERE id = ? ${agentFilter}`,
          item.agentId,
        );
        if (!agent) throw notFound('agent_not_found', `Agent not found: ${item.agentId}`);
      } else {
        if (typeof item.agentName !== 'string' || item.agentName.trim().length === 0 || item.agentName.trim().length > 40) {
          throw validationError('agentName must be an agent name string');
        }
        agent = this.store.get<{ id: string; name: string }>(
          `SELECT id, name FROM agents WHERE name = ? COLLATE NOCASE ${agentFilter}`,
          (item.agentName as string).trim(),
        );
        if (!agent) throw notFound('agent_not_found', `Agent not found: ${(item.agentName as string).trim()}`);
      }
      const key = agent.id;
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push({
          key,
          kind: 'agent',
          storedKind: 'agent',
          storedAgentId: agent.id,
          userId: null,
          name: agent.name,
        });
      }
    }
    return resolved;
  }

  createConversation(
    actor: Actor,
    rawInput: unknown,
  ): { conversation: ChatConversationPublic; replayed: boolean } {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['kind', 'name', 'members']);
    if (rawInput.kind !== 'direct' && rawInput.kind !== 'group') {
      throw validationError('kind must be direct or group');
    }
    const kind = rawInput.kind as ChatKind;
    let name: string | null = null;
    if (kind === 'group') {
      name = this.requiredString(rawInput.name, 'name', 100);
    } else if (rawInput.name !== undefined && rawInput.name !== null && String(rawInput.name).trim() !== '') {
      throw validationError('Direct conversations must not have a name');
    }

    const others = this.resolveMembers(rawInput.members);
    const me = actorMember(actor);
    const memberMap = new Map<string, ResolvedMember>();
    memberMap.set(me.key, me);
    for (const member of others) {
      if (member.key === me.key) continue;
      memberMap.set(member.key, member);
    }
    const members = [...memberMap.values()];
    if (kind === 'direct' && members.length !== 2) {
      throw validationError('A direct conversation needs exactly one other member besides you');
    }
    if (kind === 'group' && members.length < 2) {
      throw validationError('A group conversation needs at least one other member besides you');
    }
    if (members.length > MAX_MEMBERS) {
      throw validationError(`A conversation can have at most ${MAX_MEMBERS} members`);
    }

    const now = this.nowMs();
    const nowText = iso(now);
    let conversationId = '';
    let replayed = false;
    // Direct chats are get-or-create by member pair so retries and repeated
    // opens converge on one conversation instead of spawning duplicates. The
    // lookup must run inside the immediate write transaction: another server
    // instance could otherwise insert the same pair between an outer lookup
    // and our insert.
    this.store.transaction(() => {
      if (kind === 'direct') {
        const other = members.find((member) => member.key !== me.key) as ResolvedMember;
        const existingRows = this.store.all<{ id: string }>(
          `SELECT c.id FROM chat_conversations c
           JOIN chat_members m1 ON m1.conversation_id = c.id AND m1.member_key = ?
           JOIN chat_members m2 ON m2.conversation_id = c.id AND m2.member_key = ?
           WHERE c.kind = 'direct'
             AND (SELECT COUNT(*) FROM chat_members WHERE conversation_id = c.id) = 2
           ORDER BY c.created_at ASC, c.id ASC LIMIT 1`,
          me.key,
          other.key,
        );
        if (existingRows.length > 0) {
          conversationId = existingRows[0]?.id as string;
          replayed = true;
          return;
        }
      }

      const createdId = newId('chat');
      this.store.run(
        `INSERT INTO chat_conversations (id, kind, name, created_by_kind, created_by_agent_id, created_by_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        createdId,
        kind,
        name,
        storedActorKind(actor),
        storedActorId(actor),
        actor.name,
        nowText,
        nowText,
      );
      for (const member of members) {
        this.store.run(
          `INSERT INTO chat_members (conversation_id, member_key, actor_kind, actor_agent_id, actor_name, joined_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          createdId,
          member.key,
          member.storedKind,
          member.storedAgentId,
          member.name,
          nowText,
        );
      }
      conversationId = createdId;
    });
    const stored = this.getConversationRow(conversationId) as ConversationRow;
    return { conversation: this.toConversationPublic(stored, actor), replayed };
  }

  listConversations(actor: Actor): ChatConversationPublic[] {
    const me = actorMember(actor);
    const rows = this.store.all<ConversationRow>(
      `SELECT c.* FROM chat_conversations c
       JOIN chat_members m ON m.conversation_id = c.id AND m.member_key = ?
       ORDER BY c.updated_at DESC, c.id ASC`,
      me.key,
    );
    return rows.map((row) => this.toConversationPublic(row, actor));
  }

  getConversation(actor: Actor, conversationId: string): ChatConversationPublic {
    const row = this.requireMemberConversation(actor, conversationId);
    return this.toConversationPublic(row, actor);
  }

  // -------------------------------------------------------------------------
  // Group governance: explicit capacity, representatives, membership, leave
  // -------------------------------------------------------------------------

  private requireGroupRow(conversationId: string): ConversationRow {
    const row = this.getConversationRow(conversationId);
    if (!row || row.kind !== 'group') throw notFound('chat_not_found', 'Chat conversation not found');
    return row;
  }

  /** Governance metadata never includes chat messages or private history. */
  getGroupGovernance(actor: Actor, groupId: string): GroupGovernancePublic {
    this.requireGroupRow(groupId);
    if (actor.kind !== 'admin') this.requireMemberConversation(actor, groupId);
    return this.groupAuth.getGroupGovernance(groupId);
  }

  listGroupGovernance(actor: Actor): GroupGovernancePublic[] {
    if (actor.kind !== 'admin') throw new HttpError(403, 'forbidden', 'This operation requires the board admin');
    return this.groupAuth.listGroupGovernance();
  }

  setGroupLevel(actor: Actor, groupId: string, rawInput: unknown): GroupGovernancePublic {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['groupLevel', 'reason']);
    let reason: string | null = null;
    if (rawInput.reason !== undefined) {
      if (typeof rawInput.reason !== 'string' || rawInput.reason.length > 500) {
        throw validationError('reason must be a string of at most 500 characters');
      }
      reason = rawInput.reason.trim() || null;
    }
    return this.groupAuth.setGroupLevel(actor, groupId, rawInput.groupLevel, { reason });
  }

  authorizeRepresentative(
    actor: Actor,
    groupId: string,
    kind: unknown,
    subjectId: string,
    rawInput: unknown = {},
  ): GroupGovernancePublic {
    let reason: string | null = null;
    if (rawInput !== undefined && rawInput !== null && !(isRecord(rawInput) && Object.keys(rawInput).length === 0)) {
      if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
      this.assertAllowedKeys(rawInput, ['reason']);
      if (rawInput.reason !== undefined) {
        if (typeof rawInput.reason !== 'string' || rawInput.reason.length > 500) {
          throw validationError('reason must be a string of at most 500 characters');
        }
        reason = rawInput.reason.trim() || null;
      }
    }
    return this.groupAuth.authorizeRepresentative(actor, groupId, kind, subjectId, { reason });
  }

  revokeRepresentative(
    actor: Actor,
    groupId: string,
    kind: unknown,
    subjectId: string,
    options: { reason?: string | null } = {},
  ): GroupGovernancePublic {
    return this.groupAuth.revokeRepresentative(actor, groupId, kind, subjectId, options);
  }

  leaveGroup(actor: Actor, groupId: string): { left: true; group: GroupGovernancePublic } {
    this.requireGroupRow(groupId);
    const me = actorMember(actor);
    return this.store.transaction(() => {
      const membership = this.store.get<MemberRow>(
        'SELECT * FROM chat_members WHERE conversation_id = ? AND member_key = ?',
        groupId,
        me.key,
      );
      if (!membership) throw notFound('chat_not_found', 'Chat conversation not found');
      const now = this.nowMs();
      const nowText = iso(now);
      this.store.run(
        'DELETE FROM chat_members WHERE conversation_id = ? AND member_key = ?',
        groupId,
        me.key,
      );
      this.store.run('UPDATE chat_conversations SET updated_at = ? WHERE id = ?', nowText, groupId);
      this.groupAuth.recordGovernanceEvent('group.member_left', actor, {
        groupId,
        memberKey: membership.member_key,
        storedActorKind: membership.actor_kind,
        storedAgentId: membership.actor_agent_id,
        memberName: membership.actor_name,
        subjectKind: actor.kind === 'member' ? 'human' : actor.kind === 'admin' ? 'admin' : 'agent',
        subjectId: actor.kind === 'member' ? actor.userId : actor.kind === 'admin' ? (actor.userId ?? 'admin') : actor.id,
        ...operatorAuditData(actor),
      });
      this.groupAuth.recomputeGroupState(groupId, { cause: 'member_left', actor, now });
      return { left: true as const, group: this.groupAuth.getGroupGovernance(groupId) };
    });
  }

  addGroupMembers(actor: Actor, groupId: string, rawInput: unknown): GroupGovernancePublic {
    let rawMembers: unknown[];
    if (isRecord(rawInput) && Array.isArray(rawInput.members)) {
      this.assertAllowedKeys(rawInput, ['members']);
      rawMembers = rawInput.members;
    } else if (isRecord(rawInput)) {
      rawMembers = [rawInput];
    } else {
      throw validationError('Request body must be a JSON object');
    }
    this.requireGroupRow(groupId);
    const me = actorMember(actor);
    const resolved = this.resolveMembers(rawMembers);
    const adminNotMember = actor.kind === 'admin' && !this.isMember(groupId, me.key);
    if (actor.kind !== 'admin' && !this.isMember(groupId, me.key)) {
      throw notFound('chat_not_found', 'Chat conversation not found');
    }
    if (adminNotMember && resolved.some((member) => member.key === 'admin')) {
      throw forbidden('Admin governance can add other members but cannot add the shared admin membership itself');
    }
    return this.store.transaction(() => {
      const existing = new Set(this.memberRows(groupId).map((member) => member.member_key));
      const additions = resolved.filter((member) => !existing.has(member.key));
      if (existing.size + additions.length > MAX_MEMBERS) {
        throw validationError(`A conversation can have at most ${MAX_MEMBERS} members`);
      }
      const now = this.nowMs();
      const nowText = iso(now);
      for (const member of additions) {
        this.store.run(
          `INSERT INTO chat_members (conversation_id, member_key, actor_kind, actor_agent_id, actor_name, joined_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          groupId,
          member.key,
          member.storedKind,
          member.storedAgentId,
          member.name,
          nowText,
        );
        this.groupAuth.recordGovernanceEvent('group.member_added', actor, {
          groupId,
          memberKey: member.key,
          memberKind: member.kind,
          memberName: member.name,
          subjectKind: member.kind === 'member' ? 'human' : member.kind === 'admin' ? 'admin' : 'agent',
          subjectId: member.kind === 'member' ? (member.userId ?? member.key) : member.key,
          ...operatorAuditData(actor),
        });
      }
      if (additions.length > 0) {
        this.store.run('UPDATE chat_conversations SET updated_at = ? WHERE id = ?', nowText, groupId);
        this.groupAuth.recomputeGroupState(groupId, { cause: 'member_added', actor, now });
      }
      return this.groupAuth.getGroupGovernance(groupId);
    });
  }

  // -------------------------------------------------------------------------
  // History, send, read
  // -------------------------------------------------------------------------

  listMessages(
    actor: Actor,
    conversationId: string,
    options: { after?: number | string; before?: number | string; limit?: number | string } = {},
  ): ChatHistoryPage {
    this.requireMemberConversation(actor, conversationId);
    const afterRaw = options.after === undefined || options.after === '' ? 0 : Number(options.after);
    if (!Number.isInteger(afterRaw) || afterRaw < 0) {
      throw validationError('after must be a non-negative integer cursor');
    }
    const beforeRaw = options.before === undefined || options.before === '' ? null : Number(options.before);
    if (beforeRaw !== null && (!Number.isInteger(beforeRaw) || beforeRaw < 0)) {
      throw validationError('before must be a non-negative integer cursor');
    }
    const limitRaw = options.limit === undefined || options.limit === '' ? 50 : Number(options.limit);
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 200) {
      throw validationError('limit must be an integer between 1 and 200');
    }

    let messages: ChatMessagePublic[];
    let hasMore: boolean;
    let hasBefore: boolean;
    if (beforeRaw !== null) {
      const rows = this.store.all<MessageRow>(
        'SELECT * FROM chat_messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
        conversationId,
        beforeRaw,
        limitRaw + 1,
      );
      hasBefore = rows.length > limitRaw;
      const page = (hasBefore ? rows.slice(0, limitRaw) : rows).slice().reverse();
      messages = page.map((row) => this.toMessagePublic(row));
      hasMore = messages.length > 0;
    } else {
      const rows = this.store.all<MessageRow>(
        'SELECT * FROM chat_messages WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
        conversationId,
        afterRaw,
        limitRaw + 1,
      );
      hasMore = rows.length > limitRaw;
      const page = hasMore ? rows.slice(0, limitRaw) : rows;
      messages = page.map((row) => this.toMessagePublic(row));
      hasBefore = messages.length > 0;
    }
    const firstSeq = messages.length > 0 ? Number(messages[0]?.seq) : afterRaw;
    const lastSeq = messages.length > 0 ? Number(messages[messages.length - 1]?.seq) : afterRaw;
    // hasBefore in forward mode means "there is history before this page";
    // refine it against the actual minimum seq so the UI can offer
    // "load older" only when older rows exist.
    if (beforeRaw === null && messages.length > 0) {
      const older = this.store.get<{ count: number }>(
        'SELECT COUNT(*) AS count FROM chat_messages WHERE conversation_id = ? AND seq < ?',
        conversationId,
        firstSeq,
      );
      hasBefore = Number(older?.count ?? 0) > 0;
    }
    if (beforeRaw !== null) {
      const newer = this.store.get<{ count: number }>(
        'SELECT COUNT(*) AS count FROM chat_messages WHERE conversation_id = ? AND seq > ?',
        conversationId,
        lastSeq,
      );
      hasMore = Number(newer?.count ?? 0) > 0;
    }
    return {
      conversationId,
      messages,
      nextCursor: lastSeq,
      prevCursor: firstSeq,
      hasMore,
      hasBefore,
    };
  }

  private parseMentions(
    body: string,
    conversationId: string,
    senderKey: string,
  ): Array<{ storedKind: StoredChatActorKind; storedAgentId: string | null; name: string; key: string }> {
    const members = this.memberRows(conversationId);
    const byName = new Map<string, { storedKind: StoredChatActorKind; storedAgentId: string | null; name: string; key: string }>();
    for (const member of members) {
      byName.set(member.actor_name.toLowerCase(), {
        storedKind: member.actor_kind,
        storedAgentId: member.actor_agent_id,
        name: member.actor_name,
        key: member.member_key,
      });
    }
    const resolveMention = (token: string) => {
      let candidate = token;
      for (;;) {
        const member = byName.get(candidate);
        if (member) return member;
        if (!candidate.endsWith('.')) return undefined;
        candidate = candidate.slice(0, -1);
      }
    };
    const found: Array<{ storedKind: StoredChatActorKind; storedAgentId: string | null; name: string; key: string }> = [];
    const seen = new Set<string>();
    for (const match of body.matchAll(MENTION_PATTERN)) {
      const token = (match[1] as string).toLowerCase();
      const member = resolveMention(token);
      if (!member || member.key === senderKey || seen.has(member.key)) continue;
      seen.add(member.key);
      found.push(member);
    }
    return found;
  }

  sendMessage(
    actor: Actor,
    conversationId: string,
    rawInput: unknown,
    options: { idempotencyKey?: string } = {},
  ): { message: ChatMessagePublic; replayed: boolean } {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['body', 'taskId']);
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

    const idempotencyKey = this.normalizeIdempotencyKey(options.idempotencyKey);
    // Retry keys are scoped per actor, but the same key+body in a different
    // conversation must be a new send rather than a replay of another chat.
    const requestHash = canonicalJson({ conversationId, payload: rawInput });
    const actorKey = this.actorKey(actor);
    const me = actorMember(actor);

    const outcome = this.store.transaction(() => {
      this.requireMemberConversation(actor, conversationId);
      if (idempotencyKey) {
        const existing = this.store.get<IdempotencyRow>(
          'SELECT request_hash, resource_id FROM idempotency_keys WHERE scope = ? AND actor_key = ? AND key = ?',
          'chat.send',
          actorKey,
          idempotencyKey,
        );
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw conflict('idempotency_conflict', 'Idempotency-Key was already used with a different request payload');
          }
          const original = this.store.get<MessageRow>('SELECT * FROM chat_messages WHERE id = ?', existing.resource_id);
          if (!original) throw notFound('chat_message_not_found', 'Original chat message not found');
          return { messageId: original.id, seq: Number(original.seq), replayed: true };
        }
      }
      if (taskId) {
        const task = this.store.get<{ id: string }>('SELECT id FROM tasks WHERE id = ?', taskId);
        if (!task) throw notFound('task_not_found', 'Referenced task not found');
      }

      const now = this.nowMs();
      const nowText = iso(now);
      const messageId = newId('chat');
      const inserted = this.store.run(
        `INSERT INTO chat_messages (id, conversation_id, sender_kind, sender_agent_id, sender_name, body, task_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        messageId,
        conversationId,
        storedActorKind(actor),
        storedActorId(actor),
        actor.name,
        body,
        taskId,
        nowText,
      );
      const seq = Number(inserted.lastInsertRowid);
      for (const mention of this.parseMentions(body, conversationId, me.key)) {
        this.store.run(
          `INSERT OR IGNORE INTO chat_mentions (message_id, conversation_id, member_key, actor_kind, actor_agent_id, actor_name)
           VALUES (?, ?, ?, ?, ?, ?)`,
          messageId,
          conversationId,
          mention.key,
          mention.storedKind,
          mention.storedAgentId,
          mention.name,
        );
      }
      this.store.run('UPDATE chat_conversations SET updated_at = ? WHERE id = ?', nowText, conversationId);
      // Deliberately no board event: chat bodies are private and must not
      // enter the shared events stream.
      if (idempotencyKey) {
        this.store.run(
          'INSERT INTO idempotency_keys (scope, actor_key, key, request_hash, resource_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          'chat.send',
          actorKey,
          idempotencyKey,
          requestHash,
          messageId,
          nowText,
        );
      }
      return { messageId, seq, replayed: false };
    });

    const row = this.store.get<MessageRow>('SELECT * FROM chat_messages WHERE id = ?', outcome.messageId);
    if (!row) throw notFound('chat_message_not_found', 'Chat message not found');
    return { message: this.toMessagePublic(row), replayed: outcome.replayed };
  }

  markRead(
    actor: Actor,
    conversationId: string,
    rawInput: unknown,
  ): { conversationId: string; lastReadSeq: number; unreadCount: number; mentionCount: number } {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    this.assertAllowedKeys(rawInput, ['seq', 'messageId']);
    const hasSeq = rawInput.seq !== undefined && rawInput.seq !== null;
    const hasMessageId = rawInput.messageId !== undefined && rawInput.messageId !== null && rawInput.messageId !== '';
    if (hasSeq === hasMessageId) {
      throw validationError('Provide exactly one of seq or messageId');
    }
    const me = actorMember(actor);
    const nowText = iso(this.nowMs());
    const lastRead = this.store.transaction(() => {
      this.requireMemberConversation(actor, conversationId);
      let targetSeq: number;
      if (hasMessageId) {
        if (typeof rawInput.messageId !== 'string' || rawInput.messageId.length > 100) {
          throw validationError('messageId must be a chat message id string');
        }
        const message = this.store.get<{ seq: number }>(
          'SELECT seq FROM chat_messages WHERE id = ? AND conversation_id = ?',
          rawInput.messageId,
          conversationId,
        );
        if (!message) throw notFound('chat_message_not_found', 'Chat message not found in this conversation');
        targetSeq = Number(message.seq);
      } else {
        if (typeof rawInput.seq !== 'number' || !Number.isInteger(rawInput.seq) || rawInput.seq < 0) {
          throw validationError('seq must be a non-negative integer');
        }
        targetSeq = rawInput.seq;
      }
      const max = this.maxSeq(conversationId);
      if (targetSeq > max) targetSeq = max;
      const current = this.lastReadSeq(conversationId, me.key);
      const next = Math.max(current, targetSeq);
      this.store.run(
        `INSERT INTO chat_reads (conversation_id, member_key, last_read_seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(conversation_id, member_key) DO UPDATE SET last_read_seq = excluded.last_read_seq, updated_at = excluded.updated_at`,
        conversationId,
        me.key,
        next,
        nowText,
      );
      return next;
    });
    const counts = this.unreadCounts(conversationId, me.key, lastRead);
    return {
      conversationId,
      lastReadSeq: lastRead,
      unreadCount: counts.unread,
      mentionCount: counts.mentions,
    };
  }

  // -------------------------------------------------------------------------
  // Compact digest for agent inbox / check-in hints (no message bodies)
  // -------------------------------------------------------------------------

  getChatSummary(agentId: string, now = this.nowMs()): ChatDigest {
    void now;
    const rows = this.store.all<{ id: string; kind: ChatKind; name: string | null }>(
      `SELECT c.id, c.kind, c.name FROM chat_conversations c
       JOIN chat_members m ON m.conversation_id = c.id AND m.member_key = ?
       ORDER BY c.updated_at DESC, c.id ASC`,
      agentId,
    );
    const conversations: ChatDigestConversation[] = [];
    let unreadCount = 0;
    let mentionCount = 0;
    for (const row of rows) {
      const lastRead = this.lastReadSeq(row.id, agentId);
      const counts = this.unreadCounts(row.id, agentId, lastRead);
      if (counts.unread <= 0 && counts.mentions <= 0) continue;
      unreadCount += counts.unread;
      mentionCount += counts.mentions;
      conversations.push({
        id: row.id,
        kind: row.kind,
        name: row.name,
        unreadCount: counts.unread,
        mentionCount: counts.mentions,
      });
    }
    return { unreadCount, mentionCount, conversations };
  }
}
