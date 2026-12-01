import { RepositoryService } from './repository.service';
import { githubPrState } from '../webhooks/webhooks.service';
import { GithubService } from '../github/github.service';

// Same as pipeline.service.spec: the real Stage 1 module loads prettier's ESM-only build, which Jest can't run.
jest.mock('../audit/stage1/run-stage1', () => ({ runStage1: jest.fn() }));

describe('RepositoryService.markPullRequestState', () => {
  const owner = { id: 'u1', organizationId: 'org1' };
  const setup = () => {
    const prisma = { scanJob: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) } };
    const args = [prisma, null, null, null, null, null, null, null] as never[];
    return { prisma, service: new (RepositoryService as unknown as new (...a: never[]) => RepositoryService)(...args) };
  };

  it('finds GitHub and Bitbucket reviews by name, ignoring case', async () => {
    const { prisma, service } = setup();
    await expect(service.markPullRequestState({ sourceType: 'github_pr', sourceName: 'Acme/API#12' }, 'merged', owner)).resolves.toBe(2);
    const { where, data } = prisma.scanJob.updateMany.mock.calls[0][0];
    expect(where.AND[0]).toEqual({ sourceType: 'github_pr', sourceName: { equals: 'Acme/API#12', mode: 'insensitive' } });
    expect(data).toMatchObject({ prState: 'merged' });
  });

  // Reported by a reviewer: a webhook config is first-come, so an event must only touch its owner's reviews.
  it("only updates the reviews of the workspace that owns the webhook", async () => {
    const { prisma, service } = setup();
    await service.markPullRequestState({ sourceType: 'github_pr', sourceName: 'victim/acme-api#3' }, 'closed', owner);
    expect(prisma.scanJob.updateMany.mock.calls[0][0].where.AND[1]).toEqual({
      OR: [{ organizationId: 'org1' }, { userId: 'u1', organizationId: null }],
    });
  });

  it('finds GitLab reviews by project and merge request, since their names differ', async () => {
    const { prisma, service } = setup();
    await service.markPullRequestState({ sourceType: 'gitlab_mr', projectId: 42, mrIid: 7 }, 'closed', owner);
    const where = prisma.scanJob.updateMany.mock.calls[0][0].where;
    expect(where.AND[0].sourceType).toBe('gitlab_mr');
    expect(JSON.stringify(where)).toContain('"mrIid"');
    expect(JSON.stringify(where)).toContain('"42"');
  });
});

describe('githubPrState', () => {
  it('maps GitHub pull request actions to where the PR stands', () => {
    expect(githubPrState({ action: 'closed', pull_request: { merged: true } })).toBe('merged');
    expect(githubPrState({ action: 'closed', pull_request: { merged: false } })).toBe('closed');
    expect(githubPrState({ action: 'reopened', pull_request: {} })).toBe('open');
    expect(githubPrState({ action: 'synchronize', pull_request: {} })).toBeNull();
  });
});

describe('GithubService.refreshPullRequestStates', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('asks GitHub once per open pull request, updates the closed ones, and then cools down', async () => {
    const prisma = {
      user: { findUniqueOrThrow: jest.fn().mockResolvedValue({ githubToken: 'enc' }) },
      scanJob: {
        findMany: jest.fn().mockResolvedValue([
          { sourceName: 'acme/api#1', prContext: { owner: 'acme', repo: 'api', pullNumber: 1 }, userId: 'u1' },
          { sourceName: 'acme/api#1', prContext: { owner: 'acme', repo: 'api', pullNumber: 1 }, userId: 'u1' },
          { sourceName: 'acme/api#2', prContext: null, userId: 'u1' },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new GithubService(prisma as never, {} as never, { decrypt: () => 'token' } as never, {} as never);
    jest.spyOn(service as unknown as { requireToken: () => Promise<string> }, 'requireToken').mockResolvedValue('token');
    global.fetch = jest.fn(async (url: string) => ({
      ok: true,
      json: async () => (String(url).endsWith('/pulls/1') ? { state: 'closed', merged: true } : { state: 'open', merged: false }),
    })) as never;

    const result = await service.refreshPullRequestStates({ id: 'u1', organizationId: null });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ checked: 2, updated: 1 });
    expect(prisma.scanJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ prState: 'merged' }) }),
    );
    await expect(service.refreshPullRequestStates({ id: 'u1', organizationId: null })).resolves.toMatchObject({ skipped: 'refreshed recently' });
  });

  // Reported by a reviewer: always checking the newest 30 meant older merged PRs were never reached.
  it('checks the least recently checked first, and moves an unreachable PR to the back', async () => {
    const prisma = {
      user: { findUniqueOrThrow: jest.fn().mockResolvedValue({ githubToken: 'enc' }) },
      scanJob: {
        findMany: jest.fn().mockResolvedValue([{ sourceName: 'acme/api#3', prContext: { owner: 'acme', repo: 'api', pullNumber: 3 }, userId: 'u1' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new GithubService(prisma as never, {} as never, {} as never, {} as never);
    jest.spyOn(service as unknown as { requireToken: () => Promise<string> }, 'requireToken').mockResolvedValue('token');
    global.fetch = jest.fn(async () => ({ ok: false, json: async () => ({}) })) as never;

    await service.refreshPullRequestStates({ id: 'u2', organizationId: 'org1' });
    expect(prisma.scanJob.findMany.mock.calls[0][0].orderBy[0]).toEqual({ prStateAt: { sort: 'asc', nulls: 'first' } });
    const { where, data } = prisma.scanJob.updateMany.mock.calls[0][0];
    expect(data).not.toHaveProperty('prState');
    expect(data.prStateAt).toBeInstanceOf(Date);
    expect(where.AND[1]).toEqual({ OR: [{ organizationId: 'org1' }, { userId: 'u2', organizationId: null }] });
  });

  // Reported by a reviewer: for a team member, the state filter replaced the team filter.
  it('keeps the team filter when choosing which pull requests to check', async () => {
    const prisma = {
      user: { findUniqueOrThrow: jest.fn() },
      scanJob: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
    };
    const service = new GithubService(prisma as never, {} as never, {} as never, {} as never);
    await service.refreshPullRequestStates({ id: 'u3', organizationId: 'org9' });
    const where = prisma.scanJob.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual([
      { OR: [{ organizationId: 'org9' }, { userId: 'u3', organizationId: null }] },
      { OR: [{ prState: 'open' }, { prState: null }] },
    ]);
    expect(where).not.toHaveProperty('OR');
  });

  // Reported by a reviewer: a refresh that read "closed" could overwrite a reopen that arrived meanwhile.
  it('never overwrites a state recorded after the refresh began', async () => {
    const prisma = {
      user: { findUniqueOrThrow: jest.fn().mockResolvedValue({ githubToken: 'enc' }) },
      scanJob: {
        findMany: jest.fn().mockResolvedValue([{ sourceName: 'acme/api#5', prContext: { owner: 'acme', repo: 'api', pullNumber: 5 }, userId: 'u4' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const service = new GithubService(prisma as never, {} as never, {} as never, {} as never);
    jest.spyOn(service as unknown as { requireToken: () => Promise<string> }, 'requireToken').mockResolvedValue('token');
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ state: 'closed', merged: false }) })) as never;
    const before = Date.now();
    const result = await service.refreshPullRequestStates({ id: 'u4', organizationId: null });
    const guard = prisma.scanJob.updateMany.mock.calls[0][0].where.AND[2];
    expect(guard.OR[0]).toEqual({ prStateAt: null });
    expect(guard.OR[1].prStateAt.lt.getTime()).toBeGreaterThanOrEqual(before);
    // The update matched nothing (a reopen got there first), so nothing counts as updated.
    expect(result.updated).toBe(0);
  });
});

// Reported by a reviewer: GitLab and Bitbucket reviews of a merged or closed request started as open.
describe('host pull request states', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { gitlabMrState, bitbucketPrState } = require('../common/merge-readiness') as typeof import('../common/merge-readiness');
  it('reads GitLab and Bitbucket states as open, merged or closed', () => {
    expect([gitlabMrState('opened'), gitlabMrState('merged'), gitlabMrState('closed'), gitlabMrState('locked')]).toEqual(['open', 'merged', 'closed', 'open']);
    expect([bitbucketPrState('OPEN'), bitbucketPrState('MERGED'), bitbucketPrState('DECLINED'), bitbucketPrState('SUPERSEDED')]).toEqual([
      'open',
      'merged',
      'closed',
      'closed',
    ]);
  });
});
