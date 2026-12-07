import * as cp from 'child_process';
import { Test } from '@nestjs/testing';
import { Budget } from '../budget';
import { AttackContext } from '../tool-belt';
import { PinnedTarget, TargetScopeError } from '../target-guard';
import { DockerRunner, NucleiTool, defaultDockerRunner, parseNucleiJsonl } from './nuclei.tool';

const target: PinnedTarget = {
  hostname: 'staging.acme.io',
  ip: '93.184.216.34',
  baseUrl: 'https://staging.acme.io',
  allowlistPaths: ['/'],
};

function context(overrides: Partial<AttackContext> = {}): AttackContext {
  return {
    target,
    budget: new Budget({ maxSteps: 5, maxRequests: 100, maxDurationMs: 60_000 }),
    killSwitch: { aborted: () => false },
    emit: () => undefined,
    ...overrides,
  };
}

const SAMPLE_JSONL = [
  JSON.stringify({ 'template-id': 'tech-detect', info: { name: 'Nginx', severity: 'info' }, 'matched-at': 'https://staging.acme.io', type: 'http' }),
  '',
  JSON.stringify({ 'template-id': 'sqli-basic', info: { name: 'SQL Injection', severity: 'high' }, 'matcher-name': 'error', 'matched-at': 'https://staging.acme.io/api/orders?id=1', type: 'http' }),
  'not json, should be skipped',
].join('\n');

describe('parseNucleiJsonl', () => {
  it('parses findings and skips blank/invalid lines', () => {
    const findings = parseNucleiJsonl(SAMPLE_JSONL);
    expect(findings).toHaveLength(2);
    expect(findings[1]).toMatchObject({
      tool: 'nuclei',
      title: 'SQL Injection',
      severity: 'high',
      url: 'https://staging.acme.io/api/orders?id=1',
    });
    expect(findings[1].evidence).toContain('template: sqli-basic');
  });

  it('falls back to info for an unknown severity', () => {
    const [f] = parseNucleiJsonl(JSON.stringify({ 'template-id': 't', info: { severity: 'weird' } }));
    expect(f.severity).toBe('info');
  });

  it('reads the real method from the captured request and keeps the proof', () => {
    const [f] = parseNucleiJsonl(
      JSON.stringify({
        'template-id': 'sqli',
        info: { name: 'SQLi', severity: 'high' },
        'matched-at': 'https://x.io/api/orders',
        request: 'POST /api/orders HTTP/1.1\nHost: x.io\n\nid=1',
        response: 'HTTP/1.1 500\n\nSQL error near',
        type: 'http',
      }),
    );
    expect(f.method).toBe('POST'); // not an invented GET
    expect(f.evidence).toContain('--- request ---');
    expect(f.evidence).toContain('--- response ---');
  });

  it('leaves the method undefined when there is no request to read it from', () => {
    const [f] = parseNucleiJsonl(JSON.stringify({ 'template-id': 't', info: { severity: 'low' }, type: 'http' }));
    expect(f.method).toBeUndefined();
  });

  it('redacts credentials from captured request/response before they reach evidence', () => {
    const [f] = parseNucleiJsonl(
      JSON.stringify({
        'template-id': 't',
        info: { severity: 'high' },
        request: 'GET /a HTTP/1.1\nAuthorization: Bearer abcdef123456TOKEN\nCookie: session=supersecretvalue',
        response: 'HTTP/1.1 200\nSet-Cookie: sid=TOPSECRETSESSIONID; HttpOnly',
      }),
    );
    expect(f.evidence).not.toContain('supersecretvalue');
    expect(f.evidence).not.toContain('TOPSECRETSESSIONID');
    expect(f.evidence).not.toContain('abcdef123456TOKEN');
    expect(f.evidence).toContain('[redacted]');
  });
});

describe('defaultDockerRunner', () => {
  it('rejects a timed-out run even when partial output arrived', async () => {
    const execFile = jest.spyOn(cp, 'execFile').mockImplementation(((_c: string, _a: string[], _o: unknown, cb: any) => {
      const err = Object.assign(new Error('timeout'), { killed: true });
      cb(err, 'partial\n{"template-id":"x"}', '');
      return {} as never;
    }) as never);
    await expect(defaultDockerRunner(['run'], 100)).rejects.toThrow('timeout');
    execFile.mockRestore();
  });

  it('accepts a benign non-zero exit that still produced output', async () => {
    const execFile = jest.spyOn(cp, 'execFile').mockImplementation(((_c: string, _a: string[], _o: unknown, cb: any) => {
      cb(Object.assign(new Error('exit 1'), { code: 1 }), '{"template-id":"x"}', '');
      return {} as never;
    }) as never);
    await expect(defaultDockerRunner(['run'], 100)).resolves.toMatchObject({ stdout: expect.stringContaining('template-id') });
    execFile.mockRestore();
  });

  it('gives a clear message when docker is not installed (ENOENT), not "spawn docker ENOENT"', async () => {
    const execFile = jest.spyOn(cp, 'execFile').mockImplementation(((_c: string, _a: string[], _o: unknown, cb: any) => {
      cb(Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }), '', '');
      return {} as never;
    }) as never);
    await expect(defaultDockerRunner(['run'], 100)).rejects.toThrow(/Docker is not available/);
    execFile.mockRestore();
  });
});

describe('NucleiTool DI', () => {
  it('resolves through Nest without a provider for the docker runner', async () => {
    const moduleRef = await Test.createTestingModule({ providers: [NucleiTool] }).compile();
    expect(moduleRef.get(NucleiTool)).toBeInstanceOf(NucleiTool);
  });
});

describe('NucleiTool.run', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV, DYNAMIC_SCAN_ENABLED: 'true', DYNAMIC_SCAN_ALLOW_DEFAULT_NETWORK: 'true' };
  });
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('is dark unless DYNAMIC_SCAN_ENABLED=true', async () => {
    process.env.DYNAMIC_SCAN_ENABLED = 'false';
    const tool = new NucleiTool(jest.fn());
    await expect(tool.run({ tags: [], severities: [], paths: [] }, context())).rejects.toThrow(/disabled/);
  });

  it('pins the vetted IP with --add-host, scans in-scope URLs, and returns parsed findings', async () => {
    const runner = jest.fn<ReturnType<DockerRunner>, Parameters<DockerRunner>>().mockResolvedValue({
      stdout: SAMPLE_JSONL,
      stderr: '',
    });
    const tool = new NucleiTool(runner);
    const result = await tool.run({ tags: ['sqli'], severities: ['high', 'critical'], paths: [] }, context());

    expect(result.findings).toHaveLength(2);
    const argv = runner.mock.calls[0][0];
    expect(argv).toContain('--add-host');
    expect(argv).toContain('staging.acme.io:93.184.216.34');
    expect(argv).toContain('-u');
    expect(argv).toContain('https://staging.acme.io/');
    expect(argv.join(' ')).toContain('-tags sqli');
    expect(argv.join(' ')).toContain('-severity high,critical');
    expect(argv).toContain('-disable-redirects'); // no following Location off-target
  });

  it('refuses the default Docker network unless explicitly allowed', async () => {
    delete process.env.DYNAMIC_SCAN_ALLOW_DEFAULT_NETWORK; // and no DYNAMIC_SCAN_DOCKER_NETWORK
    const runner = jest.fn();
    await expect(
      new NucleiTool(runner as unknown as DockerRunner).run({ tags: [], severities: [], paths: [] }, context()),
    ).rejects.toThrow(/egress-restricted network/);
    expect(runner).not.toHaveBeenCalled();
  });

  it('uses --network when an egress-restricted network is configured', async () => {
    delete process.env.DYNAMIC_SCAN_ALLOW_DEFAULT_NETWORK;
    process.env.DYNAMIC_SCAN_DOCKER_NETWORK = 'scan-egress';
    const runner = jest.fn<ReturnType<DockerRunner>, Parameters<DockerRunner>>().mockResolvedValue({ stdout: '', stderr: '' });
    await new NucleiTool(runner).run({ tags: [], severities: [], paths: [] }, context());
    const argv = runner.mock.calls[0][0];
    expect(argv.slice(argv.indexOf('--network'), argv.indexOf('--network') + 2)).toEqual(['--network', 'scan-egress']);
  });

  it('refuses paths outside the target allowlist', async () => {
    const runner = jest.fn();
    const restricted: PinnedTarget = { ...target, allowlistPaths: ['/api'] };
    const tool = new NucleiTool(runner as unknown as DockerRunner);
    await expect(tool.run({ tags: [], severities: [], paths: ['/admin'] }, context({ target: restricted }))).rejects.toThrow(
      TargetScopeError,
    );
    expect(runner).not.toHaveBeenCalled();
  });

  it('does not run when the kill switch is already set', async () => {
    const runner = jest.fn();
    const tool = new NucleiTool(runner as unknown as DockerRunner);
    await expect(
      tool.run({ tags: [], severities: [], paths: [] }, context({ killSwitch: { aborted: () => true } })),
    ).rejects.toThrow(/aborted/);
    expect(runner).not.toHaveBeenCalled();
  });
});
