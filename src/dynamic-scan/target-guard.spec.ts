import {
  PinnedTarget,
  TargetScopeError,
  assertUrlInScope,
  isDisallowedIp,
  pinTarget,
} from './target-guard';

describe('isDisallowedIp', () => {
  it('refuses private, loopback, link-local and metadata addresses', () => {
    for (const ip of [
      '10.0.0.5',
      '172.16.9.9',
      '192.168.1.1',
      '127.0.0.1',
      '169.254.169.254', // cloud metadata
      '100.64.0.1', // CGNAT
      '0.0.0.0',
      '::1',
      'fd00::1', // unique-local
      'fe80::1', // link-local
      '::ffff:10.0.0.1', // IPv4-mapped private
      'not-an-ip',
    ]) {
      expect(isDisallowedIp(ip)).toBe(true);
    }
  });

  it('allows ordinary public addresses', () => {
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) {
      expect(isDisallowedIp(ip)).toBe(false);
    }
  });

  it('catches hex-form IPv4-mapped internal addresses, not just dotted ones', () => {
    for (const ip of [
      '::ffff:7f00:1', // 127.0.0.1 in hex
      '::ffff:a9fe:a9fe', // 169.254.169.254 (metadata) in hex
      '::ffff:0a00:0001', // 10.0.0.1 in hex
      '0:0:0:0:0:ffff:c0a8:0001', // 192.168.0.1, uncompressed
    ]) {
      expect(isDisallowedIp(ip)).toBe(true);
    }
    // A mapped *public* address is still allowed.
    expect(isDisallowedIp('::ffff:5db8:d822')).toBe(false); // 93.184.216.34
  });
});

describe('pinTarget', () => {
  const resolveTo = (ips: string[]) => async () => ips;

  it('pins the public IP and defaults the path allowlist to "/"', async () => {
    const pinned = await pinTarget({ hostname: 'Staging.ACME.io' }, resolveTo(['93.184.216.34']));
    expect(pinned).toEqual({
      hostname: 'staging.acme.io',
      ip: '93.184.216.34',
      baseUrl: 'https://staging.acme.io',
      allowlistPaths: ['/'],
    });
  });

  it('refuses a host that resolves to anything internal, even alongside a public IP', async () => {
    await expect(pinTarget({ hostname: 'evil.acme.io' }, resolveTo(['93.184.216.34', '169.254.169.254']))).rejects.toThrow(
      TargetScopeError,
    );
  });

  it('refuses a raw IP, a URL, or an empty host as the target', async () => {
    await expect(pinTarget({ hostname: '93.184.216.34' }, resolveTo(['93.184.216.34']))).rejects.toThrow(TargetScopeError);
    await expect(pinTarget({ hostname: 'http://x.io/a' }, resolveTo(['93.184.216.34']))).rejects.toThrow(TargetScopeError);
    await expect(pinTarget({ hostname: '   ' }, resolveTo(['93.184.216.34']))).rejects.toThrow(TargetScopeError);
  });

  it('normalizes supplied paths to leading slashes', async () => {
    const pinned = await pinTarget({ hostname: 'x.io', allowlistPaths: ['api', '/admin'] }, resolveTo(['1.1.1.1']));
    expect(pinned.allowlistPaths).toEqual(['/api', '/admin']);
  });

  it('fails clearly when the host does not resolve', async () => {
    await expect(pinTarget({ hostname: 'x.io' }, resolveTo([]))).rejects.toThrow(/did not resolve/);
  });
});

describe('assertUrlInScope', () => {
  const target: PinnedTarget = {
    hostname: 'staging.acme.io',
    ip: '93.184.216.34',
    baseUrl: 'https://staging.acme.io',
    allowlistPaths: ['/api', '/health'],
  };

  it('allows an in-scope https URL on an allowed path', () => {
    expect(() => assertUrlInScope(target, 'https://staging.acme.io/api/orders?id=1')).not.toThrow();
  });

  it('rejects another host, another scheme, or a path outside the allowlist', () => {
    expect(() => assertUrlInScope(target, 'https://evil.io/api')).toThrow(TargetScopeError);
    expect(() => assertUrlInScope(target, 'file:///etc/passwd')).toThrow(TargetScopeError);
    expect(() => assertUrlInScope(target, 'https://staging.acme.io/admin')).toThrow(TargetScopeError);
  });
});
