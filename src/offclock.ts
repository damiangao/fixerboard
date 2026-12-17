import type { BoardService, Priority, TaskKind, TaskStatus } from './board.ts';
import type { Actor } from './board.ts';
import type { BoardStore } from './store.ts';
import { HttpError, conflict, forbidden, validationError } from './errors.ts';
import { isRecord, iso, newId } from './util.ts';

export const OFFCLOCK_SETTING_KEY = 'offclock_active';

interface StoredOffclock {
  id: string;
  startedAt: string;
  startCursor: number;
}

export interface OffclockTask {
  id: string;
  kind: TaskKind;
  title: string;
  status: TaskStatus;
  priority: Priority;
  progress: number;
  parentId: string | null;
  assignee: { id: string; name: string; role: string } | null;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  duringAbsence: boolean;
  absenceChangedAt: string | null;
}

export interface OffclockSubmission extends OffclockTask {
  stillInReview: boolean;
}

export interface OffclockCounts {
  submittedDuringAbsence: number;
  pendingReviews: number;
  newPendingReviews: number;
  preexistingPendingReviews: number;
  blockedTasks: number;
  newBlockedTasks: number;
  preexistingBlockedTasks: number;
}

export interface OffclockBriefing {
  id: string;
  startedAt: string;
  startedBy: 'admin';
  startCursor: number;
  generatedAt: string;
  counts: OffclockCounts;
  submittedDuringAbsence: OffclockSubmission[];
  pendingReviews: OffclockTask[];
  blockedTasks: OffclockTask[];
}

export interface OffclockStatus {
  active: boolean;
  offclock: OffclockBriefing | null;
  serverTime: string;
}

export interface OffclockEnded {
  id: string;
  startedAt: string;
  endedAt: string;
  startCursor: number;
  endCursor: number;
  counts: OffclockCounts;
}

export interface OffclockEndResult {
  active: false;
  offclock: null;
  ended: OffclockEnded;
  serverTime: string;
}

interface TaskBriefingRow {
  id: string;
  kind: TaskKind;
  title: string;
  status: TaskStatus;
  priority: Priority;
  progress: number;
  parent_id: string | null;
  assignee_agent_id: string | null;
  assignee_name: string | null;
  assignee_role: string | null;
  created_at: string;
  updated_at: string;
  submitted_at: string | null;
}

interface StatusEventRow {
  id: number;
  task_id: string | null;
  data_json: string;
  created_at: string;
}

interface AbsenceChange {
  eventId: number;
  at: string;
}

const TASK_BRIEFING_SELECT = `
  SELECT t.id, t.kind, t.title, t.status, t.priority, t.progress, t.parent_id,
         t.assignee_agent_id, a.name AS assignee_name, a.role AS assignee_role,
         t.created_at, t.updated_at, t.submitted_at
  FROM tasks t
  LEFT JOIN agents a ON a.id = t.assignee_agent_id
`;

function compareIso(a: string | null, b: string | null): number {
  return (a ?? '').localeCompare(b ?? '');
}

export class OffclockService {
  readonly store: BoardStore;
  readonly board: BoardService;
  private readonly now: () => number;

  constructor(store: BoardStore, board: BoardService, options: { now?: () => number } = {}) {
    this.store = store;
    this.board = board;
    this.now = options.now ?? (() => Date.now());
  }

  private requireAdmin(actor: Actor): void {
    if (actor.kind !== 'admin') throw forbidden('Offclock requires the board admin token');
  }

  private readActive(): StoredOffclock | null {
    const raw = this.store.getSetting(OFFCLOCK_SETTING_KEY);
    if (raw === undefined) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      parsed = null;
    }
    if (
      isRecord(parsed) &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0 &&
      typeof parsed.startedAt === 'string' &&
      typeof parsed.startCursor === 'number' &&
      Number.isInteger(parsed.startCursor) &&
      parsed.startCursor >= 0
    ) {
      return { id: parsed.id, startedAt: parsed.startedAt, startCursor: parsed.startCursor };
    }
    throw new HttpError(500, 'offclock_state_corrupt', 'Stored Offclock state is invalid');
  }

  private maxEventId(): number {
    const row = this.store.get<{ maxId: number | null }>('SELECT MAX(id) AS maxId FROM events');
    return Number(row?.maxId ?? 0);
  }

  private toBriefingTask(
    row: TaskBriefingRow,
    duringAbsence: boolean,
    absenceChangedAt: string | null,
  ): OffclockTask {
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      status: row.status,
      priority: row.priority,
      progress: Number(row.progress),
      parentId: row.parent_id,
      assignee: row.assignee_agent_id
        ? {
            id: row.assignee_agent_id,
            name: row.assignee_name ?? 'unknown',
            role: row.assignee_role ?? 'agent',
          }
        : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      submittedAt: row.submitted_at,
      duringAbsence,
      absenceChangedAt,
    };
  }

  private loadTaskRowsByIds(ids: string[]): TaskBriefingRow[] {
    const rows: TaskBriefingRow[] = [];
    for (let offset = 0; offset < ids.length; offset += 200) {
      const chunk = ids.slice(offset, offset + 200);
      const placeholders = chunk.map(() => '?').join(', ');
      rows.push(
        ...this.store.all<TaskBriefingRow>(
          `${TASK_BRIEFING_SELECT} WHERE t.id IN (${placeholders})`,
          ...chunk,
        ),
      );
    }
    return rows;
  }

  private buildBriefing(session: StoredOffclock, now: number): OffclockBriefing {
    const statusEvents = this.store.all<StatusEventRow>(
      `SELECT id, task_id, data_json, created_at
       FROM events
       WHERE id > ? AND type = 'task.status_changed'
       ORDER BY id ASC`,
      session.startCursor,
    );
    const reviewSubmissions = new Map<string, AbsenceChange>();
    const blockedChanges = new Map<string, AbsenceChange>();
    for (const event of statusEvents) {
      if (!event.task_id) continue;
      let data: unknown;
      try {
        data = JSON.parse(event.data_json) as unknown;
      } catch {
        continue;
      }
      if (!isRecord(data)) continue;
      if (data.to === 'review') {
        reviewSubmissions.set(event.task_id, { eventId: Number(event.id), at: event.created_at });
      } else if (data.to === 'blocked') {
        blockedChanges.set(event.task_id, { eventId: Number(event.id), at: event.created_at });
      }
    }

    const currentRows = this.store.all<TaskBriefingRow>(
      `${TASK_BRIEFING_SELECT}
       WHERE t.status IN ('review', 'blocked')
       ORDER BY t.created_at ASC, t.id ASC`,
    );
    const rowsById = new Map(currentRows.map((row) => [row.id, row]));
    const missingSubmissionIds = [...reviewSubmissions.keys()].filter((id) => !rowsById.has(id));
    if (missingSubmissionIds.length > 0) {
      for (const row of this.loadTaskRowsByIds(missingSubmissionIds)) rowsById.set(row.id, row);
    }

    const submittedDuringAbsence: OffclockSubmission[] = [];
    const submissionEntries = [...reviewSubmissions.entries()].sort((a, b) => a[1].eventId - b[1].eventId);
    for (const [taskId, change] of submissionEntries) {
      const row = rowsById.get(taskId);
      if (!row) continue;
      submittedDuringAbsence.push({
        ...this.toBriefingTask(row, true, change.at),
        stillInReview: row.status === 'review',
      });
    }

    const pendingReviews = currentRows
      .filter((row) => row.status === 'review')
      .map((row) => {
        const change = reviewSubmissions.get(row.id);
        return this.toBriefingTask(row, change !== undefined, change?.at ?? null);
      })
      .sort((a, b) => compareIso(a.submittedAt ?? a.updatedAt, b.submittedAt ?? b.updatedAt) || a.id.localeCompare(b.id));

    const blockedTasks = currentRows
      .filter((row) => row.status === 'blocked')
      .map((row) => {
        const change = blockedChanges.get(row.id);
        return this.toBriefingTask(row, change !== undefined, change?.at ?? null);
      })
      .sort((a, b) => compareIso(a.createdAt, b.createdAt) || a.id.localeCompare(b.id));

    const newPendingReviews = pendingReviews.filter((task) => task.duringAbsence).length;
    const newBlockedTasks = blockedTasks.filter((task) => task.duringAbsence).length;
    return {
      id: session.id,
      startedAt: session.startedAt,
      startedBy: 'admin',
      startCursor: session.startCursor,
      generatedAt: iso(now),
      counts: {
        submittedDuringAbsence: submittedDuringAbsence.length,
        pendingReviews: pendingReviews.length,
        newPendingReviews,
        preexistingPendingReviews: pendingReviews.length - newPendingReviews,
        blockedTasks: blockedTasks.length,
        newBlockedTasks,
        preexistingBlockedTasks: blockedTasks.length - newBlockedTasks,
      },
      submittedDuringAbsence,
      pendingReviews,
      blockedTasks,
    };
  }

  private statusFor(active: StoredOffclock | null, now: number): OffclockStatus {
    return {
      active: active !== null,
      offclock: active ? this.buildBriefing(active, now) : null,
      serverTime: iso(now),
    };
  }

  start(actor: Actor): OffclockStatus {
    this.requireAdmin(actor);
    return this.store.transaction(() => {
      const existing = this.readActive();
      if (existing) {
        throw conflict('offclock_already_active', 'An Offclock briefing is already active; end it before starting another.', {
          id: existing.id,
          startedAt: existing.startedAt,
          startCursor: existing.startCursor,
        });
      }
      // Settle expired leases before capturing the boundary so the cursor and
      // pre-existing review/blocked queues describe one consistent instant.
      this.board.reapExpiredLeases();
      const now = this.now();
      const next: StoredOffclock = {
        id: newId('off'),
        startedAt: iso(now),
        startCursor: this.maxEventId(),
      };
      this.store.setSetting(OFFCLOCK_SETTING_KEY, JSON.stringify(next));
      return this.statusFor(next, now);
    });
  }

  get(actor: Actor): OffclockStatus {
    this.requireAdmin(actor);
    return this.store.transaction(() => {
      this.board.reapExpiredLeases();
      const active = this.readActive();
      return this.statusFor(active, this.now());
    });
  }

  end(actor: Actor, rawInput: unknown): OffclockEndResult {
    this.requireAdmin(actor);
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && key !== 'id');
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    if (typeof rawInput.id !== 'string' || rawInput.id.trim().length === 0 || rawInput.id.length > 100) {
      throw validationError('id must be a non-empty Offclock briefing id');
    }
    const expectedId = rawInput.id;
    return this.store.transaction(() => {
      const active = this.readActive();
      if (!active) {
        throw conflict('offclock_not_active', 'No Offclock briefing is active.');
      }
      if (active.id !== expectedId) {
        throw conflict('offclock_stale_end', 'This Offclock briefing is stale; reload the active briefing before ending it.', {
          activeId: active.id,
        });
      }
      this.board.reapExpiredLeases();
      const now = this.now();
      const briefing = this.buildBriefing(active, now);
      const endCursor = this.maxEventId();
      this.store.deleteSetting(OFFCLOCK_SETTING_KEY);
      return {
        active: false,
        offclock: null,
        ended: {
          id: active.id,
          startedAt: active.startedAt,
          endedAt: iso(now),
          startCursor: active.startCursor,
          endCursor,
          counts: briefing.counts,
        },
        serverTime: iso(now),
      };
    });
  }
}
