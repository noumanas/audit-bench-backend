import { maskSecret, scanChangedLinesForSecrets, scanSecrets, uniqueSecretCount } from './secrets-scanner';

describe('secret masking', () => {
  it('keeps only the start and end of a found secret', () => {
    const [f] = scanSecrets([{ path: 'config.ts', content: 'const key = "AKIAABCDEFGHIJKLMN7Q";' }]);
    expect(f.rule).toBe('AWS Access Key');
    expect(f.snippet).toBe('const key = "AKIA…7Q";');
    expect(f.snippet).not.toContain('AKIAABCDEFGHIJKLMN7Q');
  });

  it('hides short secrets entirely', () => {
    expect(maskSecret('pw = "abc123"', 'abc123')).toBe('pw = "…"');
  });
});

describe('secret grouping and config files', () => {
  it('gives the same key in two files the same fingerprint', () => {
    // Built at runtime so the test file never contains a token-shaped string (GitHub push protection blocks those).
    const fakeShopifyToken = (hex: string) => ['shp', 'at_', hex].join('');
    const key = fakeShopifyToken('0123456789abcdef0123456789abcdef');
    const found = scanSecrets([
      { path: 'a.cs', content: `var token = "${key}";` },
      { path: 'b.cs', content: `client.Token = "${key}";` },
      { path: 'c.cs', content: `var token = "${fakeShopifyToken('f'.repeat(32))}";` },
    ]);
    expect(found.map((f) => f.rule)).toEqual(['Shopify Access Token', 'Shopify Access Token', 'Shopify Access Token']);
    expect(found[0].fingerprint).toBe(found[1].fingerprint);
    expect(found[2].fingerprint).not.toBe(found[0].fingerprint);
    expect(uniqueSecretCount(found)).toBe(2);
  });

  it('finds passwords in appsettings.json connection strings, but not placeholders', () => {
    const found = scanSecrets([
      {
        path: 'appsettings.json',
        content: [
          '"Default": "Server=tcp:db.example.net;Database=shop;User Id=app;Password=S3cr3t!Pass;"',
          '"Local": "Server=.;Database=shop;Password=${DB_PASSWORD};"',
          '"ClientSecret": "<set in Key Vault>"',
        ].join('\n'),
      },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0].rule).toBe('Database Connection String Password');
    expect(found[0].snippet).not.toContain('S3cr3t!Pass');
  });

  // From a real false positive: two fixture values in a Python test file failed a PR's Secrets check.
  it('skips test fixtures and all-caps stand-ins, but still finds real-looking values', () => {
    const found = scanSecrets([
      {
        path: 'tests/test_x_envelope.py',
        content: [
          `path.write_bytes(b'{"schema": "x", "secret": "SECRETVALUE"' + b"\\xff\\xfe" + b"}")`,
          'config = {"AUTH_TOKEN": "test-token", "CT0": "test-ct0", "XQUIK_API_KEY": "test-key", **config}',
          '{"api_key": "fake_key_123"}',
          '{"client_secret": "MY_CLIENT_SECRET"}',
          '{"api_key": "q8Zr2LmP0vXk7Tn4"}',
        ].join('\n'),
      },
    ]);
    expect(found.map((f) => f.line)).toEqual([5]);
  });

  // From the same PR: the flagged lines were already in the file, far from the lines the PR changed.
  it('in a PR review, reports only secrets on the changed lines', () => {
    const line = '{"client_secret": "q8Zr2LmP0vXk7Tn4"}';
    const content = Array.from({ length: 30 }, (_, i) => (i === 4 || i === 24 ? line : 'pass')).join('\n');
    const file = { path: 'conf.json', content };
    expect(scanChangedLinesForSecrets([{ ...file, changedRanges: [{ start: 20, end: 26 }] }]).map((f) => f.line)).toEqual([25]);
    expect(scanChangedLinesForSecrets([{ ...file, changedRanges: [{ start: 10, end: 12 }] }])).toEqual([]);
    expect(scanChangedLinesForSecrets([file]).map((f) => f.line)).toEqual([5, 25]);
  });
});
