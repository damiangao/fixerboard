#!/usr/bin/env node
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AccountService } from '../src/auth.ts';
import { BoardStore } from '../src/store.ts';

function parseArgs(argv) {
  let username;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    }
    if (arg === '--username') {
      username = argv[i + 1];
      if (username === undefined) throw new Error('--username requires a value');
      i += 1;
      continue;
    }
    if (arg.startsWith('--username=')) {
      username = arg.slice('--username='.length);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { help: false, username };
}

const HELP = `Usage: npm run --silent bootstrap-admin [-- --username <name>]

Creates the first local human admin account. Prompts for the username and
password interactively; password input is not echoed. Piped stdin is also
supported for local tests:

  printf 'admin\\n<password>\\n<password>\\n' | npm run --silent bootstrap-admin

Respects OFFCLOCK_DATA_DIR (default: ./.offclock next to the current
working directory). Refuses to overwrite an existing admin account.
`;

function readAllStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
}

function splitPipedLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function readTtyLine(prompt, { hidden }) {
  return new Promise((resolve, reject) => {
    let value = '';
    const wasRaw = process.stdin.isRaw === true;
    process.stdout.write(prompt);
    process.stdin.setEncoding('utf8');
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.off('data', onData);
      try {
        process.stdin.setRawMode(Boolean(wasRaw));
      } catch {
        // Best effort restore.
      }
      if (!wasRaw) process.stdin.pause();
    };

    const finish = () => {
      cleanup();
      process.stdout.write('\n');
      resolve(value);
    };

    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          const error = new Error('Cancelled');
          error.code = 'SIGINT';
          reject(error);
          return;
        }
        if (char === '\r' || char === '\n') {
          finish();
          return;
        }
        if (char === '\u007f' || char === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            if (!hidden) process.stdout.write('\b \b');
          }
          continue;
        }
        if (char === '\u001b' || char === '\t' || char < ' ') continue;
        value += char;
        if (!hidden) process.stdout.write(char);
      }
    };

    process.stdin.on('data', onData);
  });
}

async function collectCredentials(options) {
  if (process.stdin.isTTY) {
    const username = options.username ?? (await readTtyLine('Admin username: ', { hidden: false })).trim();
    if (!username) throw new Error('Username must not be empty');
    const password = await readTtyLine('Admin password: ', { hidden: true });
    const confirmation = await readTtyLine('Confirm password: ', { hidden: true });
    if (password !== confirmation) throw new Error('Passwords do not match');
    return { username, password };
  }

  const text = await readAllStdin();
  const lines = splitPipedLines(text);
  let username;
  let password;
  let confirmation;
  if (options.username !== undefined) {
    username = options.username;
    password = lines[0];
    confirmation = lines[1];
  } else {
    username = lines[0];
    password = lines[1];
    confirmation = lines[2];
  }
  if (username === undefined || username.trim() === '') {
    throw new Error('Username is required (pass --username or pipe username/password lines)');
  }
  if (password === undefined) {
    throw new Error('Password is required on stdin');
  }
  if (confirmation !== undefined && confirmation !== password) {
    throw new Error('Passwords do not match');
  }
  return { username: username.trim(), password };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`bootstrap-admin: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  const dataDir = path.resolve(
    // The OFFCLOCK_* name wins; the earlier FIXERBOARD_* name still works.
    // With no explicit directory, keep using an existing ./.fixerboard
    // data directory so an upgrade does not start with an empty board.
    process.env.OFFCLOCK_DATA_DIR?.trim() ||
      process.env.FIXERBOARD_DATA_DIR?.trim() ||
      (existsSync(path.join(process.cwd(), '.offclock'))
        ? path.join(process.cwd(), '.offclock')
        : existsSync(path.join(process.cwd(), '.fixerboard'))
          ? path.join(process.cwd(), '.fixerboard')
          : path.join(process.cwd(), '.offclock')),
  );
  let store;
  try {
    store = new BoardStore(dataDir);
    const accounts = new AccountService(store);
    if (accounts.hasAdminAccount()) {
      console.error('bootstrap-admin: an admin account already exists; refusing to overwrite it.');
      process.exitCode = 1;
      return;
    }
    const credentials = await collectCredentials({ username: args.username });
    const member = await accounts.createAdminAccount(credentials);
    process.stdout.write(
      `Admin account created for "${member.username}". Start the board and sign in at the web login.\n`,
    );
  } catch (error) {
    if (error && error.code === 'SIGINT') {
      process.exitCode = 130;
      return;
    }
    console.error(`bootstrap-admin: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    try {
      store?.close();
    } catch {
      // Best effort close.
    }
  }
}

await main();
