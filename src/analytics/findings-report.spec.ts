import { ReportScan, buildFindingsReport, repoIdentity, repoOf } from './findings-report';

const now = new Date('2026-12-01T12:00:00Z');
const f = (over: Record<string, unknown>) => ({
  severity: 'high',
  category: 'Security',
  title: 'SQL built from input',
  line: 4,
  description: 'd',
  rootCause: 'r',
  suggestedFix: 's',
  examplePatch: null,
  confidence: 0.9,
  ...over,
});
const scan = (over: Partial<ReportScan>): ReportScan => ({
  id: 's1',
  sourceName: 'acme/api #12',
  sourceType: 'github_pr',
  pullRequestUrl: 'https://github.com/acme/api/pull/12',
  status: 'completed',
  error: null,
  prPublishError: null,
  fileCount: 1,
  filesScanned: 1,
  createdAt: new Date('2026-11-30T09:00:00Z'),
  files: [],
  ...over,
});

describe('buildFindingsReport', () => {
  const scans = [
    scan({
      files: [
        {
          id: 'f1',
          path: 'src/order.js',
          findings: [f({}), f({ severity: 'critical', title: 'Anyone can edit any invoice' }), f({ category: 'Logic', title: 'Off by one' }), f({ severity: 'info' })],
          findingStatuses: { 0: 'wont_fix' },
        },
      ],
    }),
    scan({
      id: 's2',
      sourceName: 'acme/web #3',
      pullRequestUrl: 'https://github.com/acme/web/pull/3',
      createdAt: new Date('2026-11-28T09:00:00Z'),
      files: [{ id: 'f2', path: 'app.ts', findings: [f({ severity: 'medium', verification: 'confirmed' })], findingStatuses: null }],
    }),
  ];

  it('counts open security findings by severity, and the reviews they are in', () => {
    const r = buildFindingsReport(scans, { windowDays: 7, scope: 'security', now });
    expect(r.open).toEqual({
      critical: { findings: 1, reviews: 1 },
      high: { findings: 0, reviews: 0 },
      medium: { findings: 1, reviews: 1 },
      low: { findings: 0, reviews: 0 },
    });
    expect(r.totalFindings).toBe(3);
    expect(r.statusCounts).toEqual({ open: 2, in_progress: 0, wont_fix: 1 });
    expect(r.findings[0]).toMatchObject({ title: 'Anyone can edit any invoice', path: 'src/order.js', pullRequest: true });
    expect(r.findings.find((x) => x.scanId === 's2')?.verification).toBe('confirmed');
  });

  it('includes every category for the bugs view, never optional suggestions', () => {
    const r = buildFindingsReport(scans, { windowDays: 7, scope: 'all', now });
    expect(r.totalFindings).toBe(4);
    expect(r.findings.some((x) => x.title === 'Off by one')).toBe(true);
  });

  it('charts new findings per day across the whole window', () => {
    const r = buildFindingsReport(scans, { windowDays: 7, scope: 'security', now });
    expect(r.byDay).toHaveLength(7);
    expect(r.byDay[r.byDay.length - 1].date).toBe('2026-12-01');
    expect(r.byDay.find((d) => d.date === '2026-11-30')).toMatchObject({ critical: 1, high: 1 });
    expect(r.topRepos).toEqual([
      { repo: 'acme/api', open: 1 },
      { repo: 'acme/web', open: 1 },
    ]);
  });

  it('lists reviews that failed, were cut short or were never posted', () => {
    const r = buildFindingsReport(
      [
        scan({ id: 'a', status: 'failed', error: 'timeout' }),
        scan({ id: 'b', fileCount: 5, filesScanned: 3 }),
        scan({ id: 'c', prPublishError: 'token revoked' }),
        scan({ id: 'd' }),
        scan({ id: 'e', status: 'running' }),
      ],
      { windowDays: 7, scope: 'security', now },
    );
    expect(r.incomplete.map((i) => [i.id, i.reason])).toEqual([
      ['a', 'The review failed: timeout'],
      ['b', 'Only 3 of 5 files were reviewed.'],
      ['c', 'Reviewed, but not posted to the pull request: token revoked'],
    ]);
  });
});

describe('the window boundary', () => {
  it('counts and charts a finding from the first day of the window, and nothing before it', () => {
    const first = scan({ id: 'first', createdAt: new Date('2026-11-25T01:00:00Z'), files: [{ id: 'f', path: 'a.ts', findings: [f({})], findingStatuses: null }] });
    const before = scan({ id: 'before', createdAt: new Date('2026-11-24T23:00:00Z'), files: [{ id: 'g', path: 'b.ts', findings: [f({})], findingStatuses: null }] });
    const r = buildFindingsReport([first, before], { windowDays: 7, scope: 'security', now });
    expect(r.byDay[0]).toMatchObject({ date: '2026-11-25', high: 1 });
    expect(r.totalFindings).toBe(1);
  });
});

describe('repoOf', () => {
  it('drops the pull or merge request number', () => {
    expect(repoOf('acme/api #12')).toBe('acme/api');
    expect(repoOf('group/proj !7')).toBe('group/proj');
    expect(repoOf('acme/api')).toBe('acme/api');
  });
});

describe('repoIdentity', () => {
  // Reported by a reviewer: manual and automatic GitLab reviews of one project ranked as two.
  it('reads the repository from the pull request URL, so every review of one project groups together', () => {
    expect(repoIdentity('project 42 !7', 'https://gitlab.com/group/sub/project/-/merge_requests/7')).toBe('group/sub/project');
    expect(repoIdentity('group/sub/project !7', 'https://gitlab.com/group/sub/project/-/merge_requests/7')).toBe('group/sub/project');
    expect(repoIdentity('acme/api#3', 'https://github.com/acme/api/pull/3')).toBe('acme/api');
    expect(repoIdentity('ws/repo#4', 'https://bitbucket.org/ws/repo/pull-requests/4')).toBe('ws/repo');
  });

  it('falls back to the source name without a usable URL', () => {
    expect(repoIdentity('acme/api', null)).toBe('acme/api');
    expect(repoIdentity('acme/api #9', 'not a url')).toBe('acme/api');
  });
});
