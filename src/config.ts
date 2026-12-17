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

/** Resolve the data directory: explicit OFFCLOCK_DATA_DIR, else ./.offclock. */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const explicit = env.OFFCLOCK_DATA_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(cwd, DEFAULT_DATA_DIR_NAME);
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

  const host = (env.OFFCLOCK_HOST ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  if (!isLoopbackHost(host) && env.OFFCLOCK_ALLOW_REMOTE !== '1') {
    throw new Error(
      'OFFCLOCK_HOST is not a loopback address. Set OFFCLOCK_ALLOW_REMOTE=1 explicitly if you intend to expose the board (bearer tokens, no TLS built in).',
    );
  }

  const port = parseBoundedInt(env.OFFCLOCK_PORT, DEFAULT_PORT, 0, 65535, 'OFFCLOCK_PORT');
  const dataDir = resolveDataDir(env);
  const contextMaxBytes = parseBoundedInt(
    env.OFFCLOCK_CONTEXT_MAX_BYTES,
    DEFAULT_CONTEXT_MAX_BYTES,
    MIN_CONTEXT_MAX_BYTES,
    MAX_CONTEXT_MAX_BYTES,
    'OFFCLOCK_CONTEXT_MAX_BYTES',
  );
  const defaultLeaseSeconds = parseBoundedInt(
    env.OFFCLOCK_LEASE_SECONDS_DEFAULT,
    DEFAULT_LEASE_SECONDS,
    MIN_LEASE_SECONDS,
    MAX_LEASE_SECONDS,
    'OFFCLOCK_LEASE_SECONDS_DEFAULT',
  );
  const workspaceRoot = resolveWorkspaceRoot(env.OFFCLOCK_WORKSPACE_ROOT);
  const adminTokenRaw = env.OFFCLOCK_ADMIN_TOKEN;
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
