import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { GithubService } from '../github/github.service';
import { WorkspaceActor, workspaceWhere } from '../common/workspace-scope';
import { deriveRepoKey } from '../common/repo-key';
import { computeDora, DoraMetrics } from './dora';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 500;

/**
 * DORA delivery metrics for the GitHub repositories a workspace reviews.
 * Read live from GitHub with the user's own connection (token or App
 * installation), and cached briefly so reloading the dashboard doesn't
 * spend their API rate limit.
 */
@Injectable()
export class DoraService {
  private readonly cache = new Map<string, { at: number; value: DoraMetrics }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly github: GithubService,
  ) {}

  /** GitHub repositories this workspace has scanned or reviewed PRs on, most recent first. */
  async repos(actor: WorkspaceActor): Promise<string[]> {
    const rows = await this.prisma.scanJob.findMany({
      where: { ...workspaceWhere(actor), sourceType: { in: ['github_repo', 'github_pr'] } },
      select: { sourceName: true, repoRef: true, prContext: true },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const seen = new Set<string>();
    for (const r of rows) {
      const key = deriveRepoKey(r);
      if (key.startsWith('github:')) seen.add(key.slice('github:'.length));
      if (seen.size >= 50) break;
    }
    return [...seen];
  }

  async metrics(actor: WorkspaceActor, repo: string, windowDays: number): Promise<DoraMetrics> {
    if (!REPO.test(repo)) throw new BadRequestException('Choose a GitHub repository as owner/name.');
    const key = `${actor.id}:${repo.toLowerCase()}:${windowDays}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

    const [owner, name] = repo.split('/');
    const auth = await this.github.authFor(actor.id, owner);
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
    const data = await this.github.fetchDeliveryData(auth, owner, name, since);
    const value = computeDora({ repo, windowDays, ...data });

    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }
}
