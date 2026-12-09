// @ts-check
'use strict';

const os = require('node:os');
const path = require('node:path');

/**
 * How a client lets a config value point at a secret kept somewhere else.
 * Only clients whose official docs describe such a reference have a `fix`.
 * Sources are listed in the README.
 *
 * @typedef {{
 *   ref: (name: string) => string,
 *   fields: string[],
 *   input?: boolean,
 * }} FixStyle
 *
 * @typedef {{
 *   id: string,
 *   name: string,
 *   format: 'json' | 'toml' | 'yaml',
 *   project?: RegExp,
 *   fix?: FixStyle,
 *   manual?: string,
 * }} Client
 */

/** @type {Client[]} */
const CLIENTS = [
  {
    id: 'vscode',
    name: 'VS Code',
    format: 'json',
    project: /(?:^|\/)\.vscode\/mcp\.json$/,
    // ${input:id} makes VS Code prompt once and keep the value in its secret storage.
    fix: { ref: (n) => '${input:' + n.toLowerCase().replace(/_/g, '-') + '}', fields: ['env', 'headers'], input: true },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    format: 'json',
    project: /(?:^|\/)\.cursor\/mcp\.json$/,
    fix: { ref: (n) => '${env:' + n + '}', fields: ['env', 'headers', 'args', 'url'] },
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    format: 'json',
    project: /(?:^|\/)\.mcp\.json$/,
    fix: { ref: (n) => '${' + n + '}', fields: ['env', 'headers', 'args', 'url'] },
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    format: 'json',
    project: /(?:^|\/)\.gemini\/settings\.json$/,
    fix: { ref: (n) => '${' + n + '}', fields: ['env'] },
  },
  // Scanned, not rewritten. `manual` says why, in the client's own terms.
  {
    id: 'roo', name: 'Roo Code', format: 'json', project: /(?:^|\/)\.roo\/mcp\.json$/,
    manual: 'Roo Code documents ${env:NAME} only in args; fix does not rewrite Roo files yet',
  },
  {
    id: 'zed', name: 'Zed', format: 'json', project: /(?:^|\/)\.zed\/settings\.json$/,
    manual: "Zed's docs describe no way to reference an environment variable here",
  },
  {
    id: 'devin', name: 'Windsurf / Devin', format: 'json', project: /(?:^|\/)\.devin\/mcp_config(?:\.local)?\.json$/,
    manual: 'fix does not rewrite Windsurf / Devin files yet',
  },
  {
    id: 'continue', name: 'Continue', format: 'json', project: /(?:^|\/)\.continue\/mcpServers\/[^/]+\.json$/,
    manual: 'fix does not rewrite Continue files yet; Continue uses ${{ secrets.NAME }}',
  },
  {
    id: 'continue-yaml', name: 'Continue', format: 'yaml', project: /(?:^|\/)\.continue\/mcpServers\/[^/]+\.ya?ml$/,
    manual: 'fix does not rewrite Continue files yet; Continue uses ${{ secrets.NAME }}',
  },
  {
    id: 'codex', name: 'Codex CLI', format: 'toml', project: /(?:^|\/)\.codex\/config\.toml$/,
    manual: 'fix does not rewrite Codex files; use env_vars, bearer_token_env_var or env_http_headers',
  },
  {
    id: 'claude-desktop', name: 'Claude Desktop', format: 'json', project: /(?:^|\/)claude_desktop_config\.json$/,
    manual: "Claude Desktop's docs describe no way to reference an environment variable",
  },
  {
    id: 'cline', name: 'Cline', format: 'json', project: /(?:^|\/)cline_mcp_settings\.json$/,
    manual: "Cline's docs describe no way to reference an environment variable",
  },
  {
    id: 'windsurf', name: 'Windsurf', format: 'json', project: /(?:^|\/)mcp_config\.json$/,
    manual: 'fix does not rewrite Windsurf files yet',
  },
];

const BY_ID = new Map(CLIENTS.map((c) => [c.id, c]));

/** @param {string} p */
function slash(p) {
  return p.replace(/\\/g, '/');
}

/**
 * The client a config file belongs to, judged by its path.
 * @param {string} file
 * @returns {Client | undefined}
 */
function clientForPath(file) {
  const p = slash(file);
  return CLIENTS.find((c) => c.project && c.project.test(p));
}

/**
 * Config files that live in the user's home or app-data folders, never in a repo.
 * Only files that exist are scanned. These are never rewritten by `fix`.
 * @param {{ home?: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {{ file: string, client: Client }[]}
 */
function userConfigPaths(opts = {}) {
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const appData = platform === 'win32'
    ? env.APPDATA ?? path.join(home, 'AppData', 'Roaming')
    : platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : env.XDG_CONFIG_HOME ?? path.join(home, '.config');
  const code = path.join(appData, 'Code', 'User');
  /** @type {[string, string][]} */
  const list = [
    ['claude-code', path.join(home, '.claude.json')],
    ['cursor', path.join(home, '.cursor', 'mcp.json')],
    ['gemini-cli', path.join(home, '.gemini', 'settings.json')],
    ['codex', path.join(home, '.codex', 'config.toml')],
    ['windsurf', path.join(home, '.codeium', 'windsurf', 'mcp_config.json')],
    ['devin', path.join(platform === 'win32' ? appData : env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'devin', 'mcp_config.json')],
    ['claude-desktop', path.join(appData, 'Claude', 'claude_desktop_config.json')],
    ['cline', path.join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json')],
    ['cline', path.join(code, 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json')],
    ['roo', path.join(code, 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json')],
    ['vscode', path.join(code, 'mcp.json')],
    ['zed', platform === 'win32' ? path.join(appData, 'Zed', 'settings.json') : path.join(home, '.config', 'zed', 'settings.json')],
  ];
  return list.map(([id, file]) => ({ file, client: /** @type {Client} */ (BY_ID.get(id)) }));
}

module.exports = { CLIENTS, clientForPath, userConfigPaths, slash };
