import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fake, json } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { nameLooksSecret, isPlaceholder, matchPattern, redact, valueLooksSecret } = require('../lib/rules.cjs');
const { scanText } = require('../lib/scan.cjs');

const at = (text, f) => text.slice(f.offset, f.offset + f.length);

test('secret-looking names', () => {
  for (const n of ['OPENAI_API_KEY', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'apiKey', 'x-api-key', 'Authorization', 'DB_PASSWORD', 'CLIENT_SECRET', 'SLACK_BOT_TOKEN', 'token', 'api-key']) {
    assert.equal(nameLooksSecret(n), true, n);
  }
  for (const n of ['MAX_TOKENS', 'KEY_FILE', 'AUTHOR', 'PASSTHROUGH', 'TOKEN_URL', 'SECRET_NAME', 'API_KEY_HEADER', 'MODEL', 'keyboard', 'PATH', 'CLIENT_ID']) {
    assert.equal(nameLooksSecret(n), false, n);
  }
});

test('placeholders and references are not secrets', () => {
  for (const v of ['${env:GITHUB_TOKEN}', '${GITHUB_TOKEN}', '${GITHUB_TOKEN:-x}', '$GITHUB_TOKEN', '%GITHUB_TOKEN%', '${input:github-token}', '{{ secrets.X }}',
    'your-api-key-here', 'YOUR_TOKEN', '<your token>', 'sk-xxxxxxxxxxxxxxxx', 'changeme', 'replace-me-please', 'aaaaaaaaaaaa', '', '...', 'example-key-123']) {
    assert.equal(isPlaceholder(v) || !valueLooksSecret(v), true, v);
  }
  assert.equal(matchPattern('ghp_' + 'x'.repeat(36)), null);
});

test('values that are not secrets even under a secret name', () => {
  for (const v of ['true', '4096', '/home/me/key.pem', './secrets/token.txt', 'C:\\keys\\a.pem', 'https://example.com', 'short', 'two words here']) {
    assert.equal(valueLooksSecret(v), false, v);
  }
  assert.equal(valueLooksSecret(fake.plain()), true);
  assert.equal(valueLooksSecret('Bearer ' + fake.plain()), true);
});

test('known key formats', () => {
  for (const [kind, make] of Object.entries(fake)) {
    if (kind === 'plain') continue;
    const key = make();
    const m = matchPattern(`"${key}"`);
    assert.ok(m, kind);
    assert.equal(m.text, key, kind);
  }
});

test('redaction shows at most the vendor prefix', () => {
  const key = fake.github();
  const r = redact(key, true);
  assert.equal(r, 'ghp_******** (40 chars)');
  const p = fake.plain();
  assert.equal(redact(p, false), '******** (32 chars)');
});

test('JSONC: env, headers, args and URL credentials, with exact positions', () => {
  const gh = fake.github();
  const p1 = fake.plain();
  const p2 = fake.plain();
  const p3 = fake.plain();
  const text = `{
  // Cursor allows comments
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${gh}", "MAX_TOKENS": "${fake.plain()}" },
    },
    "remote": {
      "url": "https://mcp.example.com/sse?api_key=${p1}&region=eu",
      "headers": { "Authorization": "Bearer ${p2}" }
    },
    "cli": { "command": "tool", "args": ["--api-key", "${p3}", "--model", "claude-opus-5-5"] },
    "safe": { "env": { "OPENAI_API_KEY": "\${env:OPENAI_API_KEY}", "B_TOKEN": "your-token-here" } }
  },
}`;
  const fs = scanText(text, { file: '.cursor/mcp.json', client: 'cursor', format: 'json' });
  assert.deepEqual(fs.map((f) => `${f.server} ${f.path.join('.')} ${f.rule} ${f.envName}`), [
    'github env.GITHUB_PERSONAL_ACCESS_TOKEN github-pat GITHUB_PERSONAL_ACCESS_TOKEN',
    'remote url url-credential REMOTE_API_KEY',
    'remote headers.Authorization named-secret REMOTE_TOKEN',
    'cli args.1 named-secret CLI_API_KEY',
  ]);
  assert.deepEqual(fs.map((f) => at(text, f)), [gh, p1, p2, p3]);
  assert.deepEqual(fs.map((f) => f.secret), [gh, p1, p2, p3]);
  assert.equal(fs[0].line, 7);
  assert.equal(text.split('\n')[6].slice(fs[0].column - 1, fs[0].column - 1 + gh.length), gh);
});

test('--flag=value arguments', () => {
  const p = fake.plain();
  const text = JSON.stringify({ mcpServers: { s: { command: 'x', args: [`--token=${p}`, '--port=8080'] } } });
  const [f, ...rest] = scanText(text, { file: '.mcp.json', client: 'claude-code', format: 'json' });
  assert.equal(rest.length, 0);
  assert.equal(at(text, f), p);
  assert.equal(f.envName, 'S_TOKEN');
});

test('only MCP server entries are read, at any depth', () => {
  const p = fake.plain();
  const text = json({
    apiKey: fake.plain(),
    projects: { '/home/me/app': { mcpServers: { db: { env: { DB_PASSWORD: p } } } } },
    'editor.token': fake.plain(),
  });
  const fs = scanText(text, { file: '.claude.json', client: 'claude-code', format: 'json' });
  assert.equal(fs.length, 1);
  assert.equal(fs[0].server, 'db');
  assert.equal(at(text, fs[0]), p);
});

test('VS Code "servers" and Zed "context_servers"', () => {
  const a = fake.slackBot();
  const b = fake.linear();
  const t1 = json({ inputs: [], servers: { slack: { type: 'stdio', command: 'x', env: { SLACK_BOT_TOKEN: a } } } });
  const t2 = json({ theme: 'One', context_servers: { linear: { command: { path: 'x', env: { LINEAR_API_KEY: b } } } } });
  assert.equal(scanText(t1, { file: 'a', client: 'vscode', format: 'json' })[0].rule, 'slack-bot-token');
  assert.equal(scanText(t2, { file: 'b', client: 'zed', format: 'json' })[0].rule, 'linear-api-key');
});

test('escaped JSON strings still get found', () => {
  const p = fake.plain();
  const text = `{"mcpServers":{"s":{"env":{"API_KEY":"${p}\\u0021"}}}}`;
  const [f] = scanText(text, { file: 'x', client: 'cursor', format: 'json' });
  assert.equal(f.secret, p + '!');
  assert.notEqual(f.length, f.secret.length, 'marks the string as not editable in place');
});

test('broken JSON does not throw', () => {
  assert.deepEqual(scanText('{"mcpServers": {', { file: 'x', client: 'cursor', format: 'json' }), []);
  assert.deepEqual(scanText('', { file: 'x', client: 'cursor', format: 'json' }), []);
});

test('TOML (Codex): inline tables and sub-tables, only inside mcp_servers', () => {
  const gh = fake.github();
  const p = fake.plain();
  const q = fake.plain();
  const text = [
    'model = "o3"',
    `OPENAI_API_KEY = "${fake.plain()}"`,
    '[mcp_servers.github]',
    'command = "npx"',
    `env = { GITHUB_TOKEN = "${gh}", "LINEAR_API_KEY" = '${p}' }`,
    '[mcp_servers.db.env]',
    `DB_PASSWORD = "${q}"  # inline comment`,
    '[profiles.x]',
    `API_KEY = "${fake.plain()}"`,
  ].join('\r\n');
  const fs = scanText(text, { file: 'config.toml', client: 'codex', format: 'toml' });
  assert.deepEqual(fs.map((f) => `${f.server} ${f.field} ${f.line}`), ['github GITHUB_TOKEN 5', 'github LINEAR_API_KEY 5', 'db DB_PASSWORD 7']);
  assert.deepEqual(fs.map((f) => at(text, f)), [gh, p, q]);
});

test('YAML (Continue)', () => {
  const k = fake.anthropic();
  const text = `name: tools\nmcpServers:\n  - name: search\n    command: npx\n    env:\n      ANTHROPIC_API_KEY: ${k}\n      OTHER: \${{ secrets.OTHER }}\n`;
  const fs = scanText(text, { file: 'x.yaml', client: 'continue-yaml', format: 'yaml' });
  assert.equal(fs.length, 1);
  assert.equal(fs[0].server, 'search');
  assert.equal(at(text, fs[0]), k);
});

test('findings never serialize the secret', () => {
  const gh = fake.github();
  const fs = scanText(json({ mcpServers: { g: { env: { GITHUB_TOKEN: gh } } } }), { file: 'x', client: 'cursor', format: 'json' });
  assert.equal(fs.length, 1);
  assert.ok(!JSON.stringify(fs).includes(gh));
  assert.ok(!JSON.stringify({ ...fs[0] }).includes(gh));
  assert.ok(!Object.keys(fs[0]).includes('secret'));
});
