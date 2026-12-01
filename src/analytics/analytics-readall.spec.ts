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
