// @ts-check
'use strict';

const jsonc = require('jsonc-parser');
const { matchPattern, nameLooksSecret, valueLooksSecret, isPlaceholder, redact, segments } = require('./rules.cjs');

/** Property names that hold a map of MCP servers, at any depth. */
const SERVER_KEYS = new Set(['mcpServers', 'servers', 'context_servers', 'mcp_servers']);

/** Query parameters that carry a credential even though their name is short. */
const SECRET_PARAMS = new Set(['key', 'apikey', 'api_key', 'token', 'access_token', 'auth', 'secret', 'password']);

/**
 * @typedef {{
 *   file: string,
 *   client: string,
 *   server: string,
 *   field: string,
 *   path: (string|number)[],
 *   line: number,
 *   column: number,
 *   offset: number,
 *   length: number,
 *   rule: string,
 *   description: string,
 *   confidence: 'high' | 'medium',
 *   redacted: string,
 *   envName: string,
 *   secret: string,
 * }} Finding
 *
 * `secret` is non-enumerable: JSON.stringify, console.log and spread never show it.
 */

/** @param {string} text @param {number} offset */
function lineCol(text, offset) {
  let line = 1;
  let last = -1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      last = i;
    }
  }
  return { line, column: offset - last };
}

/** @param {string} s */
function envNameFrom(s) {
  return segments(s).join('_') || 'SECRET';
}

/**
 * Decide whether one string is a secret and, if so, which part of it.
 * @param {string} value
 * @param {string | undefined} name  the key, header, flag or query parameter that labels it
 * @returns {{ start: number, text: string, rule: string, description: string, confidence: 'high'|'medium' } | null}
 */
function judge(value, name) {
  const m = matchPattern(value);
  if (m) return { start: m.index, text: m.text, rule: m.rule.id, description: m.rule.name, confidence: 'high' };
  if (name !== undefined && nameLooksSecret(name) && valueLooksSecret(value)) {
    const bearer = /^((?:bearer|token|basic)\s+)/i.exec(value.trim());
    const lead = value.length - value.trimStart().length;
    const start = lead + (bearer ? bearer[1].length : 0);
    const text = value.trim().slice(bearer ? bearer[1].length : 0);
    return { start, text, rule: 'named-secret', description: `literal value for ${name}`, confidence: 'medium' };
  }
  return null;
}

/**
 * Find secrets inside URLs: `?api_key=…` and `user:password@host`.
 * @param {string} value
 */
function judgeUrl(value) {
  /** @type {{ start: number, text: string, name: string }[]} */
  const out = [];
  const q = value.indexOf('?');
  if (q >= 0) {
    const re = /([^?&=#]+)=([^&#]*)/g;
    re.lastIndex = q + 1;
    let m;
    while ((m = re.exec(value))) {
      const param = decodeURIComponent(m[1]);
      const v = m[2];
      if ((SECRET_PARAMS.has(param.toLowerCase()) || nameLooksSecret(param)) && (matchPattern(v) || valueLooksSecret(v))) {
        out.push({ start: m.index + m[1].length + 1, text: v, name: param });
      }
    }
  }
  const auth = /^[a-z][a-z0-9+.-]*:\/\/[^/:@\s]+:([^/@\s]+)@/i.exec(value);
  if (auth && !isPlaceholder(auth[1])) out.push({ start: auth[0].length - auth[1].length - 1, text: auth[1], name: 'password' });
  return out;
}

/**
 * @param {string} text
 * @param {{ file: string, client: string }} where
 * @returns {Finding[]}
 */
function scanJson(text, where) {
  /** @type {jsonc.ParseError[]} */
  const errors = [];
  const root = jsonc.parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (!root) return [];
  /** @type {Finding[]} */
  const findings = [];

  /**
   * @param {jsonc.Node} node string node
   * @param {number} start index of the secret inside the decoded string
   * @param {string} secret
   * @param {{ rule: string, description: string, confidence: 'high'|'medium' }} verdict
   * @param {{ server: string, path: (string|number)[], envName: string }} ctx
   */
  function add(node, start, secret, verdict, ctx) {
    const raw = text.slice(node.offset + 1, node.offset + node.length - 1);
    // Escapes make decoded and raw positions differ; then point at the string itself.
    const exact = raw === node.value;
    const offset = exact ? node.offset + 1 + start : node.offset;
    const { line, column } = lineCol(text, offset);
    /** @type {any} */
    const f = {
      file: where.file,
      client: where.client,
      server: ctx.server,
      field: String(ctx.path[0] ?? ''),
      path: ctx.path,
      line,
      column,
      offset,
      length: exact ? secret.length : node.length,
      rule: verdict.rule,
      description: verdict.description,
      confidence: verdict.confidence,
      redacted: redact(secret, verdict.confidence === 'high'),
      envName: ctx.envName,
    };
    Object.defineProperty(f, 'secret', { value: secret, enumerable: false });
    findings.push(/** @type {Finding} */ (f));
  }

  /**
   * @param {jsonc.Node} node
   * @param {string} server
   * @param {(string|number)[]} rel path inside the server entry
   * @param {string | undefined} label
   */
  function visit(node, server, rel, label) {
    if (node.type === 'object') {
      for (const prop of node.children ?? []) {
        const [k, v] = prop.children ?? [];
        if (k && v) visit(v, server, [...rel, k.value], String(k.value));
      }
    } else if (node.type === 'array') {
      const items = node.children ?? [];
      items.forEach((item, i) => {
        let name = undefined;
        if (item.type === 'string') {
          const prev = items[i - 1];
          if (prev && prev.type === 'string' && /^--?[A-Za-z]/.test(prev.value)) name = prev.value.replace(/^-+/, '');
          const eq = /^--?([A-Za-z][\w-]*)=(.*)$/.exec(item.value);
          if (eq) {
            const verdict = judge(eq[2], eq[1]);
            if (verdict) {
              const at = item.value.length - eq[2].length + verdict.start;
              add(item, at, verdict.text, verdict, { server, path: [...rel, i], envName: envNameFrom(`${server}_${eq[1]}`) });
            }
            return;
          }
        }
        visit(item, server, [...rel, i], name);
      });
    } else if (node.type === 'string') {
      const value = String(node.value);
      const field = String(rel[0] ?? '');
      const labelPart = /^(?:proxy-)?authorization$/i.test(label ?? '') ? 'TOKEN' : label ?? field;
      const envName = field === 'env' && typeof rel[1] === 'string' ? envNameFrom(rel[1]) : envNameFrom(`${server}_${labelPart}`);
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        const urlHits = judgeUrl(value);
        for (const h of urlHits) {
          const known = matchPattern(h.text);
          add(node, h.start, h.text, known
            ? { rule: known.rule.id, description: known.rule.name, confidence: 'high' }
            : { rule: 'url-credential', description: `credential in URL (${h.name})`, confidence: 'medium' },
          { server, path: rel, envName: envNameFrom(`${server}_${h.name}`) });
        }
        if (urlHits.length) return;
      }
      const verdict = judge(value, label);
      if (verdict) add(node, verdict.start, verdict.text, verdict, { server, path: rel, envName });
    }
  }

  /** @param {jsonc.Node} node */
  function findServers(node) {
    if (node.type !== 'object') {
      if (node.type === 'array') for (const c of node.children ?? []) findServers(c);
      return;
    }
    for (const prop of node.children ?? []) {
      const [k, v] = prop.children ?? [];
      if (!k || !v) continue;
      if (SERVER_KEYS.has(String(k.value)) && v.type === 'object') {
        for (const s of v.children ?? []) {
          const [sk, sv] = s.children ?? [];
          if (sk && sv && sv.type === 'object') visit(sv, String(sk.value), [], undefined);
        }
      } else {
        findServers(v);
      }
    }
  }

  findServers(root);
  return findings;
}

/**
 * Line-based scan for TOML (Codex `[mcp_servers.x]` tables) and YAML (Continue).
 * Only lines inside an MCP server section are read for TOML.
 * @param {string} text
 * @param {{ file: string, client: string, format: 'toml' | 'yaml' }} where
 * @returns {Finding[]}
 */
function scanLines(text, where) {
  /** @type {Finding[]} */
  const findings = [];
  const lines = text.split(/\r?\n/);
  let server = where.format === 'yaml' ? '' : null;
  let offset = 0;
  const pair = /(?:^|[{,\s])["']?([A-Za-z_][\w.-]*)["']?\s*[=:]\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s,{}[\]#"'][^,}#]*?))\s*(?=$|[,}#])/g;
  lines.forEach((line, i) => {
    const header = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line);
    if (where.format === 'toml' && header) {
      const parts = header[1].split('.').map((p) => p.replace(/^["']|["']$/g, ''));
      server = parts[0] === 'mcp_servers' && parts[1] ? parts[1] : null;
    } else if (where.format === 'yaml') {
      const named = /^\s*-?\s*name:\s*["']?([^"'#]+?)["']?\s*$/.exec(line);
      if (named) server = named[1];
    }
    if (server !== null && !/^\s*#/.test(line)) {
      pair.lastIndex = 0;
      let m;
      while ((m = pair.exec(line))) {
        const value = m[2] ?? m[3] ?? m[4] ?? '';
        const verdict = judge(value, m[1]);
        if (!verdict) continue;
        const valueStart = m.index + m[0].indexOf(value, m[0].indexOf(m[1]) + m[1].length);
        const col = valueStart + verdict.start + 1;
        /** @type {any} */
        const f = {
          file: where.file,
          client: where.client,
          server,
          field: m[1],
          path: [m[1]],
          line: i + 1,
          column: col,
          offset: offset + col - 1,
          length: verdict.text.length,
          rule: verdict.rule,
          description: verdict.description,
          confidence: verdict.confidence,
          redacted: redact(verdict.text, verdict.confidence === 'high'),
          envName: envNameFrom(m[1]),
        };
        Object.defineProperty(f, 'secret', { value: verdict.text, enumerable: false });
        findings.push(f);
      }
    }
    offset += line.length + (text[offset + line.length] === '\r' ? 2 : 1);
  });
  return findings;
}

/**
 * @param {string} text
 * @param {{ file: string, client: string, format: 'json' | 'toml' | 'yaml' }} where
 */
function scanText(text, where) {
  return where.format === 'json' ? scanJson(text, where) : scanLines(text, { ...where, format: where.format });
}

module.exports = { scanText, scanJson, scanLines, judge, judgeUrl, lineCol };
