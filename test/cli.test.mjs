import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fake, makeRepo, run, git, json } from './helpers.mjs';

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const ignored = (dir, rel) => spawnSync('git', ['check-ignore', '-q', '--', rel], { cwd: dir }).status === 0;

/** A Cursor config with a GitHub token (known format) and a key found by name only. */
function cursorConfig() {
  const gh = fake.github();
  const p = fake.plain();
  const text = `{
  // keep this comment
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${gh}" }
    },
    "search": { "url": "https://search.example.com/mcp", "headers": { "X-API-Key": "${p}" } }
  }
}
`;
  return { gh, p, text };
}

test('scan: a tracked config fails, and says the keys are in history', () => {
  const { gh, text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text }, { commit: ['.cursor/mcp.json'] });
  const r = run([], { cwd: dir });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stdout, /\.cursor\/mcp\.json {2}\(Cursor, tracked by git\)/);
  assert.match(r.stdout, /7:\d+ {2}github {2}env\.GITHUB_PERSONAL_ACCESS_TOKEN {2}GitHub personal access token {2}ghp_\*{8} \(40 chars\)/);
  assert.match(r.stdout, /headers\.X-API-Key .*\[by name\]/);
  assert.match(r.stdout, /2 secret\(s\) in 1 of 1 MCP config file\(s\)/);
  assert.match(r.stdout, /Rotate them/);
  assert.ok(!r.out.includes(gh));
});

test('scan: an untracked file that git would pick up also fails', () => {
  const { text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text });
  const r = run(['scan'], { cwd: dir });
  assert.equal(r.code, 1, r.out);
  assert.match(r.stdout, /not ignored by git/);
});

test('scan: an ignored file is reported but passes, unless --strict', () => {
  const { text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text, '.gitignore': '.cursor/\n' }, { commit: ['.gitignore'] });
  const r = run([], { cwd: dir });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /ignored by git/);
  assert.equal(run(['--strict'], { cwd: dir }).code, 1);
});

test('scan: no findings passes; placeholders are fine', () => {
  const dir = makeRepo({
    '.mcp.json': json({ mcpServers: { g: { command: 'npx', env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' } } } }),
    'sub/.vscode/mcp.json': json({ servers: { g: { env: { GITHUB_TOKEN: '${input:gh}' } } } }),
    'node_modules/x/.mcp.json': json({ mcpServers: { g: { env: { GITHUB_TOKEN: fake.github() } } } }),
  }, { commit: ['.mcp.json', 'sub/.vscode/mcp.json'] });
  const r = run([], { cwd: dir });
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /0 secret\(s\) in 0 of 2 MCP config file\(s\)/);
});

test('scan --format json and github', () => {
  const { gh, p, text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text }, { commit: ['.cursor/mcp.json'] });
  const j = run(['--format', 'json'], { cwd: dir });
  assert.equal(j.code, 1);
  const data = JSON.parse(j.stdout);
  assert.equal(data.files[0].status, 'tracked');
  assert.equal(data.files[0].findings.length, 2);
  assert.equal(data.files[0].findings[0].rule, 'github-pat');
  const g = run(['--format=github'], { cwd: dir });
  assert.equal(g.code, 1);
  assert.match(g.stdout, /^::error file=\.cursor\/mcp\.json,line=7,col=\d+,title=Plaintext secret in MCP config::GitHub personal access token in env\.GITHUB_PERSONAL_ACCESS_TOKEN of MCP server "github"/m);
  for (const r of [j, g]) assert.ok(!r.out.includes(gh) && !r.out.includes(p));
  assert.match(g.stdout, /rotate it: it is in git history/);

  const dir2 = makeRepo({ '.cursor/mcp.json': text, '.gitignore': '.cursor/\n' });
  const w = run(['--format', 'github'], { cwd: dir2 });
  assert.equal(w.code, 0);
  assert.match(w.stdout, /^::warning .*before it is committed\.$/m);
  assert.doesNotMatch(w.stdout, /git history/);
  assert.match(run(['--format', 'github', '--strict'], { cwd: dir2 }).stdout, /^::error /m);
});

test('scan --user reads home-folder configs and never writes them', () => {
  const home = fs.mkdtempSync(path.join(path.dirname(makeRepo({})), 'home-'));
  const gh = fake.github();
  const file = path.join(home, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = json({ mcpServers: { g: { env: { GITHUB_TOKEN: gh } } } });
  fs.writeFileSync(file, text);
  const cwd = makeRepo({});
  const r = run(['--user'], { cwd, home });
  assert.equal(r.code, 0, 'outside git, so not a failure without --strict');
  assert.match(r.stdout, /mcp\.json {2}\(Cursor, not in a git repo\)/);
  assert.ok(!r.out.includes(gh));
  const f = run(['fix', '--write'], { cwd, home });
  assert.match(f.stdout, /Nothing to fix/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);

  // Named on the command line, or found by scanning the home folder itself: still never rewritten.
  for (const [args, cwdHere] of [[['fix', '--write', file], cwd], [['fix', '--write'], home]]) {
    const g = run(args, { cwd: cwdHere, home });
    assert.equal(g.code, 1, g.out);
    assert.match(g.stdout, /user-level config files, which fix does not rewrite/);
    assert.ok(!g.out.includes(gh));
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('fix never splits a key that is longer than its pattern', () => {
  const long = fake.github() + 'Zz9';
  const text = json({ mcpServers: { g: { command: 'npx', env: { GITHUB_TOKEN: long } } } });
  const dir = makeRepo({ '.cursor/mcp.json': text, '.gitignore': '.env\n' });
  const r = run(['fix', '--write'], { cwd: dir });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(read(dir, '.cursor/mcp.json')).mcpServers.g.env.GITHUB_TOKEN, '${env:GITHUB_TOKEN}');
  assert.equal(read(dir, '.env'), `GITHUB_TOKEN=${long}\n`);
});

test('fix without --write changes nothing', () => {
  const { gh, text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text }, { commit: ['.cursor/mcp.json'] });
  const r = run(['fix'], { cwd: dir });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /Planned changes/);
  assert.match(r.stdout, /->  \$\{env:GITHUB_PERSONAL_ACCESS_TOKEN\}/);
  assert.match(r.stdout, /->  \$\{env:SEARCH_X_API_KEY\}/);
  assert.match(r.stdout, /\.gitignore: add \.env/);
  assert.ok(!r.out.includes(gh));
  assert.equal(read(dir, '.cursor/mcp.json'), text);
  assert.equal(fs.existsSync(path.join(dir, '.env')), false);
  assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false);
});

test('fix --write (Cursor): references in the config, values in an ignored .env', () => {
  const { gh, p, text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text }, { commit: ['.cursor/mcp.json'] });
  const r = run(['fix', '--write'], { cwd: dir });
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(gh) && !r.out.includes(p));
  assert.match(r.stdout, /rotate them/);

  const after = read(dir, '.cursor/mcp.json');
  assert.equal(after, text.replace(gh, '${env:GITHUB_PERSONAL_ACCESS_TOKEN}').replace(p, '${env:SEARCH_X_API_KEY}'), 'only the secrets change');
  assert.equal(read(dir, '.env'), `GITHUB_PERSONAL_ACCESS_TOKEN=${gh}\nSEARCH_X_API_KEY=${p}\n`);
  assert.equal(read(dir, '.env.example'), 'GITHUB_PERSONAL_ACCESS_TOKEN=\nSEARCH_X_API_KEY=\n');
  assert.ok(ignored(dir, '.env'));
  assert.ok(!ignored(dir, '.env.example'));

  const again = run([], { cwd: dir });
  assert.equal(again.code, 0, again.out);
  assert.equal(run(['fix', '--write'], { cwd: dir }).stdout.trim(), 'No secrets found in project MCP config files. Nothing to fix.');
});

test('fix --write (VS Code): ${input:} prompts with password inputs', () => {
  const a = fake.slackBot();
  const b = fake.plain();
  const text = json({ servers: { slack: { type: 'stdio', command: 'npx', env: { SLACK_BOT_TOKEN: a, SLACK_TEAM_ID: 'T0123' } }, api: { type: 'http', url: 'https://x.example.com', headers: { Authorization: `Bearer ${b}` } } } });
  const dir = makeRepo({ '.vscode/mcp.json': text, '.gitignore': '.env\n' }, { commit: ['.gitignore'] });
  const r = run(['fix', '--write'], { cwd: dir });
  assert.equal(r.code, 0, r.out);
  const cfg = JSON.parse(read(dir, '.vscode/mcp.json'));
  assert.equal(cfg.servers.slack.env.SLACK_BOT_TOKEN, '${input:slack-bot-token}');
  assert.equal(cfg.servers.slack.env.SLACK_TEAM_ID, 'T0123');
  assert.equal(cfg.servers.api.headers.Authorization, 'Bearer ${input:api-token}');
  assert.deepEqual(cfg.inputs, [
    { type: 'promptString', id: 'slack-bot-token', description: 'SLACK_BOT_TOKEN for the slack MCP server', password: true },
    { type: 'promptString', id: 'api-token', description: 'API_TOKEN for the api MCP server', password: true },
  ]);
  assert.equal(read(dir, '.gitignore'), '.env\n', 'already ignored: .gitignore untouched');
  assert.match(read(dir, '.env'), new RegExp(`^SLACK_BOT_TOKEN=${a}\nAPI_TOKEN=${b}\n$`));
  assert.match(r.stdout, /VS Code asks for each value/);
});

test('fix --write (Claude Code): ${VAR}; same secret shares one name, different secrets get distinct names', () => {
  const k1 = fake.plain();
  const k2 = fake.plain();
  const text = json({ mcpServers: {
    a: { command: 'x', env: { API_KEY: k1 } },
    b: { command: 'x', env: { API_KEY: k2 } },
    c: { command: 'x', args: ['--api-key', k1] },
  } });
  const dir = makeRepo({ '.mcp.json': text, '.env': 'API_KEY_B=existing\n', '.gitignore': '.env\n' }, { commit: ['.gitignore'] });
  const r = run(['fix', '--write'], { cwd: dir });
  assert.equal(r.code, 0, r.out);
  const cfg = JSON.parse(read(dir, '.mcp.json'));
  assert.equal(cfg.mcpServers.a.env.API_KEY, '${API_KEY}');
  assert.equal(cfg.mcpServers.b.env.API_KEY, '${API_KEY_2}', 'API_KEY_B is already taken in .env');
  assert.deepEqual(cfg.mcpServers.c.args, ['--api-key', '${API_KEY}']);
  assert.equal(read(dir, '.env'), `API_KEY_B=existing\nAPI_KEY=${k1}\nAPI_KEY_2=${k2}\n`);
});

test('fix: fields a client does not document are left alone and reported', () => {
  const k = fake.plain();
  const e = fake.plain();
  const text = json({ mcpServers: { s: { httpUrl: 'https://x.example.com', headers: { Authorization: `Bearer ${k}` }, env: { API_TOKEN: e } } } });
  const dir = makeRepo({ '.gemini/settings.json': text, '.gitignore': '.env\n' });
  const r = run(['fix', '--write'], { cwd: dir });
  assert.equal(r.code, 1, 'something is left to do by hand');
  assert.match(r.stdout, /headers\.Authorization: Gemini CLI documents references only in env/);
  const cfg = JSON.parse(read(dir, '.gemini/settings.json'));
  assert.equal(cfg.mcpServers.s.env.API_TOKEN, '${API_TOKEN}');
  assert.equal(cfg.mcpServers.s.headers.Authorization, `Bearer ${k}`);
});

test('fix: clients with no reference syntax are never rewritten', () => {
  const gh = fake.github();
  const text = json({ mcpServers: { g: { command: 'npx', env: { GITHUB_TOKEN: gh } } } });
  const dir = makeRepo({ 'claude_desktop_config.json': text, '.roo/mcp.json': text });
  const r = run(['fix', '--write'], { cwd: dir });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /Claude Desktop's docs describe no way/);
  assert.match(r.stdout, /Roo Code documents \$\{env:NAME\} only in args/);
  assert.doesNotMatch(r.stdout, /Changes:|Done\./, 'nothing was changed, so it must not say so');
  assert.equal(read(dir, 'claude_desktop_config.json'), text);
  assert.equal(fs.existsSync(path.join(dir, '.env')), false, 'nothing to save');
});

test('fix: refuses to put secrets in a tracked .env, and changes nothing', () => {
  const { text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text, '.env': 'A=1\n' }, { commit: ['.env'] });
  const r = run(['fix', '--write'], { cwd: dir });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /is tracked by git/);
  assert.equal(read(dir, '.cursor/mcp.json'), text);
  assert.equal(read(dir, '.env'), 'A=1\n');
});

test('fix --dotenv outside the repo, and --no-dotenv', () => {
  const { gh, text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text });
  const outside = path.join(makeRepo({}, { git: false }), 'secrets.env');
  const r = run(['fix', '--write', '--dotenv', outside], { cwd: dir });
  assert.equal(r.code, 0, r.out);
  assert.match(fs.readFileSync(outside, 'utf8'), new RegExp(`GITHUB_PERSONAL_ACCESS_TOKEN=${gh}`));
  assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false);

  const dir2 = makeRepo({ '.cursor/mcp.json': cursorConfig().text });
  const r2 = run(['fix', '--write', '--no-dotenv'], { cwd: dir2 });
  assert.equal(r2.code, 0, r2.out);
  assert.equal(fs.existsSync(path.join(dir2, '.env')), false);
  assert.match(read(dir2, '.cursor/mcp.json'), /\$\{env:GITHUB_PERSONAL_ACCESS_TOKEN\}/);
});

test('no output of any command contains a secret', () => {
  const values = [fake.github(), fake.openai(), fake.anthropic(), fake.aws(), fake.plain(), fake.plain()];
  const text = json({ mcpServers: {
    a: { env: { GITHUB_TOKEN: values[0], OPENAI_API_KEY: values[1], ANTHROPIC_API_KEY: values[2], AWS_ACCESS_KEY_ID: values[3] } },
    b: { url: `https://u:${values[4]}@db.example.com/x`, args: [`--token=${values[5]}`] },
  } });
  const files = { '.cursor/mcp.json': text, 'claude_desktop_config.json': text, '.mcp.json': text };
  for (const args of [[], ['--format', 'json'], ['--format', 'github'], ['--strict'], ['fix'], ['fix', '--write']]) {
    const dir = makeRepo(files, { commit: Object.keys(files) });
    const r = run(args, { cwd: dir });
    for (const v of values) assert.ok(!r.out.includes(v), `${args.join(' ')} printed a secret`);
  }
});

test('usage errors exit 2', () => {
  const dir = makeRepo({});
  assert.equal(run(['--nope'], { cwd: dir }).code, 2);
  assert.equal(run(['--format', 'xml'], { cwd: dir }).code, 2);
  assert.equal(run(['scan', '--write'], { cwd: dir }).code, 2);
  assert.equal(run(['fix', '--dotenv'], { cwd: dir }).code, 2);
  const h = run(['--help'], { cwd: dir });
  assert.equal(h.code, 0);
  assert.match(h.stdout, /Usage:/);
});

test('a path that does not exist is reported', () => {
  const dir = makeRepo({});
  const r = run(['nope.json'], { cwd: dir });
  assert.match(r.stdout, /nope\.json: not found/);
});

test('git is optional: a folder outside any repo still scans', () => {
  const { text } = cursorConfig();
  const dir = makeRepo({ '.cursor/mcp.json': text }, { git: false });
  const r = run([], { cwd: dir });
  assert.match(r.stdout, /not in a git repo/);
});

void git;
