// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const jsonc = require('jsonc-parser');
const { CLIENTS, slash } = require('./clients.cjs');
const { gitStatus } = require('./files.cjs');

/** @typedef {import('./scan.cjs').Finding} Finding */

/**
 * @typedef {{
 *   finding: Finding,
 *   envName: string,
 *   replacement: string,
 * }} Change
 *
 * @typedef {{
 *   finding: Finding,
 *   reason: string,
 * }} Skip
 *
 * @typedef {{
 *   changes: Change[],
 *   skipped: Skip[],
 *   files: Map<string, string>,
 *   envFile: string | null,
 *   envEntries: Map<string, string>,
 *   gitignore: string | null,
 *   envExample: string | null,
 *   errors: string[],
 * }} Plan
 */

/**
 * The project folder a config file belongs to: the parent of `.vscode`, `.cursor`,
 * `.gemini`, or the folder holding `.mcp.json`.
 * @param {string} file
 */
function projectDir(file) {
  let dir = path.dirname(path.resolve(file));
  if (path.basename(dir) === 'mcpServers') dir = path.dirname(dir);
  return path.basename(dir).startsWith('.') ? path.dirname(dir) : dir;
}

/** @param {string} text */
function parseDotenv(text) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    map.set(m[1], v);
  }
  return map;
}

/** @param {string} v */
function dotenvValue(v) {
  return /^[A-Za-z0-9_\-.:/+=@]*$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`;
}

/**
 * Work out every edit without touching the disk.
 * @param {Finding[]} findings  from project-level files only
 * @param {{ envFile?: string | null }} [opts]  envFile: where values go; null to keep none
 * @returns {Plan}
 */
function planFix(findings, opts = {}) {
  /** @type {Plan} */
  const plan = { changes: [], skipped: [], files: new Map(), envFile: null, envEntries: new Map(), gitignore: null, envExample: null, errors: [] };
  /** @type {Finding[]} */
  const fixable = [];
  for (const f of findings) {
    const client = CLIENTS.find((c) => c.id === f.client);
    if (!client?.fix) {
      plan.skipped.push({ finding: f, reason: `${client?.name ?? f.client} has no documented way to reference an environment variable here` });
    } else if (!client.fix.fields.includes(f.field)) {
      plan.skipped.push({ finding: f, reason: `${client.name} documents references only in ${client.fix.fields.join(', ')}` });
    } else if (f.length !== f.secret.length) {
      plan.skipped.push({ finding: f, reason: 'the value uses JSON escapes; edit it by hand' });
    } else {
      fixable.push(f);
    }
  }
  if (fixable.length === 0) return plan;

  const projects = new Set(fixable.map((f) => projectDir(f.file)));
  if (projects.size > 1 && opts.envFile === undefined) {
    plan.errors.push('Findings come from more than one project folder. Run fix once per project, or pass --dotenv.');
    return plan;
  }
  const project = [...projects][0];
  const envFile = opts.envFile === null ? null : path.resolve(opts.envFile ?? path.join(project, '.env'));
  plan.envFile = envFile;

  /** @type {Map<string, string>} name -> secret, from the existing env file and this run */
  const taken = new Map();
  if (envFile && fs.existsSync(envFile)) for (const [k, v] of parseDotenv(fs.readFileSync(envFile, 'utf8'))) taken.set(k, v);

  /** @type {Map<string, Change[]>} */
  const byFile = new Map();
  for (const f of fixable) {
    const client = /** @type {import('./clients.cjs').Client & { fix: import('./clients.cjs').FixStyle }} */ (CLIENTS.find((c) => c.id === f.client));
    // One name per secret. Same secret twice reuses the name; a different secret gets the server name added.
    let name = f.envName;
    const reuse = [...taken].find(([, v]) => v === f.secret);
    if (reuse) name = reuse[0];
    else {
      if (taken.has(name)) name = `${f.envName}_${f.server.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`;
      for (let i = 2; taken.has(name); i++) name = `${f.envName}_${i}`;
      taken.set(name, f.secret);
      plan.envEntries.set(name, f.secret);
    }
    const change = { finding: f, envName: name, replacement: client.fix.ref(name) };
    plan.changes.push(change);
    const list = byFile.get(f.file) ?? [];
    list.push(change);
    byFile.set(f.file, list);
  }

  for (const [file, changes] of byFile) {
    let text = fs.readFileSync(file, 'utf8');
    for (const c of [...changes].sort((a, b) => b.finding.offset - a.finding.offset)) {
      const { offset, length } = c.finding;
      if (text.slice(offset, offset + length) !== c.finding.secret) {
        plan.errors.push(`${file} changed since it was scanned; run again.`);
        return plan;
      }
      text = text.slice(0, offset) + c.replacement + text.slice(offset + length);
    }
    const client = CLIENTS.find((c) => c.id === changes[0].finding.client);
    if (client?.fix?.input) text = addInputs(text, changes);
    plan.files.set(file, text);
  }

  if (envFile && plan.envEntries.size > 0) {
    const status = gitStatus(envFile);
    if (status === 'tracked') {
      plan.errors.push(`${envFile} is tracked by git, so secrets cannot go there. Pass --dotenv with a path outside the repo, or --no-dotenv.`);
    } else if (status === 'unignored') {
      plan.gitignore = path.join(project, '.gitignore');
    }
    const example = path.join(path.dirname(envFile), '.env.example');
    if (gitStatus(example) !== 'ignored') plan.envExample = example;
  }
  return plan;
}

/**
 * Add a VS Code `inputs` entry for each `${input:id}` the changes introduced.
 * @param {string} text
 * @param {Change[]} changes
 */
function addInputs(text, changes) {
  const tree = jsonc.parseTree(text, [], { allowTrailingComma: true });
  const existing = tree ? jsonc.getNodeValue(jsonc.findNodeAtLocation(tree, ['inputs']) ?? { type: 'null', offset: 0, length: 0 }) : null;
  const have = new Set(Array.isArray(existing) ? existing.map((i) => i && i.id) : []);
  const fmt = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes('\r\n') ? '\r\n' : '\n' } };
  for (const c of changes) {
    const id = /^\$\{input:(.+)\}$/.exec(c.replacement)?.[1];
    if (!id || have.has(id)) continue;
    have.add(id);
    const entry = { type: 'promptString', id, description: `${c.envName} for the ${c.finding.server} MCP server`, password: true };
    const edits = Array.isArray(existing) || have.size > 1
      ? jsonc.modify(text, ['inputs', -1], entry, { ...fmt, isArrayInsertion: true })
      : jsonc.modify(text, ['inputs'], [entry], fmt);
    text = jsonc.applyEdits(text, edits);
  }
  return text;
}

/** @param {string} file @param {string} text */
function writeAtomic(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text, { mode: fs.statSync(file).mode & 0o777 });
  fs.renameSync(tmp, file);
}

/**
 * Apply a plan made by planFix. Writes the env file first, so a secret is never
 * removed from a config before it is saved somewhere.
 * @param {Plan} plan
 */
function applyFix(plan) {
  if (plan.errors.length) throw new Error(plan.errors.join('\n'));
  if (plan.gitignore) {
    const gi = plan.gitignore;
    const rel = slash(path.relative(path.dirname(gi), /** @type {string} */ (plan.envFile)));
    const cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
    fs.writeFileSync(gi, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + `${rel}\n`);
    if (gitStatus(/** @type {string} */ (plan.envFile)) !== 'ignored') {
      throw new Error(`Added ${rel} to ${gi}, but git still does not ignore it. Nothing else was changed.`);
    }
  }
  if (plan.envFile && plan.envEntries.size) {
    const cur = fs.existsSync(plan.envFile) ? fs.readFileSync(plan.envFile, 'utf8') : '';
    const lines = [...plan.envEntries].map(([k, v]) => `${k}=${dotenvValue(v)}`);
    const head = cur && !cur.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(plan.envFile, cur + head + lines.join('\n') + '\n', { mode: 0o600 });
  }
  if (plan.envExample && plan.envEntries.size) {
    const cur = fs.existsSync(plan.envExample) ? fs.readFileSync(plan.envExample, 'utf8') : '';
    const have = parseDotenv(cur);
    const add = [...plan.envEntries.keys()].filter((k) => !have.has(k)).map((k) => `${k}=`);
    if (add.length) fs.writeFileSync(plan.envExample, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n');
  }
  for (const [file, text] of plan.files) writeAtomic(file, text);
}

module.exports = { planFix, applyFix, projectDir, parseDotenv };
