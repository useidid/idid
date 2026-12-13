// Basic secret redaction, applied to every text before it is stored.
// It aims at common credential shapes; it is not a guarantee.

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

// Tokens recognisable by their prefix alone.
const PREFIXED_TOKEN = new RegExp(
  [
    'sk-[A-Za-z0-9_-]{20,}', // OpenAI, Anthropic and lookalikes
    'gh[pousr]_[A-Za-z0-9]{30,}', // GitHub
    'github_pat_[A-Za-z0-9_]{22,}',
    'glpat-[A-Za-z0-9_-]{20,}', // GitLab
    'xox[abeprs]-[A-Za-z0-9-]{10,}', // Slack
    '(?:AKIA|ASIA)[0-9A-Z]{16}', // AWS access key id
    'AIza[0-9A-Za-z_-]{35}', // Google API key
    '[rs]k_(?:live|test)_[A-Za-z0-9]{16,}', // Stripe
    'npm_[A-Za-z0-9]{36}',
    'hf_[A-Za-z0-9]{30,}', // Hugging Face
  ]
    .map((pattern) => `\\b${pattern}`)
    .join('|'),
  'g',
);

const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

const AUTH_SCHEME = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/g;
const AUTH_HEADER = /(\bauthorization["']?\s*[:=]\s*["']?)(?!Bearer\b|Basic\b)([^\s"',;]{8,})/gi;

// scheme://user:password@host
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+):([^\s@/]+)@/gi;

// The word has to end the name: `max_tokens` and `token_limit` count things, they hold no secret.
const SECRET_NAME = '(?:password|passwd|secret|token|(?:api|access|private|secret)[_-]?key)';
// NAME=value, "name": "value", name: value, name := value, 'name' => 'value'
const ASSIGNMENT = new RegExp(
  `(${SECRET_NAME}["']?\\s*(?::=|=>|[:=])\\s*["']?)([^\\s"',;&]{8,})`,
  'gi',
);
// --name value
const FLAG = new RegExp(`(--?[A-Za-z-]{0,40}${SECRET_NAME}\\s+["']?)([^\\s"']{8,})`, 'gi');

/**
 * Whether a value following a secret-looking name is likely a real secret rather
 * than code (`token: string`, `password = getPassword()`): it mixes letters and
 * digits, or it is a long opaque run of mixed-case characters.
 */
function looksSecret(value: string): boolean {
  if (value.startsWith('[REDACTED')) return false;
  if (/[A-Za-z]/.test(value) && /\d/.test(value)) return true;
  return /^[A-Za-z0-9+/=_-]{24,}$/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value);
}

export function redact(text: string): string {
  return text
    .replace(PRIVATE_KEY, '[REDACTED:private-key]')
    .replace(PREFIXED_TOKEN, '[REDACTED:api-key]')
    .replace(JWT, '[REDACTED:jwt]')
    .replace(AUTH_SCHEME, (match, scheme: string, space: string, value: string) =>
      looksSecret(value) ? `${scheme}${space}[REDACTED:token]` : match,
    )
    .replace(AUTH_HEADER, (match, name: string, value: string) =>
      looksSecret(value) ? `${name}[REDACTED:token]` : match,
    )
    .replace(URL_PASSWORD, '$1:[REDACTED:password]@')
    .replace(ASSIGNMENT, (match, name: string, value: string) =>
      looksSecret(value) ? `${name}[REDACTED:secret]` : match,
    )
    .replace(FLAG, (match, name: string, value: string) =>
      looksSecret(value) ? `${name}[REDACTED:secret]` : match,
    );
}
