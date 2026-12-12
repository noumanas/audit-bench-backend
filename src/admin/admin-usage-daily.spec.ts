import { AdminUsageService } from './admin-usage.service';

describe('AdminUsageService.userDetail daily series', () => {
  const realTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = realTz;
    jest.useRealTimers();
  });

  it('labels each day with the date its records fall on, even on a server ahead of UTC', async () => {
    process.env.TZ = 'Asia/Karachi'; // UTC+5: local midnight is the previous UTC day
    jest.useFakeTimers({ now: new Date('2026-10-26T12:00:00Z') });
    const record = (iso: string) => ({
      createdAt: new Date(iso),
      aiInvoked: true,
      fromCache: false,
      inputTokens: 10,
      outputTokens: 5,
    });
    const totals = { _count: { _all: 0 }, _sum: { inputTokens: 0, outputTokens: 0 } };
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'u1' }) },
      audit: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([record('2026-10-26T01:00:00Z'), record('2026-10-25T23:30:00Z')])
          .mockResolvedValueOnce([]),
        aggregate: jest.fn().mockResolvedValue(totals),
      },
      scanJob: { findMany: jest.fn().mockResolvedValue([]), aggregate: jest.fn().mockResolvedValue(totals) },
      planRequest: { findMany: jest.fn().mockResolvedValue([]) },
      activityLog: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const service = new AdminUsageService(
      prisma as never,
      { getUsage: jest.fn().mockResolvedValue({}) } as never,
      {} as never,
    );

    const { daily } = await service.userDetail('u1');

    expect(daily).toHaveLength(30);
    expect(daily[29]).toMatchObject({ date: '2026-10-26', audits: 1, aiRuns: 1, tokens: 15 });
    expect(daily[28]).toMatchObject({ date: '2026-10-25', audits: 1 });
    expect(daily[0].date).toBe('2026-09-27');
  });

  it('builds a 53-week calendar starting on a Sunday and ending today', async () => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ day: '2026-12-10', runs: BigInt(3), ai: BigInt(2) }]),
    };
    const service = new AdminUsageService(prisma as never, {} as never, {} as never);

    // Saturday 12 Dec 2026 (UTC): the current week is complete.
    const days = await service.yearCalendar('u1', new Date('2026-12-12T18:00:00Z'));

    expect(days[0].date).toBe('2025-12-07');
    expect(new Date(`${days[0].date}T00:00:00Z`).getUTCDay()).toBe(0);
    expect(days.at(-1)?.date).toBe('2026-12-12');
    expect(days).toHaveLength(53 * 7);
    expect(days.find((d) => d.date === '2026-12-10')).toEqual({ date: '2026-12-10', runs: 3, aiRuns: 2 });
    expect(days.find((d) => d.date === '2026-12-11')).toEqual({ date: '2026-12-11', runs: 0, aiRuns: 0 });
  });
});
