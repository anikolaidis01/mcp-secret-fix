// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { clientForPath, slash } = require('./clients.cjs');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'coverage', 'vendor',
  '.venv', 'venv', '__pycache__', 'target', '.next', '.nuxt', '.turbo', '.cache',
]);

/**
 * Every MCP config file under `dir` whose path matches a known client.
 * Symlinks are not followed.
 * @param {string} dir
 * @param {{ maxDepth?: number }} [opts]
 * @returns {string[]}
 */
function findConfigFiles(dir, opts = {}) {
  const maxDepth = opts.maxDepth ?? 12;
  /** @type {string[]} */
  const out = [];
  /** @param {string} d @param {number} depth */
  function walk(d, depth) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && depth < maxDepth) walk(full, depth + 1);
      } else if (e.isFile() && clientForPath(slash(path.relative(dir, full)))) {
        out.push(full);
      }
    }
  }
  walk(dir, 0);
  return out.sort();
}

/** @param {string[]} args @param {string} cwd */
function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), missing: !!r.error };
}

/** @type {Map<string, string | null>} */
const topCache = new Map();

/**
 * Whether git would publish this file.
 * - `tracked`: committed or staged. A secret here is already in history.
 * - `unignored`: in a repo, not ignored, so `git add .` picks it up.
 * - `ignored`: in a repo and ignored.
 * - `outside-git`: not in a repository (or git is not installed).
 * @param {string} file
 * @returns {'tracked' | 'unignored' | 'ignored' | 'outside-git'}
 */
function gitStatus(file) {
  const dir = path.dirname(path.resolve(file));
  let top = topCache.get(dir);
  if (top === undefined) {
    const r = git(['rev-parse', '--show-toplevel'], dir);
    top = r.ok && r.out ? r.out : null;
    topCache.set(dir, top);
  }
  if (!top) return 'outside-git';
  const rel = slash(path.relative(top, path.resolve(file)));
  if (rel.startsWith('..')) return 'outside-git';
  if (git(['ls-files', '--error-unmatch', '--', rel], top).ok) return 'tracked';
  if (git(['check-ignore', '-q', '--', rel], top).ok) return 'ignored';
  return 'unignored';
}

module.exports = { findConfigFiles, gitStatus };
