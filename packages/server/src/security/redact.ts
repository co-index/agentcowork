/**
 * Masks well-known secret formats before anything is stored (design 10.1).
 * Deliberately conservative: only patterns with a low false-positive rate.
 */

interface Rule {
  kind: string;
  pattern: RegExp;
  /** Replacement; defaults to a marker naming the kind. */
  replace?: (match: string, ...groups: string[]) => string;
}

const marker = (kind: string) => `[REDACTED:${kind}]`;

/** Key names whose values are secrets: password, api_key, client_secret, access_token, … */
const SECRET_KEY = String.raw`[\w.-]*(?:pass(?:word|wd)?(?!key)|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|token|credential)s?[\w.-]*`;

/** Words that follow "password:" in code (type annotations, literals), not secrets. */
const CODE_WORDS = new Set([
  'string',
  'number',
  'boolean',
  'any',
  'unknown',
  'null',
  'undefined',
  'true',
  'false',
  'str',
  'int',
  'bool',
  'none',
  'nil',
  'required',
  'optional',
  'await',
  'new',
  'this',
  // Words that describe how a field is shown or stored, as in a test step or a field table.
  'hidden',
  'masked',
  'encrypted',
  'hashed',
  'empty',
  'redacted',
  'omitted',
]);

/**
 * Keys that name a property of a secret rather than hold one: token_kind, token_type,
 * credential_id, password_policy, X-Feature-Supported, … Their values are API terms that
 * rooms agree on (an enum, a flag, a header name), and masking them garbles the agreement.
 * "_key" is not here: api_key and private_key hold secrets.
 */
const DESCRIBES_SECRET =
  /[_.-](?:kinds?|types?|names?|ids?|modes?|status|enabled|supported|required|policy|fields?|headers?|params?|url|uri|endpoint|version|format|scheme|scopes?|len(?:gth)?|ttl|expires?(?:[_.-](?:at|in))?|count|source|channel|method)$/i;

/** The key a secret_value match is attached to, without quotes and separator. */
const keyOf = (prefix: string) => /([\w.-]+)["']?\s*[:=]\s*["']?$/.exec(prefix)?.[1] ?? '';

/** A file path such as src/forms/Reset.tsx or ./config/app.yml: never a credential itself. */
const PATH_LIKE = /^(?:(?:~|\.{1,2})?\/)?[\w@.-]+(?:\/[\w@.-]+)+$|^(?:~|\.{1,2})?\/[\w@./-]+$/;
const looksLikePath = (v: string) =>
  !/[+=]/.test(v) &&
  PATH_LIKE.test(v) &&
  (/\.[A-Za-z]{1,6}$/.test(v) || /^(?:~|\.{0,2})\//.test(v));

/** Mixed letters with digits or symbols and long enough to be a credential, not a prose word. */
const looksLikeSecret = (v: string) =>
  v.length >= 8 && /[A-Za-z]/.test(v) && /[^A-Za-z]/.test(v) && !/^[A-Za-z]+-[A-Za-z-]+$/.test(v);

/** Keeps the key, masks the value; leaves code-looking values and placeholders alone. */
const maskValue =
  (kind: string) =>
  (match: string, prefix: string, value: string): string => {
    const v = value.toLowerCase();
    if (CODE_WORDS.has(v) || /[(){}]|^\$|^\[REDACTED/.test(value)) return match;
    // Placeholders in API docs: "<id_token>", "...", "xxx".
    if (/^<.*>$|\.\.\.|…|^x{3,}$|^\*{3,}$/i.test(value)) return match;
    // Secrets are ASCII; a value running into prose ("true（插件…") is text, not a credential.
    if (/[^\x21-\x7e]/.test(value)) return match;
    if (DESCRIBES_SECRET.test(keyOf(prefix))) return match;
    return `${prefix}${marker(kind)}`;
  };

const RULES: Rule[] = [
  {
    kind: 'private_key',
    pattern:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,
  },
  { kind: 'aws_access_key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'aliyun_access_key', pattern: /\bLTAI[0-9A-Za-z]{12,24}\b/g },
  { kind: 'tencent_secret_id', pattern: /\bAKID[0-9A-Za-z]{13,40}\b/g },
  {
    kind: 'aws_secret_key',
    pattern: /(aws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}/gi,
    replace: (_m, prefix) => `${prefix}${marker('aws_secret_key')}`,
  },
  { kind: 'gitlab_token', pattern: /\bgl(?:pat|dt|rt|cbt|ptt|ft|imt|agent)-[0-9A-Za-z_-]{20,}/g },
  {
    kind: 'github_token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/g,
  },
  { kind: 'slack_token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: 'api_key', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/g },
  {
    kind: 'agentcowork_token',
    pattern: /\bacw_(?:host|pat|guard|ticket|reclaim|approval)_[a-z0-9]{16,}/g,
  },
  {
    kind: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    // Greedy up to the last "@" of the URL, so passwords containing "@" or "/" are covered.
    kind: 'url_credentials',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s"'<>]{3,}(@)(?=[^\s@"'<>]+)/gi,
    replace: (_m, prefix, at) => `${prefix}${marker('password')}${at}`,
  },
  {
    kind: 'auth_header',
    pattern:
      /(\bAuthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic|Token)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: (_m, prefix) => `${prefix}${marker('auth_header')}`,
  },
  {
    kind: 'cookie',
    pattern: /(\b(?:Set-)?Cookie["']?\s*:\s*["']?)[^\r\n"']{8,}/gi,
    replace: (_m, prefix) => `${prefix}${marker('cookie')}`,
  },
  {
    // "password": "x", password = 'x', api_key: "x" (quoted values, any key style).
    kind: 'secret_value',
    pattern: new RegExp(
      String.raw`(["']?\b${SECRET_KEY}["']?\s*[:=]\s*["'])([^\s"']{4,})(?=["'])`,
      'gi',
    ),
    replace: maskValue('secret_value'),
  },
  {
    // .env / YAML / query strings: DB_PASSWORD=x, password: x, ?token=x
    kind: 'secret_value',
    // "=" without spaces (env, query) or YAML "key: value"; "token = await …" is code.
    // The value stops at CJK punctuation or prose, as in "X-Token: abc123，然后…".
    pattern: new RegExp(
      String.raw`((?:^|[\s?&;])${SECRET_KEY}(?:=|:[ \t]+))([^\s"'&;,]{4,}?)(?=$|[\s&;]|[^\x00-\x7f])`,
      'gim',
    ),
    // String.replace also passes the offset and the whole input after the groups.
    replace: (match: string, prefix: string, value: string, offset: string, all: string) => {
      if (looksLikePath(value)) return match;
      // "Reset password: open the settings page" is a test step. A YAML or header value ends
      // the line (or runs into a comment or Chinese text); prose after a plain word means prose.
      if (prefix.trimEnd().endsWith(':') && !looksLikeSecret(value)) {
        const rest = all
          .slice(Number(offset) + match.length)
          .split('\n', 1)[0]!
          .trim();
        if (rest && !rest.startsWith('#') && !/^[^\x00-\x7f]/.test(rest)) return match;
      }
      return maskValue('secret_value')(match, prefix, value);
    },
  },
  {
    kind: 'id_card',
    pattern:
      /(?<![0-9Xx])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9Xx])/g,
  },
  { kind: 'phone', pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
];

export interface RedactResult {
  text: string;
  /** Distinct kinds that were masked, in rule order. */
  kinds: string[];
}

export function redact(text: string): RedactResult {
  const kinds: string[] = [];
  let out = text;
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    const next = out.replace(rule.pattern, (match, ...rest) =>
      rule.replace ? rule.replace(match, ...(rest as string[])) : marker(rule.kind),
    );
    // A rule may decline a match (code, not a secret), so compare instead of test().
    if (next !== out && !kinds.includes(rule.kind)) kinds.push(rule.kind);
    out = next;
  }
  return { text: out, kinds };
}

/**
 * Where redaction changed the text, by 1-based line number, for a write-back warning. Never echoes
 * the original value: only the line number and the kinds of what was masked there.
 */
export function redactedLines(
  original: string,
  redacted: string,
): { line: number; kinds: string[] }[] {
  const before = original.split('\n');
  return redacted.split('\n').flatMap((text, i) => {
    if (text === before[i]) return [];
    const kinds = [...new Set([...text.matchAll(/\[REDACTED:([a-z_]+)\]/g)].map((m) => m[1]!))];
    return kinds.length ? [{ line: i + 1, kinds }] : [];
  });
}

/** One-line warning for a write that redaction changed; empty when nothing was masked. */
export function redactionWarning(original: string, redacted: string): string | undefined {
  const lines = redactedLines(original, redacted);
  if (!lines.length) return undefined;
  const where = lines
    .slice(0, 10)
    .map((l) => `line ${l.line} (${l.kinds.join(', ')})`)
    .join('; ');
  return (
    `Automatic redaction changed ${where}${lines.length > 10 ? ` and ${lines.length - 10} more line(s)` : ''}. ` +
    'The original text was not stored. If it was not a credential (e.g. a test step or a file path), ' +
    'rephrase those lines and write them again; never paste the real secret.'
  );
}
