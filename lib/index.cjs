// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { clientForPath, userConfigPaths, CLIENTS, slash } = require('./clients.cjs');
const { findConfigFiles, gitStatus } = require('./files.cjs');
const { scanText } = require('./scan.cjs');
const { planFix, applyFix } = require('./fix.cjs');

/** @typedef {import('./scan.cjs').Finding} Finding */
/**
 * @typedef {{
 *   file: string,
 *   client: string,
 *   clientName: string,
 *   scope: 'project' | 'user',
 *   status: ReturnType<typeof gitStatus>,
 *   findings: Finding[],
 *   error?: string,
 * }} FileResult
 */

/** @param {string} file */
function formatFor(file) {
  return /\.toml$/i.test(file) ? 'toml' : /\.ya?ml$/i.test(file) ? 'yaml' : 'json';
}

/**
 * @param {string} file
 * @param {'project' | 'user'} scope
 * @param {import('./clients.cjs').Client} [client]
 * @returns {FileResult}
 */
function scanFile(file, scope, client) {
  const c = client ?? clientForPath(slash(path.resolve(file)));
  const id = c?.id ?? 'unknown';
  /** @type {FileResult} */
  const result = { file, client: id, clientName: c?.name ?? 'MCP config', scope, status: gitStatus(file), findings: [] };
  try {
    const text = fs.readFileSync(file, 'utf8');
    result.findings = scanText(text, { file, client: id, format: c?.format ?? formatFor(file) });
  } catch (e) {
    result.error = /** @type {Error} */ (e).message;
  }
  return result;
}

/**
 * Scan folders (searched for known config files) and files (scanned as given),
 * and optionally the user-level configs in the home folder.
 * @param {{ paths?: string[], user?: boolean, home?: string }} [opts]
 * @returns {FileResult[]}
 */
function scan(opts = {}) {
  const paths = opts.paths ?? ['.'];
  /** @type {FileResult[]} */
  const results = [];
  const seen = new Set();
  // A home-folder config stays user scope (report only) even when named on the command line.
  // Compare real paths: the same file can be reached through a symlink (macOS /var is /private/var).
  const key = (/** @type {string} */ f) => {
    let p = path.resolve(f);
    try {
      p = fs.realpathSync.native(p);
    } catch {
      // not there: keep the resolved path
    }
    return process.platform === 'win32' ? p.toLowerCase() : p;
  };
  const userFiles = new Set(userConfigPaths({ home: opts.home }).map((u) => key(u.file)));
  for (const p of paths) {
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      results.push({ file: p, client: 'unknown', clientName: 'MCP config', scope: 'project', status: 'outside-git', findings: [], error: 'not found' });
      continue;
    }
    const files = st.isDirectory() ? findConfigFiles(p) : [p];
    for (const f of files) {
      const k = key(f);
      if (seen.has(k)) continue;
      seen.add(k);
      results.push(scanFile(f, userFiles.has(k) ? 'user' : 'project'));
    }
  }
  if (opts.user) {
    for (const { file, client } of userConfigPaths({ home: opts.home })) {
      const k = key(file);
      if (seen.has(k) || !fs.existsSync(file)) continue;
      seen.add(k);
      results.push(scanFile(file, 'user', client));
    }
  }
  return results;
}

module.exports = { scan, scanFile, planFix, applyFix, CLIENTS };
