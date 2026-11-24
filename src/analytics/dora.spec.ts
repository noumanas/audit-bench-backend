import { bandFor, computeDora, DoraDeployment, DoraPullRequest } from './dora';

const NOW = new Date('2026-11-24T12:00:00Z');
const at = (daysAgo: number, hour = 0) => new Date(NOW.getTime() - daysAgo * 86_400_000 + hour * 3_600_000).toISOString();

const pr = (n: number, mergedDaysAgo: number, extra: Partial<DoraPullRequest> = {}): DoraPullRequest => ({
  number: n,
  title: `Change ${n}`,
  headRefName: `feature/${n}`,
  createdAt: at(mergedDaysAgo + 1),
  mergedAt: at(mergedDaysAgo),
  firstCommitAt: at(mergedDaysAgo + 2),
  ...extra,
});

const deploy = (daysAgo: number, state: 'SUCCESS' | 'FAILURE', environment = 'production'): DoraDeployment => ({
  createdAt: at(daysAgo),
  environment,
  statuses: [
    { state: 'IN_PROGRESS', createdAt: at(daysAgo) },
    { state, createdAt: at(daysAgo, 1) },
  ],
});

describe('DORA bands (State of DevOps 2023)', () => {
  it.each([
    ['frequency', 2, 'elite'],
    ['frequency', 1 / 7, 'high'],
    ['frequency', 1 / 30, 'medium'],
    ['frequency', 1 / 60, 'low'],
    ['leadTime', 12, 'elite'],
    ['leadTime', 72, 'high'],
    ['leadTime', 24 * 10, 'medium'],
    ['leadTime', 24 * 45, 'low'],
    ['failureRate', 5, 'elite'],
    ['failureRate', 10, 'high'],
    ['failureRate', 15, 'medium'],
    ['failureRate', 30, 'low'],
    ['restore', 0.5, 'elite'],
    ['restore', 5, 'high'],
    ['restore', 48, 'medium'],
    ['restore', 24 * 10, 'low'],
  ] as const)('%s %p is %s', (metric, value, band) => {
    expect(bandFor(metric, value)).toBe(band);
  });

  it('has no band when there is nothing to measure', () => {
    expect(bandFor('restore', null)).toBeNull();
  });
});

describe('computeDora from production deployments', () => {
  it('measures frequency, lead time to the deploy after merge, failure rate and recovery', () => {
    const m = computeDora({
      repo: 'acme/api',
      windowDays: 30,
      now: NOW,
      pullRequests: [pr(1, 10), pr(2, 4)],
      deployments: [
        deploy(9, 'SUCCESS'), // ships PR 1 (merged 10 days ago, first commit 12 days ago)
        deploy(3, 'FAILURE'),
        deploy(2, 'SUCCESS'), // recovers the failure; ships PR 2
        deploy(1, 'SUCCESS', 'staging'), // not production: ignored
        deploy(40, 'SUCCESS'), // outside the window: ignored
      ],
    });
    expect(m.source).toBe('deployments');
    expect(m.deploymentFrequency).toEqual({ value: 0.07, band: 'medium', sample: 2, total: 2 });
    // PR 1: 12 days ago -> 9 days ago +1h = 73h; PR 2: 6 days ago -> 2 days ago +1h = 97h; median 85h.
    expect(m.leadTimeHours).toEqual({ value: 85, band: 'high', sample: 2 });
    expect(m.changeFailureRate).toEqual({ value: 33.3, band: 'low', sample: 3, failures: 1 });
    expect(m.timeToRestoreHours).toEqual({ value: 24, band: 'medium', sample: 1 });
    expect(m.basis).toContain('3 production deployments');
  });

  it('uses a deployment\'s newest final status, whatever order GitHub lists them in', () => {
    const d: DoraDeployment = {
      createdAt: at(1),
      environment: 'Production',
      statuses: [
        { state: 'SUCCESS', createdAt: at(1, 2) },
        { state: 'FAILURE', createdAt: at(1, 1) },
      ],
    };
    const m = computeDora({ repo: 'a/b', windowDays: 7, now: NOW, pullRequests: [], deployments: [d] });
    expect(m.changeFailureRate.failures).toBe(0);
  });
});

describe('computeDora from merges when no deployments are recorded', () => {
  it('counts merges as releases, reverts and hotfixes as failures, and measures recovery', () => {
    const m = computeDora({
      repo: 'acme/web',
      windowDays: 10,
      now: NOW,
      deployments: [deploy(1, 'SUCCESS', 'preview')], // no production environment
      pullRequests: [
        pr(1, 8, { title: 'Add checkout page', mergedAt: at(8) }),
        pr(2, 7, { title: 'Revert "Add checkout page"', mergedAt: at(7) }), // 24h after the original
        pr(3, 5, { title: 'Fix login', headRefName: 'hotfix/login', createdAt: at(5, -2), mergedAt: at(5) }), // open 2h
        pr(4, 2),
        pr(5, 30), // merged before the window
      ],
    });
    expect(m.source).toBe('merges');
    expect(m.deploymentFrequency).toEqual({ value: 0.4, band: 'high', sample: 4, total: 4 });
    expect(m.changeFailureRate).toEqual({ value: 50, band: 'low', sample: 4, failures: 2 });
    expect(m.timeToRestoreHours).toEqual({ value: 13, band: 'high', sample: 2 }); // median of 24h and 2h
    expect(m.leadTimeHours.sample).toBe(4);
    expect(m.basis).toContain('No production deployments are recorded');
  });

  it('returns empty metrics, not errors, for a quiet repository', () => {
    const m = computeDora({ repo: 'a/b', windowDays: 30, now: NOW, pullRequests: [], deployments: [] });
    expect(m.deploymentFrequency).toEqual({ value: 0, band: null, sample: 0, total: 0 });
    expect(m.leadTimeHours.value).toBeNull();
    expect(m.changeFailureRate.value).toBeNull();
    expect(m.timeToRestoreHours.value).toBeNull();
  });
});
