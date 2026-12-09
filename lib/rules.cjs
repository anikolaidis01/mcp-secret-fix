// @ts-check
'use strict';

/**
 * Key formats with a fixed, documented prefix. Each regex is adapted from the
 * gitleaks default rule set (config/gitleaks.toml) with the same id, so a match
 * here means the value has the shape of a real credential from that vendor.
 * @type {{ id: string, name: string, re: RegExp }[]}
 */
const PATTERNS = [
  { id: 'anthropic-api-key', name: 'Anthropic API key', re: /sk-ant-(?:api|admin)\d\d-[A-Za-z0-9_-]{80,}/ },
  { id: 'openai-api-key', name: 'OpenAI API key', re: /sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20})T3BlbkFJ[A-Za-z0-9_-]{20,}/ },
  { id: 'github-pat', name: 'GitHub personal access token', re: /ghp_[0-9A-Za-z]{36}/ },
  { id: 'github-fine-grained-pat', name: 'GitHub fine-grained token', re: /github_pat_\w{82}/ },
  { id: 'github-oauth', name: 'GitHub OAuth token', re: /gho_[0-9A-Za-z]{36}/ },
  { id: 'github-app-token', name: 'GitHub app token', re: /gh[us]_[0-9A-Za-z]{36}/ },
  { id: 'gitlab-pat', name: 'GitLab personal access token', re: /glpat-[\w-]{20}/ },
  { id: 'slack-bot-token', name: 'Slack bot token', re: /xoxb-\d{10,13}-\d{10,13}[A-Za-z0-9-]*/ },
  { id: 'slack-user-token', name: 'Slack user token', re: /xox[pe](?:-\d{10,13}){3}-[A-Za-z0-9-]{28,34}/ },
  { id: 'aws-access-token', name: 'AWS access key id', re: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/ },
  { id: 'gcp-api-key', name: 'Google API key', re: /AIza[\w-]{35}/ },
  { id: 'stripe-access-token', name: 'Stripe secret key', re: /\b(?:sk|rk)_(?:test|live|prod)_[A-Za-z0-9]{10,99}/ },
  { id: 'huggingface-access-token', name: 'Hugging Face token', re: /\bhf_[A-Za-z]{34}\b/ },
  { id: 'npm-access-token', name: 'npm access token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: 'linear-api-key', name: 'Linear API key', re: /lin_api_[A-Za-z0-9]{40}/ },
  { id: 'notion-api-token', name: 'Notion integration token', re: /\bntn_\d{11}[A-Za-z0-9]{35}\b/ },
  { id: 'perplexity-api-key', name: 'Perplexity API key', re: /\bpplx-[A-Za-z0-9]{48}\b/ },
  { id: 'sendgrid-api-token', name: 'SendGrid API key', re: /\bSG\.[A-Za-z0-9=_.-]{66}\b/ },
  { id: 'digitalocean-pat', name: 'DigitalOcean token', re: /\bdop_v1_[a-f0-9]{64}\b/ },
  { id: 'shopify-access-token', name: 'Shopify access token', re: /shpat_[a-fA-F0-9]{32}/ },
  { id: 'postman-api-token', name: 'Postman API key', re: /\bPMAK-[A-Fa-f0-9]{24}-[A-Fa-f0-9]{34}\b/ },
  { id: 'sentry-user-token', name: 'Sentry user token', re: /\bsntryu_[a-f0-9]{64}\b/ },
];

/** Last name segments that mark a secret. Matched on whole segments only. */
const SECRET_TAILS = new Set([
  'KEY', 'APIKEY', 'TOKEN', 'SECRET', 'PASSWORD', 'PASSWD', 'PWD', 'PASS', 'PAT',
  'CREDENTIAL', 'CREDENTIALS', 'AUTHORIZATION', 'COOKIE', 'BEARER', 'PASSPHRASE',
]);

/** Segments that, as the last one, mean "not the secret itself" even after a secret word. */
const NOT_SECRET_TAILS = new Set(['FILE', 'PATH', 'DIR', 'URL', 'URI', 'ID', 'NAME', 'TYPE', 'HEADER', 'ENV', 'VAR', 'COMMAND', 'CMD', 'HELPER']);

/**
 * Split a name like `GITHUB_PERSONAL_ACCESS_TOKEN`, `apiKey` or `x-api-key` into upper-case segments.
 * @param {string} name
 */
function segments(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((s) => s.toUpperCase());
}

/**
 * True when a key name says its value is a secret: `OPENAI_API_KEY`, `apiKey`,
 * `Authorization`, `DB_PASSWORD`. Not `MAX_TOKENS`, `KEY_FILE`, `AUTHOR` or `PASSTHROUGH`.
 * @param {string} name
 */
function nameLooksSecret(name) {
  const segs = segments(name);
  if (segs.length === 0) return false;
  const last = segs[segs.length - 1];
  if (NOT_SECRET_TAILS.has(last)) return false;
  return SECRET_TAILS.has(last);
}

const PLACEHOLDER_WORDS = /your[-_ ]?|x{4,}|placeholder|changeme|change[-_ ]me|replace|example|insert|dummy|redacted|<[^>]*>|\.\.\.|\*{3,}|todo/i;

/**
 * True for values that are clearly not a real secret: references (`${env:X}`, `$X`,
 * `%X%`, `{{x}}`), templates, and filler such as `your-api-key-here`.
 * @param {string} value
 */
function isPlaceholder(value) {
  const v = value.trim();
  if (v === '') return true;
  if (/\$\{[^}]*\}|^\$[A-Za-z_][A-Za-z0-9_]*$|%[A-Za-z_][A-Za-z0-9_]*%|\{\{[^}]*\}\}/.test(v)) return true;
  if (PLACEHOLDER_WORDS.test(v)) return true;
  if (/^(.)\1+$/.test(v)) return true;
  return false;
}

/** @param {string} s */
function entropy(s) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const ch of s) counts[ch] = (counts[ch] || 0) + 1;
  let h = 0;
  for (const c of Object.values(counts)) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * True when a value under a secret-looking name could be a real secret: long
 * enough, varied enough, not a path, URL, number, boolean or placeholder.
 * @param {string} value
 */
function valueLooksSecret(value) {
  let v = value.trim();
  const bearer = /^(?:bearer|token|basic)\s+(.+)$/i.exec(v);
  if (bearer) v = bearer[1];
  if (v.length < 8 || /\s/.test(v)) return false;
  if (isPlaceholder(v)) return false;
  if (/^(true|false|null|none|yes|no)$/i.test(v)) return false;
  if (/^[0-9.]+$/.test(v)) return false;
  if (/^(?:[a-z]+:\/\/|\/|\.\.?[\\/]|~[\\/]|[A-Za-z]:[\\/])/i.test(v)) return false;
  return entropy(v) >= 3;
}

/**
 * First known key format in a value, if any.
 * @param {string} value
 */
function matchPattern(value) {
  for (const p of PATTERNS) {
    const m = p.re.exec(value);
    if (!m) continue;
    // Take the whole token, not just the part the pattern describes: a longer key
    // must never be split into a saved half and a half left in the config.
    const tail = /^[\w.-]*/.exec(value.slice(m.index + m[0].length))?.[0] ?? '';
    const text = (m[0] + tail).replace(/\.+$/, '');
    if (!isPlaceholder(text)) return { rule: p, index: m.index, text };
  }
  return null;
}

/**
 * A safe way to show a secret: the vendor prefix for known formats, never more
 * than 4 characters, and the length.
 * @param {string} secret
 * @param {boolean} known
 */
function redact(secret, known) {
  const shown = known ? (/^[A-Za-z]+[-_]/.exec(secret)?.[0] ?? '').slice(0, 4) : '';
  return `${shown}${'*'.repeat(8)} (${secret.length} chars)`;
}

module.exports = { PATTERNS, nameLooksSecret, isPlaceholder, valueLooksSecret, matchPattern, redact, segments, entropy };
