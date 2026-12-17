import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4317;
export const DEFAULT_CONTEXT_MAX_BYTES = 256 * 1024;
export const MAX_CONTEXT_MAX_BYTES = 2 * 1024 * 1024;
export const MIN_CONTEXT_MAX_BYTES = 1024;
export const DEFAULT_LEASE_SECONDS = 900;
export const MIN_LEASE_SECONDS = 5;
export const MAX_LEASE_SECONDS = 3600;
export const LONG_POLL_MAX_SECONDS = 25;
export const DEFAULT_DATA_DIR_NAME = '.offclock';
export const LEGACY_DATA_DIR_NAME = '.fixerboard';

/**
 * Read an OFFCLOCK_* setting with backward compatibility for the
 * earlier FIXERBOARD_* name. The new OFFCLOCK_* value wins when it is
 * set and non-empty; otherwise the legacy value is used so existing
 * deployments keep working unchanged after upgrading.
 */
export function envValue(
  env: NodeJS.ProcessEnv,
  newName: 'OFFCLOCK_HOST' | 'OFFCLOCK_PORT' | 'OFFCLOCK_DATA_DIR' | 'OFFCLOCK_ADMIN_TOKEN' | 'OFFCLOCK_WORKSPACE_ROOT' | 'OFFCLOCK_CONTEXT_MAX_BYTES' | 'OFFCLOCK_LEASE_SECONDS_DEFAULT' | 'OFFCLOCK_ALLOW_REMOTE',
  legacyName: 'FIXERBOARD_HOST' | 'FIXERBOARD_PORT' | 'FIXERBOARD_DATA_DIR' | 'FIXERBOARD_ADMIN_TOKEN' | 'FIXERBOARD_WORKSPACE_ROOT' | 'FIXERBOARD_CONTEXT_MAX_BYTES' | 'FIXERBOARD_LEASE_SECONDS_DEFAULT' | 'FIXERBOARD_ALLOW_REMOTE',
): string | undefined {
  // Whitespace-only values count as unset so every consumer shares the
  // same fallback behaviour for path-style settings.
  const next = env[newName];
  if (next !== undefined && next.trim() !== '') return next;
  const legacy = env[legacyName];
  if (legacy !== undefined && legacy.trim() !== '') return legacy;
  return next;
}

function dirHasDatabase(dir: string): boolean {
  return existsSync(path.join(dir, 'offclock.sqlite')) || existsSync(path.join(dir, 'fixerboard.sqlite'));
}

/**
 * Resolve the data directory from the environment. An explicit
 * OFFCLOCK_DATA_DIR (or legacy FIXERBOARD_DATA_DIR) always wins. With
 * no explicit directory, whichever of ./.offclock and ./.fixerboard
 * actually holds a database is used, so an empty new directory never
 * masks an existing board. Two directories each holding a database
 * are ambiguous and are refused with guidance.
 */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const explicit = envValue(env, 'OFFCLOCK_DATA_DIR', 'FIXERBOARD_DATA_DIR')?.trim();
  if (explicit) return path.resolve(explicit);
  return defaultDataDir(cwd);
}

/**
 * Default data directory. A fresh install uses ./.offclock, but an
 * existing ./.fixerboard directory is kept as-is so an upgrade does
 * not start with an empty board.
 */
export function defaultDataDir(cwd: string = process.cwd()): string {
  const nextDir = path.join(cwd, DEFAULT_DATA_DIR_NAME);
  const legacyDir = path.join(cwd, LEGACY_DATA_DIR_NAME);
  const nextHasDb = dirHasDatabase(nextDir);
  const legacyHasDb = dirHasDatabase(legacyDir);
  if (nextHasDb && legacyHasDb) {
    throw new Error(
      `Both ${nextDir} and ${legacyDir} contain a database. Stop the server, back up both directories, ` +
        `keep the one you want, and remove or rename the other one (or set OFFCLOCK_DATA_DIR explicitly) ` +
        `before starting again.`,
    );
  }
  if (legacyHasDb) return legacyDir;
  if (nextHasDb) return nextDir;
  if (existsSync(nextDir)) return nextDir;
  if (existsSync(legacyDir)) return legacyDir;
  return nextDir;
}

export interface BoardConfig {
  version: string;
  repoRoot: string;
  srcDir: string;
  publicDir: string;
  mcpServerPath: string;
  skillDir: string;
  host: string;
  port: number;
  dataDir: string;
  adminTokenEnv?: string;
  workspaceRoot?: string;
  contextMaxBytes: number;
  defaultLeaseSeconds: number;
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^-?\d+$/.test(raw.trim())) throw new Error(`${name} must be an integer`);
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/** True when an HTTP Host header names a loopback host (DNS-rebinding guard). */
export function isLoopbackRequestHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/** True when a socket peer or forwarded-for address is loopback. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

export interface LocalWebBootstrapCheck {
  listenHost: string;
  remoteAddress?: string;
  hostHeader?: string;
  forwardedFor?: string;
  forwardedHost?: string;
}

/**
 * Browser first-admin bootstrap is only allowed on a local loopback
 * deployment: loopback bind, loopback peer, loopback Host (DNS-rebinding
 * guard), and no remote proxy forwarding headers. Remote deployments use the
 * bootstrap-admin CLI instead.
 */
export function localWebBootstrapAllowed(check: LocalWebBootstrapCheck): boolean {
  if (!isLoopbackHost(check.listenHost)) return false;
  if (!isLoopbackAddress(check.remoteAddress)) return false;
  if (!isLoopbackRequestHost(check.hostHeader)) return false;
  if (check.forwardedFor !== undefined) {
    const firstHop = check.forwardedFor.split(',')[0]?.trim();
    if (!isLoopbackAddress(firstHop)) return false;
  }
  if (check.forwardedHost !== undefined) {
    const firstHop = check.forwardedHost.split(',')[0]?.trim();
    if (!isLoopbackRequestHost(firstHop)) return false;
  }
  return true;
}

export function resolveWorkspaceRoot(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const candidate = path.resolve(raw.trim());
  if (!existsSync(candidate)) throw new Error(`OFFCLOCK_WORKSPACE_ROOT does not exist: ${candidate}`);
  const real = realpathSync(candidate);
  if (!statSync(real).isDirectory()) throw new Error(`OFFCLOCK_WORKSPACE_ROOT is not a directory: ${candidate}`);
  return real;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BoardConfig {
  const srcDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(srcDir, '..');
  let pkgVersion = '0.1.0';
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version?: string };
    if (typeof pkg.version === 'string') pkgVersion = pkg.version;
  } catch {
    // Keep fallback version.
  }

  const host = (envValue(env, 'OFFCLOCK_HOST', 'FIXERBOARD_HOST') ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  if (!isLoopbackHost(host) && envValue(env, 'OFFCLOCK_ALLOW_REMOTE', 'FIXERBOARD_ALLOW_REMOTE') !== '1') {
    throw new Error(
      'OFFCLOCK_HOST is not a loopback address. Set OFFCLOCK_ALLOW_REMOTE=1 explicitly if you intend to expose the board (bearer tokens, no TLS built in).',
    );
  }

  const port = parseBoundedInt(envValue(env, 'OFFCLOCK_PORT', 'FIXERBOARD_PORT'), DEFAULT_PORT, 0, 65535, 'OFFCLOCK_PORT');
  const dataDir = resolveDataDir(env);
  const contextMaxBytes = parseBoundedInt(
    envValue(env, 'OFFCLOCK_CONTEXT_MAX_BYTES', 'FIXERBOARD_CONTEXT_MAX_BYTES'),
    DEFAULT_CONTEXT_MAX_BYTES,
    MIN_CONTEXT_MAX_BYTES,
    MAX_CONTEXT_MAX_BYTES,
    'OFFCLOCK_CONTEXT_MAX_BYTES',
  );
  const defaultLeaseSeconds = parseBoundedInt(
    envValue(env, 'OFFCLOCK_LEASE_SECONDS_DEFAULT', 'FIXERBOARD_LEASE_SECONDS_DEFAULT'),
    DEFAULT_LEASE_SECONDS,
    MIN_LEASE_SECONDS,
    MAX_LEASE_SECONDS,
    'OFFCLOCK_LEASE_SECONDS_DEFAULT',
  );
  const workspaceRoot = resolveWorkspaceRoot(envValue(env, 'OFFCLOCK_WORKSPACE_ROOT', 'FIXERBOARD_WORKSPACE_ROOT'));
  const adminTokenRaw = envValue(env, 'OFFCLOCK_ADMIN_TOKEN', 'FIXERBOARD_ADMIN_TOKEN');
  if (adminTokenRaw !== undefined && adminTokenRaw.length > 0) {
    if (adminTokenRaw.length < 16 || adminTokenRaw.length > 512) {
      throw new Error('OFFCLOCK_ADMIN_TOKEN must be between 16 and 512 characters');
    }
  }
  const adminTokenEnv = adminTokenRaw && adminTokenRaw.length > 0 ? adminTokenRaw : undefined;

  return {
    version: pkgVersion,
    repoRoot,
    srcDir,
    publicDir: path.join(repoRoot, 'public'),
    mcpServerPath: path.join(srcDir, 'mcp-server.ts'),
    skillDir: path.join(repoRoot, 'skills', 'offclock'),
    host,
    port,
    dataDir,
    adminTokenEnv,
    workspaceRoot,
    contextMaxBytes,
    defaultLeaseSeconds,
  };
}
