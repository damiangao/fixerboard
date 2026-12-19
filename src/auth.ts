import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes, scrypt as scryptCallback, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Actor, AdminActor, MemberActor } from './board.ts';
import { HttpError, conflict, forbidden, notFound, validationError } from './errors.ts';
import type { BoardStore } from './store.ts';
import { GroupAuthorizationService, operatorAuditData } from './group-authorization.ts';
import { isRecord, iso, newId, randomToken, sha256Hex } from './util.ts';

export const ADMIN_TOKEN_FILE = 'admin-token';
export const ADMIN_TOKEN_HASH_KEY = 'admin_token_hash';
export const MIN_ADMIN_TOKEN_LENGTH = 16;
export const MAX_ADMIN_TOKEN_LENGTH = 512;

// ---------------------------------------------------------------------------
// Human accounts, password hashing, sessions, and invitations
// ---------------------------------------------------------------------------

export const SESSION_COOKIE_NAME = 'offclock_session';
export const SESSION_HEADER_NAME = 'x-offclock-session';
export const SESSION_TOKEN_PREFIX = 'offclock_session_';
export const SESSION_REMEMBER_DAYS = 30;
export const SESSION_REMEMBER_MS = SESSION_REMEMBER_DAYS * 24 * 60 * 60 * 1000;
export const SESSION_SHORT_MS = 12 * 60 * 60 * 1000;
export const INVITE_TOKEN_PREFIX = 'offclock_invite_';
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 256;

const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const USERNAME_MAX_LENGTH = 64;
const DISPLAY_NAME_MAX_LENGTH = 80;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

function deriveScryptKey(
  password: string,
  salt: Buffer,
  params: { N: number; r: number; p: number; keyLength: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      params.keyLength,
      { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM },
      (error, derived) => {
        if (error) reject(error);
        else resolve(derived as Buffer);
      },
    );
  });
}

function formatPasswordHash(salt: Buffer, derived: Buffer): string {
  return [
    'scrypt',
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$');
}

interface ParsedPasswordHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  derived: Buffer;
}

function parsePasswordHash(encoded: string): ParsedPasswordHash | null {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 1024 || N > 1_048_576 || (N & (N - 1)) !== 0) return null;
  if (r < 1 || r > 32 || p < 1 || p > 16) return null;
  let salt: Buffer;
  let derived: Buffer;
  try {
    salt = Buffer.from(parts[4] as string, 'base64url');
    derived = Buffer.from(parts[5] as string, 'base64url');
  } catch {
    return null;
  }
  if (salt.length < 8 || derived.length < 16) return null;
  return { N, r, p, salt, derived };
}

/** Synchronous salted scrypt hash (used by the local bootstrap CLI). */
export function hashPasswordSync(password: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(password, salt, SCRYPT_KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return formatPasswordHash(salt, derived);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = await deriveScryptKey(password, salt, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    keyLength: SCRYPT_KEY_LENGTH,
  });
  return formatPasswordHash(salt, derived);
}

export function verifyPasswordSync(password: string, encoded: string): boolean {
  const parsed = parsePasswordHash(encoded);
  if (!parsed) return false;
  try {
    const derived = scryptSync(password, parsed.salt, parsed.derived.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT_MAXMEM,
    });
    return derived.length === parsed.derived.length && timingSafeEqual(derived, parsed.derived);
  } catch {
    return false;
  }
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parsePasswordHash(encoded);
  if (!parsed) return false;
  try {
    const derived = await deriveScryptKey(password, parsed.salt, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      keyLength: parsed.derived.length,
    });
    return derived.length === parsed.derived.length && timingSafeEqual(derived, parsed.derived);
  } catch {
    return false;
  }
}

export function validateUsername(value: unknown, field = 'username'): string {
  if (typeof value !== 'string') throw validationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > USERNAME_MAX_LENGTH) {
    throw validationError(`${field} must be between 1 and ${USERNAME_MAX_LENGTH} characters`);
  }
  if (!USERNAME_PATTERN.test(trimmed)) {
    throw validationError(`${field} must start with a letter or digit and contain only letters, digits, ".", "_" or "-"`);
  }
  return trimmed;
}

export function validatePassword(value: unknown, field = 'password'): string {
  if (typeof value !== 'string') throw validationError(`${field} must be a string`);
  if (value.length < PASSWORD_MIN_LENGTH || value.length > PASSWORD_MAX_LENGTH) {
    throw validationError(`${field} must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters`);
  }
  return value;
}

export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (key !== name) continue;
    const rawValue = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return null;
}

export function serializeSessionCookie(
  token: string,
  options: { remember: boolean; expiresAt: number; secure: boolean },
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (options.remember) {
    parts.push(`Max-Age=${Math.floor(SESSION_REMEMBER_MS / 1000)}`);
    parts.push(`Expires=${new Date(options.expiresAt).toUTCString()}`);
  }
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function serializeClearSessionCookie(secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export type UserStatus = 'active' | 'invited' | 'pending' | 'disabled';

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string | null;
  role: 'admin' | 'member';
  status: UserStatus;
  actor_agent_id: string | null;
  created_at: string;
  updated_at: string;
  password_updated_at: string | null;
}

export interface PublicMember {
  id: string;
  username: string;
  displayName: string;
  role: 'admin' | 'member';
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
}

export interface PublicSession {
  id: string;
  userId: string;
  username: string;
  role: 'admin' | 'member';
  rememberMe: boolean;
  createdAt: string;
  expiresAt: string;
}

export interface SessionAuthResult {
  actor: Actor;
  session: PublicSession;
}

export interface LoginResult extends SessionAuthResult {
  token: string;
  rememberMe: boolean;
  expiresAt: number;
}

export interface BootstrapResult extends LoginResult {
  member: PublicMember;
}

interface SessionJoinRow {
  id: string;
  user_id: string;
  token_hash: string;
  remember: number;
  created_at: string;
  expires_at: number;
  last_seen_at: string | null;
  revoked_at: string | null;
  username: string;
  role: 'admin' | 'member';
  status: UserStatus;
  actor_agent_id: string | null;
}

interface InviteJoinRow {
  id: string;
  user_id: string;
  expires_at: number;
  accepted_at: string | null;
  username: string;
  status: UserStatus;
}

function publicMemberFromRow(row: UserRow): PublicMember {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicSessionFromRow(row: SessionJoinRow): PublicSession {
  return {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    role: row.role,
    rememberMe: Number(row.remember) === 1,
    createdAt: row.created_at,
    expiresAt: iso(Number(row.expires_at)),
  };
}

function makeAdminActor(userId?: string): AdminActor {
  return userId
    ? { kind: 'admin', id: 'admin', name: 'admin', role: 'admin', userId }
    : { kind: 'admin', id: 'admin', name: 'admin', role: 'admin' };
}

function invalidCredentials(): HttpError {
  return new HttpError(401, 'invalid_credentials', 'Invalid username or password');
}

function invalidInvite(): HttpError {
  return new HttpError(400, 'invalid_invite', 'Invite code is not valid or has expired');
}

function memberDisplayName(rawInput: Record<string, unknown>, fallback: string): string {
  if (rawInput.displayName === undefined) return fallback;
  if (typeof rawInput.displayName !== 'string') throw validationError('displayName must be a string');
  const trimmed = rawInput.displayName.trim();
  if (trimmed.length > DISPLAY_NAME_MAX_LENGTH) {
    throw validationError(`displayName must be at most ${DISPLAY_NAME_MAX_LENGTH} characters`);
  }
  return trimmed.length > 0 ? trimmed : fallback;
}

function reservedMemberUsername(username: string): void {
  if (username.toLowerCase() === 'admin') {
    throw validationError('Username "admin" is reserved for the board admin');
  }
}

function assertPasswordConfirmation(rawInput: Record<string, unknown>, password: string): void {
  if (rawInput.confirmPassword === undefined) return;
  if (typeof rawInput.confirmPassword !== 'string' || rawInput.confirmPassword !== password) {
    throw validationError('Passwords do not match');
  }
}

export class AccountService {
  readonly store: BoardStore;
  private readonly now: () => number;

  constructor(store: BoardStore, options: { now?: () => number } = {}) {
    this.store = store;
    this.now = options.now ?? (() => Date.now());
  }

  nowMs(): number {
    return this.now();
  }

  private requireAdmin(actor: Actor): void {
    if (actor.kind !== 'admin') {
      throw forbidden('This operation requires the board admin');
    }
  }

  hasAdminAccount(): boolean {
    const row = this.store.get<{ id: string }>("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
    return row !== undefined;
  }

  private getUserByUsername(username: string): UserRow | undefined {
    return this.store.get<UserRow>('SELECT * FROM users WHERE username = ? COLLATE NOCASE', username);
  }

  private actorForUser(user: Pick<UserRow, 'id' | 'username' | 'role' | 'actor_agent_id'>): Actor | null {
    // Session admins keep the legacy admin actor name for compatibility but
    // carry the trusted userId so L3 human-only gates can distinguish a
    // signed-in person from the bearer admin credential.
    if (user.role === 'admin') return makeAdminActor(user.id);
    if (!user.actor_agent_id) return null;
    const member: MemberActor = {
      kind: 'member',
      id: user.id,
      name: user.username,
      role: 'member',
      userId: user.id,
      actorId: user.actor_agent_id,
    };
    return member;
  }

  /** First local admin bootstrap. Maps to the existing built-in admin actor. */
  async createAdminAccount(rawInput: unknown): Promise<PublicMember> {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const allowed = new Set(['username', 'password', 'confirmPassword']);
    const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && !allowed.has(key));
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    const username = validateUsername(rawInput.username);
    const password = validatePassword(rawInput.password);
    assertPasswordConfirmation(rawInput, password);
    if (this.hasAdminAccount()) {
      throw conflict('admin_already_exists', 'An admin account already exists; refusing to overwrite it');
    }
    const existing = this.getUserByUsername(username);
    if (existing) throw conflict('username_taken', 'Username is already taken');
    const passwordHash = await hashPassword(password);
    const now = this.nowMs();
    const nowText = iso(now);
    const userId = newId('usr');
    this.store.transaction(() => {
      if (this.hasAdminAccount()) {
        throw conflict('admin_already_exists', 'An admin account already exists; refusing to overwrite it');
      }
      if (this.getUserByUsername(username)) throw conflict('username_taken', 'Username is already taken');
      this.store.run(
        `INSERT INTO users (id, username, display_name, password_hash, role, status, actor_agent_id, created_at, updated_at, password_updated_at)
         VALUES (?, ?, ?, ?, 'admin', 'active', NULL, ?, ?, ?)`,
        userId,
        username,
        username,
        passwordHash,
        nowText,
        nowText,
        nowText,
      );
    });
    const row = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId) as UserRow;
    return publicMemberFromRow(row);
  }

  /** Web first-admin bootstrap: create the one admin and sign them in immediately. */
  async bootstrapAdmin(rawInput: unknown, options: { rememberMe?: boolean } = {}): Promise<BootstrapResult> {
    const member = await this.createAdminAccount(rawInput);
    const password = isRecord(rawInput) ? rawInput.password : undefined;
    if (typeof password !== 'string') throw validationError('password must be a string');
    const session = await this.login({
      username: member.username,
      password,
      rememberMe: options.rememberMe ?? true,
    });
    return { ...session, member };
  }

  async createMember(
    actor: Actor,
    rawInput: unknown,
  ): Promise<{ member: PublicMember; invite?: { token: string; expiresAt: string; acceptPath: string } }> {
    this.requireAdmin(actor);
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const allowed = new Set(['username', 'password', 'displayName']);
    const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && !allowed.has(key));
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    const username = validateUsername(rawInput.username);
    reservedMemberUsername(username);
    const displayName = memberDisplayName(rawInput, username);
    const hasPassword = rawInput.password !== undefined && rawInput.password !== null;
    const passwordHash = hasPassword ? await hashPassword(validatePassword(rawInput.password)) : null;
    const now = this.nowMs();
    const nowText = iso(now);
    const userId = newId('usr');
    const actorId = newId('mbr');
    const inviteToken = hasPassword ? null : randomToken(INVITE_TOKEN_PREFIX, 32);
    const inviteExpiresAt = now + INVITE_TTL_MS;
    this.store.transaction(() => {
      if (this.getUserByUsername(username)) throw conflict('username_taken', 'Username is already taken');
      const agentCollision = this.store.get<{ id: string }>(
        'SELECT id FROM agents WHERE name = ? COLLATE NOCASE',
        username,
      );
      if (agentCollision) throw conflict('username_taken', 'Username is already used by an agent');
      // Regular humans use a linked internal actor row so board/chat history
      // can reference them without issuing an agent token or admin ability.
      this.store.run(
        `INSERT INTO agents (id, name, role, description, token_hash, created_at, token_rotated_at, last_seen_at)
         VALUES (?, ?, 'member', 'Human member', ?, ?, ?, NULL)`,
        actorId,
        username,
        `disabled:${newId('tok')}`,
        nowText,
        nowText,
      );
      this.store.run(
        `INSERT INTO users (id, username, display_name, password_hash, role, status, actor_agent_id, created_at, updated_at, password_updated_at)
         VALUES (?, ?, ?, ?, 'member', ?, ?, ?, ?, ?)`,
        userId,
        username,
        displayName,
        passwordHash,
        hasPassword ? 'active' : 'invited',
        actorId,
        nowText,
        nowText,
        hasPassword ? nowText : null,
      );
      if (inviteToken) {
        this.store.run(
          `INSERT INTO member_invites (id, user_id, token_hash, created_at, expires_at, accepted_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
          newId('inv'),
          userId,
          sha256Hex(inviteToken),
          nowText,
          inviteExpiresAt,
        );
      }
    });
    const row = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId) as UserRow;
    const result: { member: PublicMember; invite?: { token: string; expiresAt: string; acceptPath: string } } = {
      member: publicMemberFromRow(row),
    };
    if (inviteToken) {
      result.invite = {
        token: inviteToken,
        expiresAt: iso(inviteExpiresAt),
        acceptPath: '/api/auth/accept-invite',
      };
    }
    return result;
  }

  /**
   * Public self-registration without an invite. Requires an existing admin and
   * creates a pending regular member with no login/session or permissions until
   * an admin approves it.
   */
  async registerMember(rawInput: unknown): Promise<{ member: PublicMember }> {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const allowed = new Set(['username', 'password', 'displayName', 'confirmPassword']);
    const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && !allowed.has(key));
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    const username = validateUsername(rawInput.username);
    reservedMemberUsername(username);
    const displayName = memberDisplayName(rawInput, username);
    const password = validatePassword(rawInput.password);
    assertPasswordConfirmation(rawInput, password);
    if (!this.hasAdminAccount()) {
      throw conflict('admin_setup_required', 'Create the first admin before registering');
    }
    if (this.getUserByUsername(username)) throw conflict('username_taken', 'Username is already taken');
    const passwordHash = await hashPassword(password);
    const now = this.nowMs();
    const nowText = iso(now);
    const userId = newId('usr');
    const actorId = newId('mbr');
    this.store.transaction(() => {
      if (!this.hasAdminAccount()) {
        throw conflict('admin_setup_required', 'Create the first admin before registering');
      }
      if (this.getUserByUsername(username)) throw conflict('username_taken', 'Username is already taken');
      const agentCollision = this.store.get<{ id: string }>(
        'SELECT id FROM agents WHERE name = ? COLLATE NOCASE',
        username,
      );
      if (agentCollision) throw conflict('username_taken', 'Username is already used by an agent');
      this.store.run(
        `INSERT INTO agents (id, name, role, description, token_hash, created_at, token_rotated_at, last_seen_at)
         VALUES (?, ?, 'member', 'Human member', ?, ?, ?, NULL)`,
        actorId,
        username,
        `disabled:${newId('tok')}`,
        nowText,
        nowText,
      );
      this.store.run(
        `INSERT INTO users (id, username, display_name, password_hash, role, status, actor_agent_id, created_at, updated_at, password_updated_at)
         VALUES (?, ?, ?, ?, 'member', 'pending', ?, ?, ?, ?)`,
        userId,
        username,
        displayName,
        passwordHash,
        actorId,
        nowText,
        nowText,
        nowText,
      );
    });
    const row = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId) as UserRow;
    return { member: publicMemberFromRow(row) };
  }

  private pendingMemberForDecision(actor: Actor, userId: string, action: 'approve' | 'reject'): UserRow {
    this.requireAdmin(actor);
    if (typeof userId !== 'string' || userId.length === 0) throw validationError('Member id is required');
    const row = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    if (!row || row.role !== 'member') throw notFound('member_not_found', 'Member not found');
    if (row.status !== 'pending') {
      throw conflict('invalid_member_status', `Only pending registrations can be ${action === 'approve' ? 'approved' : 'rejected'}`, {
        status: row.status,
      });
    }
    return row;
  }

  approveMember(actor: Actor, userId: string): PublicMember {
    this.pendingMemberForDecision(actor, userId, 'approve');
    const nowText = iso(this.nowMs());
    this.store.transaction(() => {
      const current = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
      if (!current || current.role !== 'member') throw notFound('member_not_found', 'Member not found');
      if (current.status !== 'pending') {
        throw conflict('invalid_member_status', 'Only pending registrations can be approved', { status: current.status });
      }
      this.store.run(
        "UPDATE users SET status = 'active', updated_at = ? WHERE id = ? AND status = 'pending'",
        nowText,
        userId,
      );
    });
    const row = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId) as UserRow;
    return publicMemberFromRow(row);
  }

  rejectMember(actor: Actor, userId: string): PublicMember {
    this.pendingMemberForDecision(actor, userId, 'reject');
    const nowText = iso(this.nowMs());
    this.store.transaction(() => {
      const current = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
      if (!current || current.role !== 'member') throw notFound('member_not_found', 'Member not found');
      if (current.status !== 'pending') {
        throw conflict('invalid_member_status', 'Only pending registrations can be rejected', { status: current.status });
      }
      this.store.run(
        "UPDATE users SET status = 'disabled', updated_at = ? WHERE id = ? AND status = 'pending'",
        nowText,
        userId,
      );
      this.store.run('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', nowText, userId);
    });
    const row = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId) as UserRow;
    return publicMemberFromRow(row);
  }

  /**
   * Disable an active regular member account, revoke all of its sessions, and
   * atomically recompute every group where it was an authorized human
   * representative. Losing the last effective human freezes high-level
   * groups and their unfinished tasks immediately.
   */
  disableMember(actor: Actor, userId: string): PublicMember {
    this.requireAdmin(actor);
    if (typeof userId !== 'string' || userId.length === 0) throw validationError('Member id is required');
    return this.store.transaction(() => {
      const current = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
      if (!current || current.role !== 'member') throw notFound('member_not_found', 'Member not found');
      if (current.status !== 'active') {
        throw conflict('invalid_member_status', 'Only active member accounts can be disabled', {
          status: current.status,
        });
      }
      const now = this.nowMs();
      const nowText = iso(now);
      this.store.run(
        "UPDATE users SET status = 'disabled', updated_at = ? WHERE id = ? AND status = 'active'",
        nowText,
        userId,
      );
      this.store.run(
        'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
        nowText,
        userId,
      );
      const groupAuth = new GroupAuthorizationService(this.store, { now: this.now });
      groupAuth.recordGovernanceEvent('member.disabled', actor, {
        userId,
        username: current.username,
        ...operatorAuditData(actor),
      });
      groupAuth.recomputeGroupsForUser(userId, actor, 'human_disabled');
      const row = this.store.get<UserRow>('SELECT * FROM users WHERE id = ?', userId) as UserRow;
      return publicMemberFromRow(row);
    });
  }

  listMembers(actor: Actor): PublicMember[] {
    const rows = this.store.all<UserRow>(
      `SELECT * FROM users
       ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 WHEN 'invited' THEN 2 ELSE 3 END,
                username COLLATE NOCASE ASC`,
    );
    const visible = actor.kind === 'admin' ? rows : rows.filter((row) => row.status === 'active');
    return visible.map((row) => publicMemberFromRow(row));
  }

  async acceptInvite(rawInput: unknown): Promise<{ accepted: true; username: string }> {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const allowed = new Set(['token', 'inviteToken', 'password']);
    const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && !allowed.has(key));
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    const tokenRaw = rawInput.token ?? rawInput.inviteToken;
    if (typeof tokenRaw !== 'string' || tokenRaw.length === 0 || tokenRaw.length > 512) {
      throw validationError('Invite code must be a non-empty string');
    }
    const password = validatePassword(rawInput.password);
    const tokenHash = sha256Hex(tokenRaw.trim());
    const now = this.nowMs();
    const invite = this.store.get<InviteJoinRow>(
      `SELECT i.id, i.user_id, i.expires_at, i.accepted_at, u.username, u.status
       FROM member_invites i JOIN users u ON u.id = i.user_id
       WHERE i.token_hash = ?`,
      tokenHash,
    );
    if (!invite || invite.accepted_at !== null || Number(invite.expires_at) <= now || invite.status !== 'invited') {
      throw invalidInvite();
    }
    const passwordHash = await hashPassword(password);
    const nowText = iso(now);
    this.store.transaction(() => {
      const current = this.store.get<InviteJoinRow>(
        `SELECT i.id, i.user_id, i.expires_at, i.accepted_at, u.username, u.status
         FROM member_invites i JOIN users u ON u.id = i.user_id
         WHERE i.token_hash = ?`,
        tokenHash,
      );
      if (!current || current.accepted_at !== null || Number(current.expires_at) <= now || current.status !== 'invited') {
        throw invalidInvite();
      }
      this.store.run(
        'UPDATE member_invites SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL',
        nowText,
        invite.id,
      );
      this.store.run(
        `UPDATE users SET password_hash = ?, status = 'active', password_updated_at = ?, updated_at = ? WHERE id = ?`,
        passwordHash,
        nowText,
        nowText,
        invite.user_id,
      );
    });
    return { accepted: true, username: invite.username };
  }

  async login(rawInput: unknown): Promise<LoginResult> {
    if (!isRecord(rawInput)) throw validationError('Request body must be a JSON object');
    const allowed = new Set(['username', 'password', 'rememberMe', 'remember']);
    const unknown = Object.keys(rawInput).filter((key) => rawInput[key] !== undefined && !allowed.has(key));
    if (unknown.length > 0) throw validationError(`Unknown field(s): ${unknown.join(', ')}`);
    if (typeof rawInput.username !== 'string' || rawInput.username.trim().length === 0 || rawInput.username.trim().length > USERNAME_MAX_LENGTH) {
      throw invalidCredentials();
    }
    if (typeof rawInput.password !== 'string' || rawInput.password.length === 0 || rawInput.password.length > PASSWORD_MAX_LENGTH) {
      throw invalidCredentials();
    }
    const rememberRaw = rawInput.rememberMe ?? rawInput.remember;
    if (rememberRaw !== undefined && typeof rememberRaw !== 'boolean') {
      throw validationError('rememberMe must be a boolean');
    }
    const rememberMe = rememberRaw === undefined ? true : rememberRaw;
    const user = this.getUserByUsername(rawInput.username.trim());
    if (!user || !user.password_hash || user.status !== 'active') throw invalidCredentials();
    const valid = await verifyPassword(rawInput.password, user.password_hash);
    if (!valid) throw invalidCredentials();
    const actor = this.actorForUser(user);
    if (!actor) throw invalidCredentials();
    const now = this.nowMs();
    const nowText = iso(now);
    const expiresAt = now + (rememberMe ? SESSION_REMEMBER_MS : SESSION_SHORT_MS);
    const token = randomToken(SESSION_TOKEN_PREFIX, 32);
    const sessionId = newId('ses');
    this.store.run(
      `INSERT INTO sessions (id, user_id, token_hash, remember, created_at, expires_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      sessionId,
      user.id,
      sha256Hex(token),
      rememberMe ? 1 : 0,
      nowText,
      expiresAt,
      nowText,
    );
    const session: PublicSession = {
      id: sessionId,
      userId: user.id,
      username: user.username,
      role: user.role,
      rememberMe,
      createdAt: nowText,
      expiresAt: iso(expiresAt),
    };
    return { actor, session, token, rememberMe, expiresAt };
  }

  authenticateSession(token: string): SessionAuthResult | null {
    if (!token) return null;
    const row = this.store.get<SessionJoinRow>(
      `SELECT s.id, s.user_id, s.token_hash, s.remember, s.created_at, s.expires_at, s.last_seen_at, s.revoked_at,
              u.username, u.role, u.status, u.actor_agent_id
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
      sha256Hex(token),
    );
    if (!row) return null;
    if (row.revoked_at !== null) return null;
    if (Number(row.expires_at) <= this.nowMs()) return null;
    if (row.status !== 'active') return null;
    const actor = this.actorForUser({
      id: row.user_id,
      username: row.username,
      role: row.role,
      actor_agent_id: row.actor_agent_id,
    });
    if (!actor) return null;
    return { actor, session: publicSessionFromRow(row) };
  }

  logout(token: string): boolean {
    if (!token) return false;
    const result = this.store.run(
      'UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      iso(this.nowMs()),
      sha256Hex(token),
    );
    return result.changes > 0;
  }
}

// ---------------------------------------------------------------------------
// Admin bearer token compatibility (API/MCP bootstrap)
// ---------------------------------------------------------------------------

export interface AdminTokenInfo {
  source: 'env' | 'file' | 'generated';
  tokenFile: string;
}

/**
 * Bootstraps the board admin bearer credential for API/MCP compatibility.
 * Only a SHA-256 hash is persisted in SQLite. A generated token is written to
 * the local data directory (mode 0600) and is never returned to callers or logged.
 */
export function ensureAdminToken(store: BoardStore, dataDir: string, envToken?: string): AdminTokenInfo {
  const tokenFile = path.join(dataDir, ADMIN_TOKEN_FILE);
  if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  if (envToken !== undefined && envToken !== '') {
    if (envToken.length < MIN_ADMIN_TOKEN_LENGTH || envToken.length > MAX_ADMIN_TOKEN_LENGTH) {
      throw new Error(
        `OFFCLOCK_ADMIN_TOKEN must be between ${MIN_ADMIN_TOKEN_LENGTH} and ${MAX_ADMIN_TOKEN_LENGTH} characters`,
      );
    }
    store.setSetting(ADMIN_TOKEN_HASH_KEY, sha256Hex(envToken));
    if (dataDir !== ':memory:' && existsSync(tokenFile)) {
      try {
        unlinkSync(tokenFile);
      } catch {
        // A stale token file is non-fatal; the database hash is authoritative.
      }
    }
    return { source: 'env', tokenFile };
  }

  const storedHash = store.getSetting(ADMIN_TOKEN_HASH_KEY);
  if (storedHash && dataDir !== ':memory:' && existsSync(tokenFile)) {
    const fileToken = readFileSync(tokenFile, 'utf8').trim();
    if (fileToken.length > 0 && sha256Hex(fileToken) === storedHash) {
      try {
        chmodSync(tokenFile, 0o600);
      } catch {
        // Best effort permission tightening.
      }
      return { source: 'file', tokenFile };
    }
  }

  const token = randomToken('offclock_admin_');
  store.setSetting(ADMIN_TOKEN_HASH_KEY, sha256Hex(token));
  if (dataDir !== ':memory:') {
    const tempFile = `${tokenFile}.${process.pid}.tmp`;
    writeFileSync(tempFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tempFile, tokenFile);
    try {
      chmodSync(tokenFile, 0o600);
    } catch {
      // Best effort permission tightening.
    }
  }
  return { source: 'generated', tokenFile };
}
