import { PrReportScan, buildPrReviewReport } from './pr-review-report';

const now = new Date('2026-12-01T12:00:00Z');
const finding = (severity: string) => ({ severity, category: 'Logic', title: 't', confidence: 0.9 });
const scan = (over: Partial<PrReportScan>): PrReportScan => ({
  sourceType: 'github_pr',
  pullRequestUrl: null,
  sourceName: 'acme/api #1',
  createdAt: new Date('2026-11-30T10:00:00Z'),
  completedAt: new Date('2026-11-30T10:01:30Z'),
  status: 'completed',
  verdict: 'needs_work',
  files: [],
  ...over,
});

describe('buildPrReviewReport', () => {
  const scans = [
    scan({ files: [{ findings: [finding('high'), finding('info')] }] }),
    // The same PR reviewed again after a push: two reviews, one pull request.
    scan({ createdAt: new Date('2026-11-30T11:00:00Z'), completedAt: new Date('2026-11-30T11:00:30Z'), verdict: 'pass' }),
    scan({ sourceName: 'acme/web #4', createdAt: new Date('2026-11-29T09:00:00Z'), completedAt: null, status: 'failed', verdict: null, files: [{ findings: [finding('critical'), finding('low')] }] }),
    // Previous window (8–14 days ago).
    scan({ sourceName: 'acme/api #0', createdAt: new Date('2026-11-21T09:00:00Z'), completedAt: new Date('2026-11-21T09:01:30Z'), files: [{ findings: [finding('medium')] }] }),
  ];
  const feedback = [
    { repo: 'acme/api', signal: 'accepted', source: 'outcome', createdAt: new Date('2026-11-30T12:00:00Z') },
    { repo: 'acme/api', signal: 'dismissed', source: 'outcome', createdAt: new Date('2026-11-30T12:00:00Z') },
    { repo: 'acme/api', signal: 'up', source: 'reaction', createdAt: new Date('2026-11-29T12:00:00Z') },
    { repo: 'acme/api', signal: 'acknowledged', source: 'reaction', createdAt: new Date('2026-11-29T12:00:00Z') },
  ];
  const r = buildPrReviewReport(scans, feedback, { windowDays: 7, now });

  it('totals the window and the one before it', () => {
    expect(r.current).toEqual({ pullRequests: 2, reviews: 3, avgReviewSeconds: 60, bugsCaught: 3 });
    expect(r.previous).toEqual({ pullRequests: 1, reviews: 1, avgReviewSeconds: 90, bugsCaught: 1 });
  });

  it('charts each day of the window and ranks repositories', () => {
    expect(r.byDay).toHaveLength(7);
    expect(r.byDay.find((d) => d.date === '2026-11-30')).toMatchObject({ reviews: 2, pullRequests: 1, bugs: 1, high: 1, avgReviewSeconds: 60 });
    expect(r.topRepos.byReviews).toEqual([
      { repo: 'acme/api', value: 2 },
      { repo: 'acme/web', value: 1 },
    ]);
    expect(r.topRepos.byBugs[0]).toEqual({ repo: 'acme/web', value: 2 });
    expect(r.topRepos.byReviewTime).toEqual([{ repo: 'acme/api', value: 60 }]);
    expect(r.verdicts).toEqual({ pass: 1, needs_work: 1, do_not_ship: 0 });
  });

  // Reported by a reviewer: a review early on the window's first day counted in the totals but not the chart.
  it('charts a review from the first day of the window, the same as the totals count it', () => {
    const early = scan({ sourceName: 'acme/api #9', createdAt: new Date('2026-11-25T01:00:00Z'), completedAt: new Date('2026-11-25T01:01:00Z') });
    const out = buildPrReviewReport([early], [], { windowDays: 7, now });
    expect(out.byDay[0].date).toBe('2026-11-25');
    expect(out.byDay[0].reviews).toBe(1);
    expect(out.current.reviews).toBe(1);
    // The day before the window is the previous period, not this one.
    const before = scan({ createdAt: new Date('2026-11-24T23:00:00Z') });
    expect(buildPrReviewReport([before], [], { windowDays: 7, now }).current.reviews).toBe(0);
  });

  // Reported by a reviewer: one merge request reviewed manually and automatically counted as two.
  it('counts a pull request once, whatever name each review gave it', () => {
    const url = 'https://gitlab.com/group/project/-/merge_requests/7';
    const manual = scan({ sourceType: 'gitlab_mr', sourceName: 'group/project !7', pullRequestUrl: url });
    const auto = scan({ sourceType: 'gitlab_mr', sourceName: 'project 42 !7', pullRequestUrl: url, createdAt: new Date('2026-11-30T11:00:00Z') });
    const other = scan({ sourceType: 'bitbucket_pr', sourceName: 'group/project !7', pullRequestUrl: 'https://bitbucket.org/x/y/pull-requests/7' });
    const out = buildPrReviewReport([manual, auto, other], [], { windowDays: 7, now });
    expect(out.current.pullRequests).toBe(2);
    expect(out.current.reviews).toBe(3);
    // And the project ranks once, not split by the two names.
    expect(out.topRepos.byReviews[0]).toEqual({ repo: 'group/project', value: 2 });
  });

  it('reports the addressed rate and comment ratings from team feedback', () => {
    expect(r.addressed).toMatchObject({ accepted: 1, dismissed: 1, ignored: 0, rate: 0.5 });
    expect(r.ratings).toMatchObject({ up: 1, down: 0 });
  });
});
