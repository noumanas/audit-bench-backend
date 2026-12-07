import { Test } from '@nestjs/testing';
import { Budget } from '../budget';
import { AttackContext } from '../tool-belt';
import { PinnedTarget, TargetScopeError } from '../target-guard';
import { DockerRunner, NucleiTool, parseNucleiJsonl } from './nuclei.tool';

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
    process.env = { ...OLD_ENV, DYNAMIC_SCAN_ENABLED: 'true' };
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
