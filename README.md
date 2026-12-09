# mcp-secret-fix

[![CI](https://github.com/anikolaidis01/mcp-secret-fix/actions/workflows/ci.yml/badge.svg)](https://github.com/anikolaidis01/mcp-secret-fix/actions/workflows/ci.yml)

Find API keys pasted into MCP config files, and move them out using each client's own
reference syntax: `${env:NAME}` for Cursor, `${NAME}` for Claude Code and Gemini CLI,
and a password prompt (`${input:id}`) for VS Code.

```console
$ npx -y github:anikolaidis01/mcp-secret-fix

.cursor/mcp.json  (Cursor, tracked by git)
  7:42  github  env.GITHUB_PERSONAL_ACCESS_TOKEN  GitHub personal access token  ghp_******** (40 chars)
  10:85  search  headers.X-API-Key  literal value for X-API-Key  ******** (32 chars)  [by name]

2 secret(s) in 1 of 1 MCP config file(s) scanned.
1 file(s) with secrets are tracked by git: those keys are in your history. Rotate them.
Run "mcp-secret-fix fix" to see how they would be moved out.
```

## The problem

Most MCP server READMEs tell you to put your key straight into the config:

```json
{ "mcpServers": { "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
  "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<paste your token here>" } } } }
```

Project-level files such as `.cursor/mcp.json`, `.vscode/mcp.json` and `.mcp.json` sit in the
repository and are meant to be shared with the team, so the key gets committed with them.
The clients already have a way to avoid this, but each uses a different syntax and few people know it.

## What it does

- **`scan`** (the default) searches a folder for the MCP config files of 11 clients and reports
  literal secrets in their server entries: in `env`, `headers`, `args` (`--api-key X`, `--token=X`)
  and URLs (`?api_key=X`, `user:password@host`). It tells you whether git tracks each file,
  would pick it up with `git add .`, or ignores it. Values are never printed, only their kind and length.
- **`fix`** rewrites those values to the client's documented reference syntax, saves them to a
  `.env` file (adding it to `.gitignore` when needed), and lists the names in `.env.example`.
  It only shows the plan unless you pass `--write`, and it changes nothing but the secret itself,
  so comments and formatting stay as they are.
- **A GitHub Action** fails the build with an annotation on the line of each secret.

## Install

You don't need an npm account. Run it straight from GitHub:

```sh
npx -y github:anikolaidis01/mcp-secret-fix            # scan the current folder
npx -y github:anikolaidis01/mcp-secret-fix fix        # show what fix would change
npx -y github:anikolaidis01/mcp-secret-fix fix --write
```

`npx` from GitHub installs on every cold run, which takes around 15 seconds. If you use it often,
install it once: `npm i -g github:anikolaidis01/mcp-secret-fix`, then run `mcp-secret-fix`.

Requires Node.js 20 or later and, for the git checks, `git` on the `PATH`.

## Usage

```text
mcp-secret-fix [scan] [paths...] [--user] [--format text|json|github] [--strict]
mcp-secret-fix fix [paths...] [--write] [--dotenv <path> | --no-dotenv]
```

| Option | |
|---|---|
| `--user` | Also scan the config files in your home and app-data folders (Claude Desktop, `~/.claude.json`, `~/.cursor/mcp.json` and others). They are reported, never rewritten. |
| `--format` | `text`, `json` (for scripts; the JSON never contains the values) or `github` (workflow annotations). |
| `--strict` | Exit 1 for any finding. Without it, only findings in files git tracks or would pick up fail. |
| `--write` | Apply the fix. Without it, `fix` only prints the plan. |
| `--dotenv <path>` | Save the values somewhere other than `<project>/.env`, for example outside the repo. |
| `--no-dotenv` | Don't save the values; you will provide the variables yourself. |

Exit codes: `0` nothing to fix, `1` findings (or `fix` left something to do by hand), `2` usage error.

### What `fix` does to a Cursor config

```diff
-      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_****************************************" }
+      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${env:GITHUB_PERSONAL_ACCESS_TOKEN}" }
```

The value goes to `.env`, `.env` goes into `.gitignore`, and `.env.example` gets
`GITHUB_PERSONAL_ACCESS_TOKEN=` so teammates know what to set. Two servers with the same
variable name and different values get different names; the same value used twice shares one.

For VS Code it writes `${input:github-personal-access-token}` and adds an entry to `inputs`
with `"password": true`. VS Code then asks for the value once and keeps it in its secret storage,
so nobody needs to set an environment variable.

Cursor, Claude Code and Gemini CLI read `${…}` references from their own environment. Load
`.env` in the shell that starts them (for example with [direnv](https://direnv.net/), or
`set -a; . ./.env; set +a`), or set the variables any other way you like.

**Removing a key from the file does not remove it from git history.** If the file was ever
committed, rotate the key.

## Clients

| Client | Files found | `fix` writes | Fields `fix` rewrites |
|---|---|---|---|
| Cursor | `.cursor/mcp.json` | `${env:NAME}` | env, headers, args, url |
| VS Code | `.vscode/mcp.json` | `${input:id}` + `inputs` entry | env, headers |
| Claude Code | `.mcp.json` | `${NAME}` | env, headers, args, url |
| Gemini CLI | `.gemini/settings.json` | `${NAME}` | env |
| Codex CLI | `.codex/config.toml` | scan only | |
| Windsurf / Devin | `.devin/mcp_config.json`, `mcp_config.json` | scan only | |
| Roo Code | `.roo/mcp.json` | scan only | |
| Zed | `.zed/settings.json` (`context_servers`) | scan only | |
| Continue | `.continue/mcpServers/*.json`, `*.yaml` | scan only | |
| Cline | `cline_mcp_settings.json` | scan only | |
| Claude Desktop | `claude_desktop_config.json` | scan only | |

`fix` only writes a reference where the client's documentation describes one, in the fields
it describes it for, because writing a reference the client doesn't support would break the server.
Every other finding is listed under "Not changed (edit by hand)", with the reason.
There are two kinds:
- **Clients whose docs describe no reference syntax:** Claude Desktop, Cline and Zed.
- **Clients that have one but aren't covered by `fix` yet:**
  - Windsurf / Devin, which uses `${env:NAME}`;
  - Roo Code, which documents it only for `args`;
  - Continue, which uses `${{ secrets.NAME }}`;
  - Codex (see below).
Sources (checked December 2026):
[VS Code](https://code.visualstudio.com/docs/copilot/reference/mcp-configuration),
[Cursor](https://cursor.com/docs/context/mcp),
[Claude Code](https://code.claude.com/docs/en/mcp),
[Gemini CLI](https://geminicli.com/docs/tools/mcp-server/),
[Codex](https://learn.chatgpt.com/docs/extend/mcp?surface=cli),
[Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers).

A few notes from those docs and from users:

- **Codex** has its own mechanisms instead of `${…}` references: `env_vars`,
  `bearer_token_env_var` and `env_http_headers`. Move keys there by hand.
- **Claude Code** leaves an unset `${NAME}` as literal text and warns about it.
- **Cursor:** one user has reported that `${env:NAME}` did not resolve when the name ended in `_TOKEN` or `_KEY`
  ([forum thread](https://forum.cursor.com/t/env-name-in-mcp-json-is-not-resolved-when-name-ends-in-token-or-key/179948)).
  I have not been able to confirm this. If a server stops authenticating after `fix`, that thread is the first place to look.

## How detection works

Two kinds of finding:

1. **Known key formats (high confidence).** These are adapted from the [gitleaks](https://github.com/gitleaks/gitleaks)
   default rules: Anthropic, OpenAI, GitHub (classic, fine-grained, OAuth, app), GitLab, Slack, AWS
   access key IDs, Google API keys, Stripe, Hugging Face, npm, Linear, Notion, Perplexity, SendGrid,
   DigitalOcean, Shopify, Postman and Sentry.
2. **Secrets found by name (medium, shown as `[by name]`).** This catches the many keys that have
   no recognisable prefix. A value counts when:
   - its key, header, flag or query parameter ends in `KEY`, `TOKEN`, `SECRET`, `PASSWORD`,
     `AUTHORIZATION` or similar;
   - and the value is long and random enough.

   `MAX_TOKENS`, `KEY_FILE`, `TOKEN_URL`, `AUTHOR`, paths, URLs, numbers and booleans don't count.

References and placeholders never count: `${…}`, `$NAME`, `%NAME%`, `{{ … }}`, `<…>`,
`your-api-key-here`, `xxxx`, `changeme` and similar.

Only server entries are read (`mcpServers`, `servers`, `context_servers`, `mcp_servers`, at any
depth, so `~/.claude.json` project entries are covered). The rest of a settings file is ignored.

## What it does not do

- **Rewrite history.** Rotate any key that was committed. For cleaning history, see `git filter-repo`.
- **Replace a general secret scanner.** [gitleaks](https://github.com/gitleaks/gitleaks),
  [TruffleHog](https://github.com/trufflesecurity/trufflehog) and GitHub push protection already
  catch keys with known prefixes in any file, and you should keep using them. What this adds is
  the MCP part:
  - keys without a prefix, recognised by where they sit in a server entry;
  - user-level configs that never reach git;
  - the per-client rewrite.
- **Rewrite user-level files.** Files in your home and app-data folders are only reported, even
  when you name them on the command line. The apps write those files themselves
  (`~/.claude.json` changes constantly), so editing them from outside is risky.
- **Rewrite TOML or YAML.** Codex and Continue files are scanned but not changed.

## GitHub Action

```yaml
name: MCP secrets
on: [push, pull_request]
permissions:
  contents: read
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: anikolaidis01/mcp-secret-fix@v0.1.0
        # with:
        #   path: .          # folder or file to scan
        #   strict: "false"  # "true" also fails on git-ignored files
```

Each finding becomes an error annotation on its line in the pull request.

## Related projects

- [omlahore/mcp-secrets](https://github.com/omlahore/mcp-secrets) moves keys into the OS keychain
  and starts servers through a wrapper that reads them back. Use it if you want keys
  off the disk entirely.
- [vanhai1231/mcp-secrets](https://github.com/vanhai1231/mcp-secrets) scans a wider set of agent
  files (`AGENTS.md`, `.env`, risky server commands) and outputs SARIF. It reports but does not
  rewrite.

mcp-secret-fix sits between them. It rewrites configs, but only into the syntax each client
already supports, so nothing extra runs when a server starts.

## Development

```sh
npm ci
npm run typecheck
npm test
```

The tests generate fake keys at run time into temporary git repos, so the repository itself
contains nothing that looks like a credential. CI runs on Linux and Windows with Node 22 and 24,
plus a Node 20 smoke test and a check of the Action itself. macOS runs weekly on Intel runners.

## License

MIT
