#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const sourceDir = path.join(repoRoot, 'skills', 'fixerboard');

function usage() {
  return `Fixerboard skill installer

Usage:
  node scripts/install-skill.mjs [--dry-run] [--target <skill-destination-dir>] [--force]

Behavior:
  - With no --target: prints instructions and exits without writing anything (safe dry run).
  - With --target <dir>: copies the contents of skills/fixerboard/ into <dir>.
    <dir> is the exact skill directory, e.g. ~/.claude/skills/fixerboard or
    <your-harness-skills-dir>/fixerboard. Parent directories are created.
  - Refuses to overwrite an existing SKILL.md unless --force is passed.
  - Only writes inside --target. It never edits global agent/MCP configuration
    files and does not install tokens.

Examples:
  node scripts/install-skill.mjs
  node scripts/install-skill.mjs --dry-run --target ~/.claude/skills/fixerboard
  node scripts/install-skill.mjs --target ~/.claude/skills/fixerboard
  node scripts/install-skill.mjs --target ./my-harness/skills/fixerboard

MCP server config (add to your harness manually; do not put tokens in URLs):
{
  "mcpServers": {
    "fixerboard": {
      "command": "node",
      "args": ["${path.join(repoRoot, 'src', 'mcp-server.ts')}"],
      "env": {
        "FIXERBOARD_BOARD_URL": "http://127.0.0.1:4317",
        "FIXERBOARD_AGENT_TOKEN": "<AGENT_TOKEN_FROM_BOARD>"
      }
    }
  }
}
`;
}

function expandHome(input) {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

function listFiles(dir, prefix = '') {
  const results = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = path.join(dir, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(full).isDirectory()) results.push(...listFiles(full, rel));
    else results.push(rel);
  }
  return results;
}

let targetArg = null;
let dryRun = false;
let force = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--help' || arg === '-h') {
    process.stdout.write(usage());
    process.exit(0);
  } else if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--force') {
    force = true;
  } else if (arg === '--target') {
    const next = args[index + 1];
    if (!next) {
      console.error('--target requires a destination directory');
      process.exit(2);
    }
    targetArg = next;
    index += 1;
  } else if (arg.startsWith('--target=')) {
    targetArg = arg.slice('--target='.length);
    if (!targetArg) {
      console.error('--target requires a destination directory');
      process.exit(2);
    }
  } else {
    console.error(`Unknown argument: ${arg}`);
    process.stderr.write('\n');
    process.stderr.write(usage());
    process.exit(2);
  }
}

if (!existsSync(path.join(sourceDir, 'SKILL.md'))) {
  console.error(`Skill source is missing: ${path.join(sourceDir, 'SKILL.md')}`);
  process.exit(1);
}

const files = listFiles(sourceDir);

if (!targetArg) {
  process.stdout.write(usage());
  process.stdout.write(`\nSource skill: ${sourceDir}\nFiles: ${files.join(', ')}\n`);
  process.stdout.write('Dry run only: no files were copied. Pass --target <dir> to install.\n');
  process.exit(0);
}

const targetDir = path.resolve(expandHome(targetArg));
const sourceResolved = path.resolve(sourceDir);
const targetReal = existsSync(targetDir) ? path.resolve(targetDir) : targetDir;
if (targetReal === sourceResolved) {
  console.error('Refusing to copy the skill onto itself. Choose a different --target directory.');
  process.exit(1);
}
if (targetReal.startsWith(`${sourceResolved}${path.sep}`)) {
  console.error('Refusing to install inside the source skill directory. Choose a different --target directory.');
  process.exit(1);
}

const destinationSkill = path.join(targetDir, 'SKILL.md');
if (existsSync(destinationSkill) && !force) {
  console.error(
    `Refusing to overwrite existing ${destinationSkill}. Re-run with --force if you intend to replace it.`,
  );
  process.exit(1);
}

if (dryRun) {
  process.stdout.write(`Dry run: would copy ${files.length} file(s) from\n  ${sourceDir}\nto\n  ${targetDir}\n`);
  for (const file of files) process.stdout.write(`  - ${file}\n`);
  process.stdout.write('No files were written. Re-run without --dry-run (with the same --target) to install.\n');
  process.exit(0);
}

mkdirSync(targetDir, { recursive: true });
cpSync(sourceDir, targetDir, { recursive: true, force: true });
process.stdout.write(`Installed Fixerboard skill to ${targetDir}\n`);
for (const file of files) process.stdout.write(`  - ${file}\n`);
process.stdout.write('Only the skill files were copied. MCP/agent config was not modified; add the Fixerboard MCP server config manually.\n');
