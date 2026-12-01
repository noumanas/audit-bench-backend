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
    expect(prisma.activityLog.findMany.mock.calls[0][0].where).toEqual({ user: { organizationId: 'org1' } });
    expect(prisma.activityLog.findMany.mock.calls[0][0].select).not.toHaveProperty('ip');
  });

  it('is only for owners and admins of a team', async () => {
    await expect(setup('member').service.activity('u1')).rejects.toThrow(ForbiddenException);
    await expect(setup('owner', null).service.activity('u1')).rejects.toThrow(ForbiddenException);
  });
});
