// Fake credentials are built at run time, so this repository never contains
// anything shaped like a real key (and push protection has nothing to flag).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const LOWER_HEX = '0123456789abcdef';
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** @param {number} n @param {string} [alphabet] */
export function rand(n, alphabet = ALNUM) {
  let s = '';
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

export const fake = {
  github: () => 'gh' + 'p_' + rand(36),
  githubFine: () => 'github' + '_pat_' + rand(82, ALNUM + '_'),
  slackBot: () => 'xox' + 'b-' + rand(12, '0123456789') + '-' + rand(12, '0123456789') + '-' + rand(24),
  aws: () => 'AK' + 'IA' + rand(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'),
  google: () => 'AI' + 'za' + rand(35),
  stripe: () => 's' + 'k_live_' + rand(24),
  hf: () => 'h' + 'f_' + rand(34, LETTERS),
  linear: () => 'lin' + '_api_' + rand(40),
  anthropic: () => 'sk-' + 'ant-api03-' + rand(93, ALNUM + '_-') + 'AA',
  openai: () => 'sk-' + 'proj-' + rand(58) + 'T3Blbk' + 'FJ' + rand(58),
  digitalocean: () => 'dop' + '_v1_' + rand(64, LOWER_HEX),
  /** A secret with no known prefix: only its key name gives it away. */
  plain: () => 'q' + rand(31),
};

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const cli = path.join(root, 'bin', 'mcp-secret-fix.cjs');

/** @param {string[]} args @param {string} cwd */
export function git(args, cwd) {
  const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/**
 * A temporary git repo. `files` are written; `commit` lists the ones to commit.
 * @param {Record<string, string>} files
 * @param {{ commit?: string[], git?: boolean }} [opts]
 */
export function makeRepo(files, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-secret-fix-'));
  if (opts.git !== false) git(['init', '-q'], dir);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  if (opts.commit?.length) {
    git(['add', '--', ...opts.commit], dir);
    git(['commit', '-q', '-m', 'init'], dir);
  }
  return dir;
}

/**
 * Run the CLI with HOME and app-data folders pointed at a temp folder, so tests
 * never read the real user's configs.
 * @param {string[]} args
 * @param {{ cwd: string, home?: string }} opts
 */
export function run(args, opts) {
  const home = opts.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-secret-fix-home-'));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
  };
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: opts.cwd, env, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: r.stdout + r.stderr };
}

/** @param {unknown} v */
export const json = (v) => JSON.stringify(v, null, 2);
