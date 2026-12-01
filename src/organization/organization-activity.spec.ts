import { ForbiddenException } from '@nestjs/common';
import { OrganizationService } from './organization.service';

const member = { email: 'dev@acme.io', name: 'Dev' };

function setup(orgRole: string, organizationId: string | null = 'org1') {
  const prisma = {
    user: { findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'u1', organizationId, orgRole }) },
    activityLog: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'a1', type: 'login', method: 'github', countryCode: 'PK', createdAt: new Date('2026-12-01T10:00:00Z'), user: member },
      ]),
    },
    scanJob: {
      findMany: jest.fn().mockResolvedValue([
        { id: 's1', sourceType: 'github_pr', sourceName: 'acme/api #12', status: 'completed', createdAt: new Date('2026-12-01T11:00:00Z'), user: member },
      ]),
    },
    audit: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return { prisma, service: new OrganizationService(prisma as never, {} as never, {} as never) };
}

describe('OrganizationService.activity', () => {
  it('merges sign-ins and reviews for the team, newest first, without network details', async () => {
    const { prisma, service } = setup('admin');
    const log = await service.activity('u1');
    expect(log.map((e) => [e.kind, e.target, e.detail])).toEqual([
      ['pr_review', 'acme/api #12', 'completed'],
      ['login', null, 'github · PK'],
    ]);
    // Filtered by the team stamped on each event, not the member's current team.
    expect(prisma.activityLog.findMany.mock.calls[0][0].where).toEqual({ organizationId: 'org1' });
    expect(prisma.activityLog.findMany.mock.calls[0][0].select).not.toHaveProperty('ip');
  });

  it('is only for owners and admins of a team', async () => {
    await expect(setup('member').service.activity('u1')).rejects.toThrow(ForbiddenException);
    await expect(setup('owner', null).service.activity('u1')).rejects.toThrow(ForbiddenException);
  });
});

describe('ActivityService.log stamps the team at the time', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ActivityService } = require('../activity/activity.service') as typeof import('../activity/activity.service');
  const setup = (user: unknown) => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(user) },
      activityLog: { create: jest.fn().mockResolvedValue(undefined) },
    };
    return { prisma, service: new ActivityService(prisma as never, { get: () => undefined } as never, {} as never) };
  };

  it('records the team the member is in when the event happens', async () => {
    const { prisma, service } = setup({ organizationId: 'org1' });
    await service.log({ type: 'login', userId: 'u1' } as never);
    expect(prisma.activityLog.create.mock.calls[0][0].data).toMatchObject({ organizationId: 'org1', userId: 'u1' });
  });

  it('records no team for a personal account or a failed sign-in', async () => {
    const personal = setup({ organizationId: null });
    await personal.service.log({ type: 'login', userId: 'u1' } as never);
    expect(personal.prisma.activityLog.create.mock.calls[0][0].data.organizationId).toBeNull();
    const failed = setup(null);
    await failed.service.log({ type: 'login_failed', email: 'x@y.z' } as never);
    expect(failed.prisma.user.findUnique).not.toHaveBeenCalled();
    expect(failed.prisma.activityLog.create.mock.calls[0][0].data.organizationId).toBeNull();
  });
});
