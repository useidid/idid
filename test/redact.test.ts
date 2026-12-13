import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from '../src/redact.ts';

// Every credential below is made up for the test.
const cases: [name: string, input: string, expected: string][] = [
  [
    'provider tokens are recognised by prefix',
    'keys: sk-ant-api03-abcdefghijklmnopqrstuv ghp_abcdefghijklmnopqrstuvwxyz0123456789 AKIAABCDEFGHIJKLMNOP',
    'keys: [REDACTED:api-key] [REDACTED:api-key] [REDACTED:api-key]',
  ],
  [
    'a JSON web token',
    'cookie eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLWJ5dGVz end',
    'cookie [REDACTED:jwt] end',
  ],
  [
    'an authorization header keeps its scheme',
    `curl -H "Authorization: Bearer abc123def456ghi789" -H 'Authorization: zzTop99secretvalue'`,
    `curl -H "Authorization: Bearer [REDACTED:token]" -H 'Authorization: [REDACTED:token]'`,
  ],
  [
    'a password inside a URL',
    'git clone https://deploy:s3cr3t-pw@git.example.com/team/repo.git',
    'git clone https://deploy:[REDACTED:password]@git.example.com/team/repo.git',
  ],
  [
    'a private key block, even when cut short',
    'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----\nafter -----BEGIN PRIVATE KEY-----\nMIIE',
    'before\n[REDACTED:private-key]\nafter [REDACTED:private-key]',
  ],
  [
    'values assigned to secret-looking names',
    `export GITHUB_TOKEN=abc123xyz789 && echo '{"password": "hunter2hunter"}' db_passwd: Tr0ub4dor`,
    `export GITHUB_TOKEN=[REDACTED:secret] && echo '{"password": "[REDACTED:secret]"}' db_passwd: [REDACTED:secret]`,
  ],
  [
    'assignments in other notations',
    `password := "hunter2hunter"; 'secretKey' => 'k3y-0123456789'; X-Api-Key: abc123def456`,
    `password := "[REDACTED:secret]"; 'secretKey' => '[REDACTED:secret]'; X-Api-Key: [REDACTED:secret]`,
  ],
  [
    'a long opaque value without digits',
    'client_secret=AbCdEfGhIjKlMnOpQrStUvWxYz',
    'client_secret=[REDACTED:secret]',
  ],
  [
    'a secret passed as a command-line flag',
    'mytool login --api-key k3y-0123456789 --password "p4ssw0rd-long"',
    'mytool login --api-key [REDACTED:secret] --password "[REDACTED:secret]"',
  ],
  [
    'a secret in a query string',
    'GET /v1/items?page=2&access_token=tok3n-abcdefgh&sort=asc',
    'GET /v1/items?page=2&access_token=[REDACTED:secret]&sort=asc',
  ],
];

for (const [name, input, expected] of cases) {
  test(`redacts ${name}`, () => {
    assert.equal(redact(input), expected);
    assert.equal(redact(expected), expected, 'redacting twice changes nothing');
  });
}

test('leaves ordinary code and prose alone', () => {
  const harmless = [
    'interface Login { token: string; password: string }',
    'const token = getToken(); const secret = process.env.SESSION_SECRET;',
    'max_tokens: 1024, tokenizer = "whitespace"',
    'tool_output_token_limit=25000tokens token_count=12345abc --max-tokens 4096tokens',
    'cat --token-file /run/secrets/token1 && docker login --password-stdin registry1.example.com',
    'git clone ssh://git@git.example.com/team/repo.git',
    'open http://localhost:3000/login and check Basic authentication',
    'the password field should be validated',
    'token = DEFAULT_REQUEST_TOKEN_HEADER_NAME',
  ];
  for (const text of harmless) assert.equal(redact(text), text);
});
