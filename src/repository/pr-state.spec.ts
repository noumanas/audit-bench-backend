import { RepositoryService } from './repository.service';
import { githubPrState } from '../webhooks/webhooks.service';
import { GithubService } from '../github/github.service';

// Same as pipeline.service.spec: the real Stage 1 module loads prettier's ESM-only build, which Jest can't run.
jest.mock('../audit/stage1/run-stage1', () => ({ runStage1: jest.fn() }));

describe('RepositoryService.markPullRequestState', () => {
  const setup = () => {
    const prisma = { scanJob: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) } };
    const args = [prisma, null, null, null, null, null, null, null] as never[];
    return { prisma, service: new (RepositoryService as unknown as new (...a: never[]) => RepositoryService)(...args) };
  };

  it('finds GitHub and Bitbucket reviews by name, ignoring case', async () => {
    const { prisma, service } = setup();
    await expect(service.markPullRequestState({ sourceType: 'github_pr', sourceName: 'Acme/API#12' }, 'merged')).resolves.toBe(2);
    expect(prisma.scanJob.updateMany.mock.calls[0][0]).toMatchObject({
      where: { sourceType: 'github_pr', sourceName: { equals: 'Acme/API#12', mode: 'insensitive' } },
      data: { prState: 'merged' },
    });
  });

  it('finds GitLab reviews by project and merge request, since their names differ', async () => {
    const { prisma, service } = setup();
    await service.markPullRequestState({ sourceType: 'gitlab_mr', projectId: 42, mrIid: 7 }, 'closed');
    const where = prisma.scanJob.updateMany.mock.calls[0][0].where;
    expect(where.sourceType).toBe('gitlab_mr');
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
});
