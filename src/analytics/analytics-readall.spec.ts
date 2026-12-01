import { AnalyticsService } from './analytics.service';

// Reported by a reviewer: reports capped raw rows at 1,000 before totalling.
describe('AnalyticsService reads the whole range', () => {
  const scan = (i: number) => ({
    id: `s${String(i).padStart(5, '0')}`,
    sourceType: 'github_pr',
    pullRequestUrl: `https://github.com/acme/api/pull/${i}`,
    sourceName: `acme/api#${i}`,
    createdAt: new Date(),
    completedAt: null,
    status: 'completed',
    verdict: 'pass',
    files: [],
  });

  it('pages past the first batch, so totals count every review', async () => {
    const all = Array.from({ length: 2500 }, (_, i) => scan(i));
    const prisma = {
      scanJob: {
        findMany: jest.fn(async (args: { take: number; cursor?: { id: string } }) => {
          const from = args.cursor ? all.findIndex((s) => s.id === args.cursor!.id) + 1 : 0;
          return all.slice(from, from + args.take);
        }),
      },
      findingFeedback: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const report = await new AnalyticsService(prisma as never).prReviews({ id: 'u1', organizationId: null }, 7);
    expect(report.current.reviews).toBe(2500);
    expect(prisma.scanJob.findMany).toHaveBeenCalledTimes(3);
    expect(report.truncated).toBeUndefined();
  });
});

// Reported on review: buffering every batch could exhaust memory on a busy workspace.
describe('AnalyticsService folds each batch into totals instead of keeping it', () => {
  it('keeps no more than the findings it will show, however many scans it reads', async () => {
    const finding = { severity: 'high', category: 'Security', title: 't', confidence: 0.9 };
    const all = Array.from({ length: 3000 }, (_, i) => ({
      id: `s${String(i).padStart(5, '0')}`,
      sourceName: `acme/api#${i}`,
      sourceType: 'github_pr',
      pullRequestUrl: `https://github.com/acme/api/pull/${i}`,
      status: 'completed',
      error: null,
      prPublishError: null,
      fileCount: 1,
      filesScanned: 1,
      createdAt: new Date(Date.now() - (i % 5) * 3_600_000),
      files: [{ id: `f${i}`, path: 'a.ts', findings: [finding], findingStatuses: null }],
    }));
    let served = 0;
    const prisma = {
      scanJob: {
        findMany: jest.fn(async (args: { take: number; cursor?: { id: string } }) => {
          const from = args.cursor ? all.findIndex((s) => s.id === args.cursor!.id) + 1 : 0;
          const batch = all.slice(from, from + args.take);
          served += batch.length;
          return batch;
        }),
      },
    };
    const report = await new AnalyticsService(prisma as never).findings({ id: 'u1', organizationId: null }, 7, 'security');
    expect(served).toBe(3000);
    expect(report.totalFindings).toBe(3000);
    expect(report.open.high).toEqual({ findings: 3000, reviews: 3000 });
    // The list it returns, and so what it holds, is capped at the newest 500.
    expect(report.findings).toHaveLength(500);
  });
});
