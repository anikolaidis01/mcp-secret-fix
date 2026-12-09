#!/usr/bin/env node
// @ts-check
'use strict';

const path = require('node:path');
const { scan, planFix, applyFix } = require('../lib/index.cjs');

const HELP = `mcp-secret-fix: find API keys pasted into MCP config files, and move them out.

Usage:
  mcp-secret-fix [scan] [paths...] [--user] [--format text|json|github] [--strict]
  mcp-secret-fix fix [paths...] [--write] [--dotenv <path> | --no-dotenv]

scan (default)
  Searches the given folders (default: the current one) for MCP config files of
  Cursor, VS Code, Claude Code, Gemini CLI, Codex, Windsurf, Roo, Zed, Cline,
  Continue and Claude Desktop, and reports literal secrets in them. Values are
  never printed, only their kind and length.
  --user       also scan the config files in your home and app-data folders
  --format     text (default), json, or github (workflow annotations)
  --strict     exit 1 for any finding, not only for files git would publish

fix
  Rewrites findings in project config files to the client's own reference
  syntax and saves the values in .env (added to .gitignore if needed).
  Shows the plan and changes nothing unless --write is given.
  --dotenv   where to save the values (default: <project>/.env)
  --no-dotenv  do not save the values anywhere (you will set them yourself)

Exit codes: 0 nothing to fix, 1 findings, 2 usage error.
https://github.com/anikolaidis01/mcp-secret-fix`;

/** @param {string} msg */
function usage(msg) {
  process.stderr.write(`mcp-secret-fix: ${msg}\nRun mcp-secret-fix --help for usage.\n`);
  process.exit(2);
}

const argv = process.argv.slice(2);
let command = 'scan';
if (argv[0] === 'scan' || argv[0] === 'fix') command = /** @type {string} */ (argv.shift());

/** @type {string[]} */
const paths = [];
let user = false;
let strict = false;
let write = false;
let format = 'text';
/** @type {string | null | undefined} */
let envFile;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') {
    process.stdout.write(HELP + '\n');
    process.exit(0);
  } else if (a === '--user' && command === 'scan') user = true;
  else if (a === '--strict' && command === 'scan') strict = true;
  else if (a === '--write' && command === 'fix') write = true;
  else if (a === '--no-dotenv' && command === 'fix') envFile = null;
  else if ((a === '--dotenv' || a.startsWith('--dotenv=')) && command === 'fix') {
    envFile = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
    if (!envFile) usage('--dotenv needs a path');
  } else if ((a === '--format' || a.startsWith('--format=')) && command === 'scan') {
    format = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i] ?? '';
    if (!['text', 'json', 'github'].includes(format)) usage(`unknown format "${format}"`);
  } else if (a.startsWith('-')) usage(`unknown option ${a}`);
  else paths.push(a);
}

/** @param {string} f */
const show = (f) => {
  const rel = path.relative(process.cwd(), f);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : f;
};

const STATUS = {
  tracked: 'tracked by git',
  unignored: 'not ignored by git',
  ignored: 'ignored by git',
  'outside-git': 'not in a git repo',
};

/** @param {string} s */
const escData = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
/** @param {string} s */
const escProp = (s) => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

const results = scan({ paths: paths.length ? paths : undefined, user });
const all = results.flatMap((r) => r.findings.map((f) => ({ f, r })));
const risky = all.filter(({ r }) => r.status === 'tracked' || r.status === 'unignored');

if (command === 'scan') {
  if (format === 'json') {
    process.stdout.write(JSON.stringify({ files: results }, null, 2) + '\n');
  } else if (format === 'github') {
    for (const { f, r } of all) {
      const level = strict || r.status === 'tracked' || r.status === 'unignored' ? 'error' : 'warning';
      const advice = r.status === 'tracked'
        ? 'Move it to an environment variable and rotate it: it is in git history.'
        : 'Move it to an environment variable before it is committed.';
      const msg = `${f.description} in ${f.path.join('.')} of MCP server "${f.server}" (${f.redacted}). ${advice}`;
      process.stdout.write(`::${level} file=${escProp(show(f.file))},line=${f.line},col=${f.column},title=${escProp('Plaintext secret in MCP config')}::${escData(msg)}\n`);
    }
    process.stdout.write(`mcp-secret-fix: ${all.length} secret(s) in ${results.length} MCP config file(s)\n`);
  } else {
    for (const r of results) {
      if (r.error) {
        process.stdout.write(`${show(r.file)}: ${r.error}\n`);
        continue;
      }
      if (!r.findings.length) continue;
      process.stdout.write(`\n${show(r.file)}  (${r.clientName}, ${STATUS[r.status]})\n`);
      for (const f of r.findings) {
        process.stdout.write(`  ${f.line}:${f.column}  ${f.server}  ${f.path.join('.')}  ${f.description}  ${f.redacted}${f.confidence === 'medium' ? '  [by name]' : ''}\n`);
      }
    }
    const fileCount = new Set(all.map(({ r }) => r.file)).size;
    process.stdout.write(`\n${all.length} secret(s) in ${fileCount} of ${results.filter((r) => !r.error).length} MCP config file(s) scanned.\n`);
    const tracked = new Set(all.filter(({ r }) => r.status === 'tracked').map(({ r }) => r.file));
    if (tracked.size) process.stdout.write(`${tracked.size} file(s) with secrets are tracked by git: those keys are in your history. Rotate them.\n`);
    if (all.some(({ r }) => r.scope === 'project')) process.stdout.write('Run "mcp-secret-fix fix" to see how they would be moved out.\n');
  }
  process.exit((strict ? all : risky).length ? 1 : 0);
}

// fix
const project = all.filter(({ r }) => r.scope === 'project').map(({ f }) => f);
if (project.length === 0) {
  const userCount = all.length;
  process.stdout.write(userCount
    ? `${userCount} secret(s) are in user-level config files, which fix does not rewrite (the apps write those files themselves). Move them by hand; "mcp-secret-fix scan" lists them.\n`
    : 'No secrets found in project MCP config files. Nothing to fix.\n');
  process.exit(userCount ? 1 : 0);
}
const plan = planFix(project, { envFile });
for (const e of plan.errors) process.stderr.write(`mcp-secret-fix: ${e}\n`);
if (plan.errors.length) process.exit(1);

if (plan.changes.length) process.stdout.write(write ? 'Changes:\n' : 'Planned changes (nothing is written without --write):\n');
for (const c of plan.changes) {
  const f = c.finding;
  process.stdout.write(`  ${show(f.file)}:${f.line}  ${f.server}  ${f.path.join('.')}  ${f.redacted}  ->  ${c.replacement}\n`);
}
if (plan.envFile && plan.envEntries.size) process.stdout.write(`  ${show(plan.envFile)}: save ${[...plan.envEntries.keys()].join(', ')}\n`);
if (plan.gitignore) process.stdout.write(`  ${show(plan.gitignore)}: add ${path.basename(/** @type {string} */ (plan.envFile))}\n`);
if (plan.envExample && plan.envEntries.size) process.stdout.write(`  ${show(plan.envExample)}: list the variable names, without values\n`);
if (plan.skipped.length) {
  process.stdout.write('Not changed (edit by hand):\n');
  for (const s of plan.skipped) process.stdout.write(`  ${show(s.finding.file)}:${s.finding.line}  ${s.finding.server}  ${s.finding.path.join('.')}: ${s.reason}\n`);
}
if (plan.changes.length === 0) process.exit(1);
if (!write) {
  process.stdout.write('\nRun again with --write to apply.\n');
  process.exit(1);
}
try {
  applyFix(plan);
} catch (e) {
  process.stderr.write(`mcp-secret-fix: ${/** @type {Error} */ (e).message}\n`);
  process.exit(1);
}
const clients = new Set(plan.changes.map((c) => c.finding.client));
process.stdout.write('\nDone. Next steps:\n');
if (clients.has('vscode')) process.stdout.write('  VS Code asks for each value the first time the server starts, then keeps it in its secret storage.\n');
if ([...clients].some((c) => c !== 'vscode')) process.stdout.write('  Cursor, Claude Code and Gemini CLI read the variables from their environment: load .env in the shell that starts them (for example with direnv or `set -a; . ./.env; set +a`).\n');
if (plan.changes.some((c) => c.finding && results.find((r) => r.file === c.finding.file)?.status === 'tracked')) {
  process.stdout.write('  Some of these keys were committed. Removing them from the file does not remove them from git history: rotate them.\n');
}
process.exit(plan.skipped.length ? 1 : 0);
