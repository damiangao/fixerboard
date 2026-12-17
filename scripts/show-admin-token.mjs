#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MIN_LENGTH = 16;
const MAX_LENGTH = 512;

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

// The OFFCLOCK_* name wins; the earlier FIXERBOARD_* name still works.
const envToken = process.env.OFFCLOCK_ADMIN_TOKEN || process.env.FIXERBOARD_ADMIN_TOKEN;
if (envToken !== undefined && envToken !== '') {
  if (envToken.length < MIN_LENGTH || envToken.length > MAX_LENGTH) {
    console.error(
      `OFFCLOCK_ADMIN_TOKEN must be between ${MIN_LENGTH} and ${MAX_LENGTH} characters.`,
    );
    process.exit(1);
  }
  process.stdout.write(`${envToken}\n`);
  process.exit(0);
}

const dataDir = path.resolve(
  process.env.OFFCLOCK_DATA_DIR?.trim() ||
    process.env.FIXERBOARD_DATA_DIR?.trim() ||
    (existsSync(path.join(process.cwd(), '.offclock'))
      ? path.join(process.cwd(), '.offclock')
      : existsSync(path.join(process.cwd(), '.fixerboard'))
        ? path.join(process.cwd(), '.fixerboard')
        : path.join(process.cwd(), '.offclock')),
);
const tokenFile = path.join(dataDir, 'admin-token');
// Prefer the new database name; fall back to the pre-rename file.
const dbFile = existsSync(path.join(dataDir, 'offclock.sqlite'))
  ? path.join(dataDir, 'offclock.sqlite')
  : path.join(dataDir, 'fixerboard.sqlite');

if (!existsSync(tokenFile)) {
  console.error(
    [
      'No generated admin token file was found.',
      `Expected: ${tokenFile}`,
      'Start the board once without OFFCLOCK_ADMIN_TOKEN to generate a local token,',
      'or set OFFCLOCK_ADMIN_TOKEN when starting the server and retrieve it from your environment.',
    ].join('\n'),
  );
  process.exit(1);
}

if (!existsSync(dbFile)) {
  console.error(
    `Found ${tokenFile}, but no SQLite database at ${dbFile}. Start the board once to initialize the data directory.`,
  );
  process.exit(1);
}

let storedHash = null;
try {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'admin_token_hash'").get();
    storedHash = typeof row?.value === 'string' ? row.value : null;
  } finally {
    db.close();
  }
} catch (error) {
  console.error(`Could not read the board database: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const token = readFileSync(tokenFile, 'utf8').trim();
if (!token || !storedHash || sha256Hex(token) !== storedHash) {
  console.error(
    'The local admin-token file does not match the database hash (the token may have been overridden by OFFCLOCK_ADMIN_TOKEN or corrupted). Restart the server without OFFCLOCK_ADMIN_TOKEN to generate a fresh token, or start with OFFCLOCK_ADMIN_TOKEN and read it from the environment.',
  );
  process.exit(1);
}

process.stdout.write(`${token}\n`);
