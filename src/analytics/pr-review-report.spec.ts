import { PrReportScan, buildPrReviewReport } from './pr-review-report';

const now = new Date('2026-12-01T12:00:00Z');
const finding = (severity: string) => ({ severity, category: 'Logic', title: 't', confidence: 0.9 });
const scan = (over: Partial<PrReportScan>): PrReportScan => ({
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

  it('reports the addressed rate and comment ratings from team feedback', () => {
    expect(r.addressed).toMatchObject({ accepted: 1, dismissed: 1, ignored: 0, rate: 0.5 });
    expect(r.ratings).toMatchObject({ up: 1, down: 0 });
  });
});
