import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { repoApiPath } from '../common/github-url';
import { gitHostRequestFailed } from '../common/git-host-errors';
import * as crypto from 'crypto';
import pLimit = require('p-limit');
import { PrismaService } from '../prisma/prisma.service';
import { GithubPrDetails, GithubPrFile, GithubPrSummary, GithubRepoSummary } from './github.types';
import { parseAddedLines, parseChangedRanges } from '../common/diff-ranges';
import { PrFeedbackService } from '../pr-feedback/pr-feedback.service';
import {
  PrContext,
  PrFeedback,
  PrFeedbackFinding,
  PrPublisher,
  RepeatStats,
  REVIEW_FOOTER,
} from '../pr-feedback/pr-feedback.types';
import { commentLines, inlineCommentBody } from '../pr-feedback/inline-comment';
import { withoutRepeatFindings } from '../pr-feedback/repeat-findings';
import { TokenCryptoService } from '../common/token-crypto.service';
import { GithubAppAuthService, GithubAuth } from './github-app-auth.service';

export type { GithubAuth };
import { ContributorStat, ScannedFile } from '../analysis/types';
import { extractZip } from '../analysis/file-walker';
import { buildSummaryBody } from '../pr-feedback/summary-comment';
import {
  CHECK_NAME,
  buildCheckRun,
  checkConclusion,
  inProgressCheckRun, progressCheckRun,
  stoppedCheckRun,
} from '../pr-feedback/check-run';
import { GithubPull, fetchCiChecks, refetchIfMergeabilityPending, toPrSnapshot } from '../common/github-pr-snapshot';
import type { DoraDeployment, DoraPullRequest } from '../analytics/dora';
import { WorkspaceActor, workspaceWhere } from '../common/workspace-scope';

/** Pull requests checked per refresh, and how often one person can ask. */
const PR_STATE_REFRESH_LIMIT = 30;
const PR_STATE_REFRESH_COOLDOWN_MS = 60_000;

const GITHUB_API = 'https://api.github.com';
/** Repos larger than this (GitHub reports KB) are reviewed without related-code context. */
const REPO_CONTEXT_MAX_KB = 50 * 1024;

/** How many of a PR's files are downloaded at once. */
const PR_FILE_FETCH_CONCURRENCY = 8;
/** Tries per GitHub file download: the first plus retries after 0.5s and 1s. */
const FILE_FETCH_ATTEMPTS = 3;

/**
 * fetch, retried when the connection drops ("other side closed") or GitHub
 * answers 429/5xx — under parallel downloads these happen now and then and
 * clear up on the next try. Other responses come back as they are.
 */
export async function fetchWithRetry(url: string, init: RequestInit, attempts = FILE_FETCH_ATTEMPTS): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, init);
      if (attempt >= attempts || (res.status < 500 && res.status !== 429)) return res;
      await res.body?.cancel(); // free the connection before retrying
    } catch (err) {
      if (attempt >= attempts) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
  }
}

@Injectable()
export class GithubService implements OnModuleInit, PrPublisher {
  private readonly logger = new Logger(GithubService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly prFeedback: PrFeedbackService,
    private readonly tokenCrypto: TokenCryptoService,
    private readonly appAuth: GithubAppAuthService,
  ) {}

  onModuleInit() {
    this.prFeedback.register('github', this);
  }

  private authHeaders(token: string) {
    return {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-code-auditor',
    };
  }

  private async requireToken(auth: GithubAuth): Promise<string> {
    if (typeof auth !== 'string') return this.appAuth.installationToken(auth.installationId);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: auth } });
    if (!user.githubToken) {
      throw new BadRequestException('Connect a GitHub account first');
    }
    return this.tokenCrypto.decrypt(user.githubToken);
  }

  async connect(userId: string, token: string) {
    const res = await fetch(`${GITHUB_API}/user`, { headers: this.authHeaders(token) });
    if (!res.ok) {
      throw new BadRequestException(
        res.status === 401
          ? 'That GitHub token was rejected — check it has "repo" scope and hasn\'t expired'
          : `GitHub rejected the request (${res.status})`,
      );
    }
    const profile = await res.json();

    await this.prisma.user.update({
      where: { id: userId },
      data: { githubToken: this.tokenCrypto.encrypt(token), githubUsername: profile.login },
    });

    return { username: profile.login as string };
  }

  async disconnect(userId: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { githubToken: null, githubUsername: null },
    });
  }

  async status(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const installations = await this.linkedInstallations(userId);
    return {
      connected: Boolean(user.githubToken) || installations.length > 0,
      username: user.githubUsername,
      // 'app': only the repositories picked when installing the GitHub App are reachable.
      via: user.githubToken ? ('token' as const) : installations.length ? ('app' as const) : null,
      appAccounts: installations.map((i) => i.accountLogin),
    };
  }

  private linkedInstallations(userId: string) {
    return this.prisma.githubInstallation.findMany({
      where: { userId, suspended: false },
      select: { id: true, accountLogin: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * How to reach a repository for this user: their own token when they've
   * connected one, otherwise the GitHub App installation on the repository's
   * account — which only sees the repositories they chose when installing,
   * for people who won't grant access to their whole account.
   */
  async authFor(userId: string, owner: string): Promise<GithubAuth> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { githubToken: true } });
    if (user.githubToken) return userId;
    const installations = await this.linkedInstallations(userId);
    const match = installations.find((i) => i.accountLogin.toLowerCase() === owner.toLowerCase());
    if (match) return { installationId: match.id };
    throw new BadRequestException(
      installations.length
        ? `The Audit Bench Ai GitHub App isn't installed on ${owner}. Install it there and choose this repository, or connect a GitHub token.`
        : 'Connect GitHub first: install the Audit Bench Ai GitHub App on just the repositories you want reviewed, or connect a token.',
    );
  }

  private readonly prStateRefreshedAt = new Map<string, number>();

  /**
   * Asks GitHub where recently reviewed pull requests still marked open now
   * stand, for reviews from before merge/close events were recorded or from
   * repositories without a webhook. Uses each review's own access (token or
   * App installation); a PR it can't reach keeps its last known state. At
   * most once a minute per person, and 30 PRs per run: the ones checked least
   * recently first, so repeated refreshes work through older PRs too instead
   * of re-checking the same newest 30.
   */
  async refreshPullRequestStates(actor: WorkspaceActor): Promise<{ checked: number; updated: number; skipped?: string }> {
    const last = this.prStateRefreshedAt.get(actor.id) ?? 0;
    if (Date.now() - last < PR_STATE_REFRESH_COOLDOWN_MS) return { checked: 0, updated: 0, skipped: 'refreshed recently' };
    this.prStateRefreshedAt.set(actor.id, Date.now());
    const startedAt = new Date();

    const scans = await this.prisma.scanJob.findMany({
      where: {
        // Under AND: the team filter is itself an OR, so a sibling OR key would replace it
        // and load (and spend the GitHub access of) reviews from every workspace.
        AND: [workspaceWhere(actor), { OR: [{ prState: 'open' }, { prState: null }] }],
        sourceType: 'github_pr',
        createdAt: { gte: new Date(Date.now() - 120 * 86_400_000) },
      },
      select: { sourceName: true, prContext: true, userId: true },
      // Never checked first, then the longest since a check: a rotation, not the same newest PRs every time.
      orderBy: [{ prStateAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
      take: 500,
    });
    const seen = new Set<string>();
    const targets = scans.filter((s) => {
      const key = s.sourceName.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, PR_STATE_REFRESH_LIMIT);

    let updated = 0;
    const limit = pLimit(5);
    await Promise.all(
      targets.map((s) =>
        limit(async () => {
          const ctx = s.prContext as { owner?: string; repo?: string; pullNumber?: number } | null;
          const m = /^([^/]+)\/(.+)#(\d+)$/.exec(s.sourceName);
          const owner = ctx?.owner ?? m?.[1];
          const repo = ctx?.repo ?? m?.[2];
          const number = ctx?.pullNumber ?? (m ? Number(m[3]) : undefined);
          if (!owner || !repo || !number) return;
          // This workspace's reviews of this PR only, and only if nothing newer (a reopen
          // or merge webhook) reached them after this refresh began: never overwrite it.
          const where = {
            AND: [
              { sourceType: 'github_pr' as const, sourceName: { equals: s.sourceName, mode: 'insensitive' as const } },
              workspaceWhere(actor),
              { OR: [{ prStateAt: null }, { prStateAt: { lt: startedAt } }] },
            ],
          };
          let state: 'open' | 'merged' | 'closed' | null = null;
          try {
            const token = await this.requireToken(await this.authFor(s.userId, owner));
            const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/${number}`, { headers: this.authHeaders(token) });
            if (res.ok) {
              const pr = (await res.json()) as GithubPull;
              state = pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
            }
          } catch {
            // No access any more (token revoked, App uninstalled): keep the last known state.
          }
          // Stamped as checked either way, so a PR that can't be reached moves to the back of the rotation.
          const { count } = await this.prisma.scanJob.updateMany({
            where,
            data: state ? { prState: state, prStateAt: new Date() } : { prStateAt: new Date() },
          });
          if (state && state !== 'open' && count > 0) updated++;
        }),
      ),
    );
    return { checked: targets.length, updated };
  }

  /** Repositories the user can scan: through their token, or every App installation they've linked. */
  async listReposFor(userId: string): Promise<GithubRepoSummary[]> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { githubToken: true } });
    if (user.githubToken) return this.listRepos(userId);
    const installations = await this.linkedInstallations(userId);
    if (!installations.length) throw new BadRequestException('Connect a GitHub account first');
    const lists = await Promise.all(installations.map((i) => this.listInstallationRepos(i.id)));
    return lists.flat();
  }

  private async listInstallationRepos(installationId: number): Promise<GithubRepoSummary[]> {
    const token = await this.requireToken({ installationId });
    const res = await fetch(`${GITHUB_API}/installation/repositories?per_page=100`, {
      headers: this.authHeaders(token),
    });
    if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
    const body = (await res.json()) as { repositories: any[] };
    return body.repositories.map(toRepoSummary);
  }

  async listRepos(auth: GithubAuth): Promise<GithubRepoSummary[]> {
    const token = await this.requireToken(auth);

    const res = await fetch(
      `${GITHUB_API}/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member`,
      {
        headers: this.authHeaders(token),
      },
    );
    if (!res.ok) {
      throw gitHostRequestFailed('GitHub', res.status);
    }

    const repos = await res.json();
    return repos.map(toRepoSummary);
  }

  async listBranches(auth: GithubAuth, owner: string, repo: string): Promise<string[]> {
    const token = await this.requireToken(auth);

    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/branches?per_page=100`, {
      headers: this.authHeaders(token),
    });
    if (res.status === 404) {
      throw new NotFoundException(`Repository ${owner}/${repo} not found or not accessible with this token`);
    }
    if (!res.ok) {
      throw gitHostRequestFailed('GitHub', res.status);
    }

    const branches: any[] = await res.json();
    return branches.map((b) => b.name as string);
  }

  async listPullRequests(auth: GithubAuth, owner: string, repo: string): Promise<GithubPrSummary[]> {
    const token = await this.requireToken(auth);

    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls?state=open&per_page=100`, {
      headers: this.authHeaders(token),
    });
    if (res.status === 404) {
      throw new NotFoundException(`Repository ${owner}/${repo} not found or not accessible with this token`);
    }
    if (!res.ok) {
      throw gitHostRequestFailed('GitHub', res.status);
    }

    const pulls: any[] = await res.json();
    return pulls.map((p: any): GithubPrSummary => ({
      number: p.number,
      title: p.title,
      headRef: p.head.ref,
      baseRef: p.base.ref,
      draft: Boolean(p.draft),
      updatedAt: p.updated_at,
      htmlUrl: p.html_url,
    }));
  }

  async downloadRepoZip(auth: GithubAuth, owner: string, repo: string, ref?: string): Promise<Buffer> {
    const token = await this.requireToken(auth);

    const path = `${repoApiPath(owner, repo)}/zipball${ref ? `/${encodeURIComponent(ref)}` : ''}`;
    const res = await fetch(`${GITHUB_API}/repos/${path}`, { headers: this.authHeaders(token) });

    if (res.status === 404) {
      throw new NotFoundException(`Repository ${owner}/${repo} not found or not accessible with this token`);
    }
    if (!res.ok) {
      throw new BadRequestException(`GitHub rejected the download (${res.status})`);
    }

    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  /**
   * Aggregated per-contributor commit stats for the repo's whole history —
   * GitHub computes and caches this server-side (weekly commit activity per
   * author), so no local git clone or per-commit walk is needed here. Used
   * to flag talent/bus-factor concentration on a repo scan (see
   * RepositoryService), not on a PR/MR diff review.
   */
  async fetchContributorStats(auth: GithubAuth, owner: string, repo: string): Promise<ContributorStat[]> {
    const token = await this.requireToken(auth);
    const raw = await this.requestContributorStats(token, owner, repo);
    return raw ? mapGithubContributorStats(raw) : [];
  }

  /**
   * GitHub computes contributor stats lazily — a repo with no cached stats
   * yet returns 202 while it works in the background (its own documented
   * behavior, not an error). Retried once after a short delay since this
   * runs inline in a scan request rather than a background job; still 202
   * (or empty/404) after that just means "no stats available yet."
   */
  private async requestContributorStats(token: string, owner: string, repo: string): Promise<unknown[] | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/stats/contributors`, {
        headers: this.authHeaders(token),
      });
      if (res.status === 202) {
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          continue;
        }
        return null;
      }
      if (!res.ok) return null; // best-effort — a scan shouldn't fail over missing contributor stats
      const body = await res.json();
      return Array.isArray(body) ? body : null;
    }
    return null;
  }

  /**
   * Fetches a PR's changed files plus their full content at the PR's head
   * commit, and the line ranges each file's diff actually touched — so a
   * PR review can scope itself to the diff instead of re-reading whole
   * files. Removed files and files GitHub didn't include a patch for
   * (binary, or too large) are skipped — nothing to review there.
   */
  async fetchPrFiles(
    auth: GithubAuth,
    owner: string,
    repo: string,
    pullNumber: number,
    opts: { withSnapshot?: boolean; withRepoContext?: boolean } = {},
  ): Promise<GithubPrDetails> {
    const token = await this.requireToken(auth);

    const prRes = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/${pullNumber}`, {
      headers: this.authHeaders(token),
    });
    if (prRes.status === 404) {
      throw new NotFoundException(`PR #${pullNumber} not found in ${owner}/${repo}, or not accessible with this token`);
    }
    if (!prRes.ok) throw new BadRequestException(`GitHub rejected the request (${prRes.status})`);
    let pr = (await prRes.json()) as GithubPull;
    if (opts.withSnapshot)
      pr = await refetchIfMergeabilityPending(pr, this.authHeaders(token), owner, repo, pullNumber);
    const headSha: string = pr.head.sha;

    const filesRes = await fetch(
      `${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/${pullNumber}/files?per_page=100`,
      {
        headers: this.authHeaders(token),
      },
    );
    if (!filesRes.ok) throw new BadRequestException(`GitHub rejected the request (${filesRes.status})`);
    const rawFiles: any[] = await filesRes.json();

    // The repository snapshot (for caller context) and CI results don't
    // depend on the file contents, so they download while the files do.
    const repoFilesPromise = opts.withRepoContext
      ? this.repoFilesForContext(auth, owner, repo, headSha, pr.base.repo.size)
      : Promise.resolve(undefined);
    const ciPromise = opts.withSnapshot
      ? fetchCiChecks(this.authHeaders(token), owner, repo, headSha)
      : Promise.resolve(undefined);

    // Fetched in parallel, a few at a time: one by one, a PR touching dozens
    // of files waits on dozens of round trips; all at once trips GitHub's
    // secondary rate limits. Order is kept.
    const limit = pLimit(PR_FILE_FETCH_CONCURRENCY);
    const fetched = await Promise.all(
      rawFiles
        .filter((f) => f.status !== 'removed' && f.patch)
        .map((f) =>
          limit(async (): Promise<GithubPrFile | null> => {
            const content = await this.fetchFileContent(token, owner, repo, f.filename, headSha);
            if (content === null) return null;
            return {
              path: f.filename,
              content,
              changedRanges: parseChangedRanges(f.patch),
              addedLines: parseAddedLines(f.patch),
              status: f.status,
            };
          }),
        ),
    );
    const files = fetched.filter((f): f is GithubPrFile => f !== null);

    const snapshot = opts.withSnapshot
      ? toPrSnapshot(
          pr,
          owner,
          repo,
          pullNumber,
          (await ciPromise)!,
          files.length,
          rawFiles.length,
        )
      : undefined;
    const repoFiles = await repoFilesPromise;
    return { files, headSha, url: pr.html_url, headRef: pr.head.ref, baseRef: pr.base.ref, snapshot, repoFiles };
  }

  /**
   * The whole repository at a commit, for showing the AI where changed code
   * is used. Skipped (undefined) for repos over REPO_CONTEXT_MAX_KB or if the
   * download fails: context improves a review but never blocks one.
   */
  async repoFilesForContext(
    auth: GithubAuth,
    owner: string,
    repo: string,
    sha: string,
    sizeKb: number | undefined,
  ): Promise<ScannedFile[] | undefined> {
    if (sizeKb !== undefined && sizeKb > REPO_CONTEXT_MAX_KB) return undefined;
    try {
      return extractZip(await this.downloadRepoZip(auth, owner, repo, sha), 200_000);
    } catch {
      return undefined;
    }
  }

  /** Repo metadata needed to resolve "the ref that was scanned" when none was explicitly given. */
  async getRepoMeta(auth: GithubAuth, owner: string, repo: string): Promise<{ defaultBranch: string }> {
    const token = await this.requireToken(auth);
    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}`, { headers: this.authHeaders(token) });
    if (res.status === 404)
      throw new NotFoundException(`Repository ${owner}/${repo} not found or not accessible with this token`);
    if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
    const data = await res.json();
    return { defaultBranch: data.default_branch };
  }

  /** Fetches a single file's content and blob sha at a given ref — the sha is required to update it. */
  async getFileAtRef(
    auth: GithubAuth,
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<{ content: string; sha: string }> {
    const token = await this.requireToken(auth);
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(
      `${GITHUB_API}/repos/${repoApiPath(owner, repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      {
        headers: this.authHeaders(token),
      },
    );
    if (res.status === 404) throw new NotFoundException(`${path} not found at ${ref}`);
    if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
    const data = await res.json();
    if (data.encoding !== 'base64' || typeof data.content !== 'string') {
      throw new BadRequestException('Unexpected content encoding from GitHub');
    }
    return { content: Buffer.from(data.content, 'base64').toString('utf8'), sha: data.sha };
  }

  async getBranchHeadSha(auth: GithubAuth, owner: string, repo: string, branch: string): Promise<string> {
    const token = await this.requireToken(auth);
    const res = await fetch(
      `${GITHUB_API}/repos/${repoApiPath(owner, repo)}/git/ref/heads/${encodeURIComponent(branch)}`,
      {
        headers: this.authHeaders(token),
      },
    );
    if (!res.ok) throw new BadRequestException(`GitHub rejected resolving branch "${branch}" (${res.status})`);
    const data = await res.json();
    return data.object.sha;
  }

  async createBranch(auth: GithubAuth, owner: string, repo: string, newBranch: string, fromSha: string): Promise<void> {
    const token = await this.requireToken(auth);
    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/git/refs`, {
      method: 'POST',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: `refs/heads/${newBranch}`, sha: fromSha }),
    });
    if (!res.ok) throw new BadRequestException(`GitHub rejected creating branch "${newBranch}" (${res.status})`);
  }

  /** Commits a full-file content update to `branch`. `sha` must be the file's current blob sha on that branch. */
  async commitFileUpdate(
    auth: GithubAuth,
    owner: string,
    repo: string,
    path: string,
    branch: string,
    content: string,
    message: string,
    sha: string,
  ): Promise<string> {
    const token = await this.requireToken(auth);
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/contents/${encodedPath}`, {
      method: 'PUT',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, content: Buffer.from(content, 'utf8').toString('base64'), sha, branch }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new BadRequestException(
        `GitHub rejected the commit (${res.status})${body.message ? `: ${body.message}` : ''}`,
      );
    }
    const data = await res.json();
    return data.commit?.html_url || '';
  }

  async createPullRequest(
    auth: GithubAuth,
    owner: string,
    repo: string,
    title: string,
    head: string,
    base: string,
    body: string,
  ): Promise<{ url: string; number: number }> {
    const token = await this.requireToken(auth);
    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls`, {
      method: 'POST',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, head, base, body }),
    });
    if (!res.ok) {
      const respBody = await res.json().catch(() => ({}));
      throw new BadRequestException(
        `GitHub rejected creating the pull request (${res.status})${respBody.message ? `: ${respBody.message}` : ''}`,
      );
    }
    const data = await res.json();
    return { url: data.html_url, number: data.number };
  }

  private async fetchFileContent(
    token: string,
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<string | null> {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const res = await fetchWithRetry(
      `${GITHUB_API}/repos/${repoApiPath(owner, repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      {
        headers: this.authHeaders(token),
      },
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (data.encoding !== 'base64' || typeof data.content !== 'string') return null;
    return Buffer.from(data.content, 'base64').toString('utf8');
  }

  /** PrPublisher — posts the review (inline comments + summary) and the merge-blocking commit status. */
  async publish(
    userId: string,
    context: Extract<PrContext, { kind: 'github' }>,
    feedback: PrFeedback,
  ): Promise<{ repeats?: RepeatStats }> {
    // Reviews started by the GitHub App post as its bot; the rest as the user.
    const auth: GithubAuth = context.installationId ? { installationId: context.installationId } : userId;
    const token = await this.requireToken(auth);
    if (!context.installationId) feedback = { ...feedback, viaUserAccount: { host: 'github' } };
    const deduped = await this.withoutRepeats(auth, context, feedback);
    feedback = deduped.feedback;
    const result = { repeats: deduped.stats };
    await this.postPrReview(token, context.owner, context.repo, context.pullNumber, context.headSha, feedback);
    // Only a GitHub App can create check runs; a personal token gets the older commit status.
    if (!context.installationId) {
      await this.postCommitStatus(token, context.owner, context.repo, context.headSha, feedback);
      return result;
    }
    try {
      await this.postCheckRun(token, context.owner, context.repo, context.headSha, feedback, context.checkRunId);
    } catch (err) {
      // The review is already on the PR. An app installed without "Checks:
      // write" still gets the verdict to the PR as a commit status, under the
      // same name, so a required "Audit Bench Ai" check is satisfied.
      this.logger.warn(
        `Check run refused on ${context.owner}/${context.repo}, posting a commit status instead: ${(err as Error).message}`,
      );
      const res = await this.postCommitStatus(token, context.owner, context.repo, context.headSha, feedback);
      if (!res.every((r) => r.ok)) {
        throw new Error(`The review was posted, but GitHub refused its pass/fail check. ${(err as Error).message}`);
      }
    }
    return result;
  }

  /**
   * Drops findings already raised on this pull request by an earlier review
   * (see filterRepeatFindings). Best effort: if the earlier comments can't be
   * read, the review posts everything rather than not posting.
   */
  private async withoutRepeats(
    auth: GithubAuth,
    context: Extract<PrContext, { kind: 'github' }>,
    feedback: PrFeedback,
  ): Promise<{ feedback: PrFeedback; stats?: RepeatStats }> {
    if (!feedback.findings.length) return { feedback, stats: { posted: 0, open: 0, dismissed: 0 } };
    try {
      const [comments, threads] = await Promise.all([
        this.listPullReviewComments(auth, context.owner, context.repo, context.pullNumber),
        this.reviewThreadStates(auth, context.owner, context.repo, context.pullNumber),
      ]);
      const deduped = withoutRepeatFindings(feedback, comments, threads);
      const { open, dismissed } = deduped.stats;
      if (open || dismissed) {
        this.logger.log(
          `${context.owner}/${context.repo}#${context.pullNumber}: not repeating ${open} open and ${dismissed} dismissed finding(s)`,
        );
      }
      return deduped;
    } catch (err) {
      this.logger.warn(`Couldn't read earlier review comments, posting all findings: ${(err as Error).message}`);
      return { feedback };
    }
  }

  /**
   * The verdict as a GitHub Check: a pass/fail teams can make a required
   * status check, with each finding as an annotation in "Files changed".
   * Completes the "Reviewing…" check if one was started, otherwise creates one.
   */
  private async postCheckRun(
    token: string,
    owner: string,
    repo: string,
    sha: string,
    feedback: PrFeedback,
    checkRunId?: number,
  ) {
    const body = { ...buildCheckRun(feedback, sha), completed_at: new Date().toISOString() };
    const res = checkRunId
      ? await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/check-runs/${checkRunId}`, {
          method: 'PATCH',
          headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      : await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/check-runs`, {
          method: 'POST',
          headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
    if (!res.ok) throw new Error(explainPostFailure(res.status, await githubErrorMessage(res)));
  }

  /**
   * Shows the review has started: an in-progress check (GitHub App) or a
   * pending commit status (personal token). Returns the check's id to
   * complete later. Best effort: a review never fails because of this.
   */
  async startReviewStatus(auth: GithubAuth, owner: string, repo: string, sha: string): Promise<number | undefined> {
    try {
      const token = await this.requireToken(auth);
      if (typeof auth !== 'string') {
        const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/check-runs`, {
          method: 'POST',
          headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
          body: JSON.stringify(inProgressCheckRun(sha)),
        });
        return res.ok ? ((await res.json()) as { id: number }).id : undefined;
      }
      await this.postStatuses(token, owner, repo, sha, {
        state: 'pending',
        description: 'Audit Bench Ai is reviewing this commit…',
      });
    } catch (err) {
      // Status is a courtesy; the review itself carries on.
    }
    return undefined;
  }

  /** PrPublisher.progress: how many files are done, on the in-progress check (GitHub App reviews only). */
  async progress(userId: string, context: Extract<PrContext, { kind: 'github' }>, done: number, total: number): Promise<void> {
    if (!context.checkRunId) return;
    const auth: GithubAuth = context.installationId ? { installationId: context.installationId } : userId;
    const token = await this.requireToken(auth);
    await fetch(`${GITHUB_API}/repos/${repoApiPath(context.owner, context.repo)}/check-runs/${context.checkRunId}`, {
      method: 'PATCH',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(progressCheckRun(done, total)),
    });
  }

  /** PrPublisher.fail: a review couldn't finish, so close its "reviewing…" status (never blocks a merge). */
  async fail(userId: string, context: Extract<PrContext, { kind: 'github' }>, reason: string): Promise<void> {
    await this.stopReviewStatus(
      context.installationId ? { installationId: context.installationId } : userId,
      context.owner,
      context.repo,
      context.headSha,
      reason,
      context.checkRunId,
    );
  }

  async stopReviewStatus(
    auth: GithubAuth,
    owner: string,
    repo: string,
    sha: string,
    reason: string,
    checkRunId?: number,
  ): Promise<void> {
    const token = await this.requireToken(auth);
    if (checkRunId) {
      await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/check-runs/${checkRunId}`, {
        method: 'PATCH',
        headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify(stoppedCheckRun(reason)),
      });
    } else if (typeof auth === 'string') {
      // "success", not "error": a review that couldn't finish never blocks a merge.
      await this.postStatuses(token, owner, repo, sha, { state: 'success', description: reason.slice(0, 140) });
    }
  }

  /**
   * Posts a review with a given token — Audit Bench Ai's own account, for a
   * free public review the PR's author asked for. No commit status: that
   * needs write access the account doesn't have on other people's repos.
   */
  async postReviewWithToken(
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    headSha: string,
    feedback: PrFeedback,
  ): Promise<void> {
    await this.postPrReview(token, owner, repo, pullNumber, headSha, feedback);
  }

  private async postPrReview(
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    headSha: string,
    feedback: PrFeedback,
  ): Promise<void> {
    const comments = feedback.findings
      .map((f) => ({ f, at: commentLines(f, feedback.changedRanges?.[f.path]) }))
      .filter((c): c is { f: PrFeedbackFinding; at: { start: number; end: number } } => c.at !== null)
      .slice(0, 50) // GitHub review payloads get unreliable well past this
      .map(({ f, at }) => ({
        path: f.path,
        // A range shows as "Comment on lines +start to +end" with the code above it.
        ...(at.end > at.start ? { start_line: at.start, start_side: 'RIGHT' } : {}),
        line: at.end,
        side: 'RIGHT',
        body: inlineCommentBody(f, { at, viaUserAccount: Boolean(feedback.viaUserAccount) }),
      }));

    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/${pullNumber}/reviews`, {
      method: 'POST',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commit_id: headSha,
        body: buildSummaryBody(feedback, { posted: comments.length, headSha }),
        event: 'COMMENT',
        comments,
      }),
    });

    if (res.ok) return;
    const reviewError = await githubErrorMessage(res);
    // A single out-of-diff line invalidates the whole batch — fall back to
    // a plain summary-only comment so the PR still gets *something* useful.
    const fallback = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/issues/${pullNumber}/comments`, {
      method: 'POST',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: buildSummaryBody(feedback, { posted: 0, headSha }) }),
    });
    if (fallback.ok) return;
    throw new Error(explainPostFailure(fallback.status, (await githubErrorMessage(fallback)) || reviewError));
  }

  private async postCommitStatus(
    token: string,
    owner: string,
    repo: string,
    sha: string,
    feedback: PrFeedback,
  ): Promise<Response[]> {
    return this.postStatuses(token, owner, repo, sha, commitStatusFor(feedback));
  }

  /**
   * Posts a commit status under both names: "Audit Bench Ai", the name the
   * GitHub App's check uses and the docs tell teams to require, and the
   * pre-rebrand "audit/bench", which existing required-check rules key off of.
   */
  private async postStatuses(
    token: string,
    owner: string,
    repo: string,
    sha: string,
    status: { state: 'pending' | 'success' | 'failure'; description: string },
  ): Promise<Response[]> {
    return Promise.all(
      [CHECK_NAME, 'audit/bench'].map((context) =>
        fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/statuses/${sha}`, {
          method: 'POST',
          headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...status, context }),
        }),
      ),
    );
  }

  /** Whether the user's own connected token can push to the repository (a maintainer, not just a reader). */
  async canPushTo(userId: string, owner: string, repo: string): Promise<boolean> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.githubToken) return false;
    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}`, {
      headers: this.authHeaders(this.tokenCrypto.decrypt(user.githubToken)),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { permissions?: { push?: boolean; maintain?: boolean; admin?: boolean } };
    return Boolean(body.permissions?.push || body.permissions?.maintain || body.permissions?.admin);
  }

  /**
   * Opens a new inline thread on lines `start`..`end` of the PR's head
   * commit (they must be changed lines). Returns the comment's link.
   */
  async createReviewComment(
    auth: GithubAuth,
    owner: string,
    repo: string,
    pullNumber: number,
    opts: { commitId: string; path: string; start: number; end: number; body: string },
  ): Promise<{ id: number; htmlUrl: string }> {
    const token = await this.requireToken(auth);
    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/${pullNumber}/comments`, {
      method: 'POST',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: opts.body,
        commit_id: opts.commitId,
        path: opts.path,
        line: opts.end,
        side: 'RIGHT',
        ...(opts.end > opts.start ? { start_line: opts.start, start_side: 'RIGHT' } : {}),
      }),
    });
    if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
    const data = (await res.json()) as { id: number; html_url: string };
    return { id: data.id, htmlUrl: data.html_url };
  }

  /** One inline review comment. */
  async getReviewComment(
    auth: GithubAuth,
    owner: string,
    repo: string,
    commentId: number,
  ): Promise<GithubReviewComment> {
    const token = await this.requireToken(auth);
    const res = await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/comments/${commentId}`, {
      headers: this.authHeaders(token),
    });
    if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
    return (await res.json()) as GithubReviewComment;
  }

  /** Every inline review comment on a PR, with its reaction counts. */
  async listPullReviewComments(
    auth: GithubAuth,
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<GithubReviewComment[]> {
    const token = await this.requireToken(auth);
    const all: GithubReviewComment[] = [];
    for (let page = 1; page <= 5; page++) {
      const res = await fetch(
        `${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/${pullNumber}/comments?per_page=100&page=${page}`,
        { headers: this.authHeaders(token) },
      );
      if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
      const batch = (await res.json()) as GithubReviewComment[];
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  /** Each inline thread on a PR, keyed by its first comment's id: resolved, and outdated (the code it was on changed). */
  async reviewThreadStates(
    auth: GithubAuth,
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<Map<number, { resolved: boolean; outdated: boolean }>> {
    const token = await this.requireToken(auth);
    const res = await fetch(`${GITHUB_API}/graphql`, {
      method: 'POST',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: `query($owner: String!, $repo: String!, $number: Int!) {
          repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
            reviewThreads(first: 100) { nodes { isResolved isOutdated comments(first: 1) { nodes { databaseId } } } }
          } } }`,
        variables: { owner, repo, number: pullNumber },
      }),
    });
    const states = new Map<number, { resolved: boolean; outdated: boolean }>();
    if (!res.ok) return states;
    const body = (await res.json()) as { data?: any };
    for (const t of body.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []) {
      const id = t.comments?.nodes?.[0]?.databaseId;
      if (id) states.set(id, { resolved: Boolean(t.isResolved), outdated: Boolean(t.isOutdated) });
    }
    return states;
  }

  /**
   * What the DORA metrics need for one repository: production-relevant
   * deployments and the pull requests merged into the default branch since
   * `since` (each with its first commit's date). Pages back only as far as
   * the window, capped so one dashboard load stays a handful of API calls.
   */
  async fetchDeliveryData(
    auth: GithubAuth,
    owner: string,
    repo: string,
    since: Date,
  ): Promise<{ deployments: DoraDeployment[]; pullRequests: DoraPullRequest[] }> {
    const token = await this.requireToken(auth);
    const gql = async (query: string, variables: Record<string, unknown>) => {
      const res = await fetch(`${GITHUB_API}/graphql`, {
        method: 'POST',
        headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
      const body = (await res.json()) as { data?: any; errors?: Array<{ message: string }> };
      if (!body.data?.repository) {
        throw new BadRequestException(body.errors?.[0]?.message ?? `Couldn't read ${owner}/${repo} on GitHub.`);
      }
      return body.data.repository;
    };
    const after = (iso: string) => Date.parse(iso) >= since.getTime();

    const deployments: DoraDeployment[] = [];
    let defaultBranch = 'main';
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const r = await gql(
        `query($owner: String!, $repo: String!, $after: String) { repository(owner: $owner, name: $repo) {
          defaultBranchRef { name }
          deployments(first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes { createdAt environment statuses(first: 10) { nodes { state createdAt } } }
          } } }`,
        { owner, repo, after: cursor },
      );
      defaultBranch = r.defaultBranchRef?.name ?? defaultBranch;
      const nodes: any[] = r.deployments?.nodes ?? [];
      for (const d of nodes) {
        if (after(d.createdAt)) {
          deployments.push({ createdAt: d.createdAt, environment: d.environment ?? '', statuses: d.statuses?.nodes ?? [] });
        }
      }
      if (!r.deployments?.pageInfo?.hasNextPage || nodes.some((d) => !after(d.createdAt))) break;
      cursor = r.deployments.pageInfo.endCursor;
    }

    const pullRequests: DoraPullRequest[] = [];
    cursor = null;
    for (let page = 0; page < 5; page++) {
      // Ordered by last update: anything merged in the window was updated in it, so stop at the first older one.
      const r = await gql(
        `query($owner: String!, $repo: String!, $base: String!, $after: String) { repository(owner: $owner, name: $repo) {
          pullRequests(states: MERGED, baseRefName: $base, first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes { number title headRefName createdAt mergedAt updatedAt commits(first: 1) { nodes { commit { authoredDate } } } }
          } } }`,
        { owner, repo, base: defaultBranch, after: cursor },
      );
      const nodes: any[] = r.pullRequests?.nodes ?? [];
      for (const p of nodes) {
        if (p.mergedAt && after(p.mergedAt)) {
          pullRequests.push({
            number: p.number,
            title: p.title,
            headRefName: p.headRefName,
            createdAt: p.createdAt,
            mergedAt: p.mergedAt,
            firstCommitAt: p.commits?.nodes?.[0]?.commit?.authoredDate ?? null,
          });
        }
      }
      if (!r.pullRequests?.pageInfo?.hasNextPage || nodes.some((p) => !after(p.updatedAt))) break;
      cursor = r.pullRequests.pageInfo.endCursor;
    }
    return { deployments, pullRequests };
  }

  /** Every comment in one inline thread — the root and its replies — oldest first. */
  async listReviewThread(
    auth: GithubAuth,
    owner: string,
    repo: string,
    pullNumber: number,
    rootId: number,
  ): Promise<GithubReviewComment[]> {
    const token = await this.requireToken(auth);
    const thread: GithubReviewComment[] = [];
    for (let page = 1; page <= 5; page++) {
      const res = await fetch(
        `${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/${pullNumber}/comments?per_page=100&page=${page}`,
        { headers: this.authHeaders(token) },
      );
      if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
      const batch = (await res.json()) as GithubReviewComment[];
      thread.push(...batch.filter((c) => c.id === rootId || c.in_reply_to_id === rootId));
      if (batch.length < 100) break;
    }
    return thread.sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  /** Answers inside an inline thread, under its root comment. */
  async replyToReviewComment(
    auth: GithubAuth,
    owner: string,
    repo: string,
    pullNumber: number,
    rootId: number,
    body: string,
  ): Promise<void> {
    const token = await this.requireToken(auth);
    const res = await fetch(
      `${GITHUB_API}/repos/${repoApiPath(owner, repo)}/pulls/${pullNumber}/comments/${rootId}/replies`,
      {
        method: 'POST',
        headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
      },
    );
    if (!res.ok) throw gitHostRequestFailed('GitHub', res.status);
  }

  /**
   * Marks the thread rooted at `rootId` resolved. Only GitHub's GraphQL API
   * can do this. Best effort: it needs write access to the repository, so on
   * a repo the user doesn't own the thread simply stays open.
   */
  async resolveReviewThread(
    auth: GithubAuth,
    owner: string,
    repo: string,
    pullNumber: number,
    rootId: number,
  ): Promise<boolean> {
    const token = await this.requireToken(auth);
    const graphql = async (query: string, variables: Record<string, unknown>) => {
      const res = await fetch(`${GITHUB_API}/graphql`, {
        method: 'POST',
        headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      return res.ok ? ((await res.json()) as { data?: any; errors?: unknown[] }) : { errors: [res.status] };
    };
    const found = await graphql(
      `
        query ($owner: String!, $repo: String!, $number: Int!) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              reviewThreads(first: 100) {
                nodes {
                  id
                  isResolved
                  comments(first: 1) {
                    nodes {
                      databaseId
                    }
                  }
                }
              }
            }
          }
        }
      `,
      { owner, repo, number: pullNumber },
    );
    const threads: Array<{ id: string; isResolved: boolean; comments: { nodes: Array<{ databaseId: number }> } }> =
      found.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
    const thread = threads.find((t) => t.comments.nodes[0]?.databaseId === rootId);
    if (!thread) return false;
    if (thread.isResolved) return true;
    const done = await graphql(
      `
        mutation ($id: ID!) {
          resolveReviewThread(input: { threadId: $id }) {
            thread {
              isResolved
            }
          }
        }
      `,
      { id: thread.id },
    );
    return Boolean(done.data?.resolveReviewThread?.thread?.isResolved);
  }

  /** Used by the webhook receiver to reply to an @-mention on a PR thread. */
  async postIssueComment(
    auth: GithubAuth,
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
  ): Promise<void> {
    const token = await this.requireToken(auth);
    await fetch(`${GITHUB_API}/repos/${repoApiPath(owner, repo)}/issues/${issueNumber}/comments`, {
      method: 'POST',
      headers: { ...this.authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    });
  }

  /** GitHub signs webhook deliveries with `X-Hub-Signature-256: sha256=<hmac>` over the raw body. */
  static verifyWebhookSignature(secret: string, rawBody: Buffer, signatureHeader: string | undefined): boolean {
    if (!signatureHeader?.startsWith('sha256=')) return false;
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const provided = signatureHeader.slice('sha256='.length);
    const expectedBuf = Buffer.from(expected, 'hex');
    const providedBuf = Buffer.from(provided, 'hex');
    return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
  }
}

/**
 * Pure mapping from GitHub's `/stats/contributors` response shape into
 * ContributorStat[] — exported standalone so the mapping logic (weekly
 * bucket summing, last-active-week lookup) is unit-testable without a live
 * token/HTTP call. `author` is null on GitHub's side when a commit's email
 * doesn't match any GitHub account; those are grouped under 'unknown'
 * rather than dropped, since the commits/lines still count toward risk.
 */
export function mapGithubContributorStats(raw: unknown[]): ContributorStat[] {
  return raw
    .filter((entry): entry is Record<string, any> => Boolean(entry) && typeof (entry as any).total === 'number')
    .map((entry): ContributorStat => {
      const weeks: Array<{ w: number; a: number; d: number; c: number }> = Array.isArray(entry.weeks)
        ? entry.weeks
        : [];
      const additions = weeks.reduce((sum, w) => sum + (w.a || 0), 0);
      const deletions = weeks.reduce((sum, w) => sum + (w.d || 0), 0);
      const lastActiveWeek = [...weeks].reverse().find((w) => (w.c || 0) > 0);
      return {
        author: entry.author?.login || 'unknown',
        commits: entry.total,
        additions,
        deletions,
        lastCommitAt: lastActiveWeek ? new Date(lastActiveWeek.w * 1000).toISOString() : null,
      };
    })
    .sort((a, b) => b.commits - a.commits);
}

async function githubErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string };
    return body.message ?? '';
  } catch {
    return '';
  }
}

/** Turns GitHub's refusal into what the user should do about it. */
export function explainPostFailure(status: number, message: string): string {
  const base = `GitHub refused the comment (${status}${message ? `: ${message}` : ''}).`;
  if (/personal access token/i.test(message)) {
    return `${base} Fine-grained tokens can only comment on repositories they were granted access to. To comment on other people's public repositories, reconnect GitHub with a classic token that has the public_repo scope.`;
  }
  if (/not accessible by integration/i.test(message)) {
    return `${base} The Audit Bench Ai GitHub App is missing a permission on this repository. In the app's settings set Pull requests and Checks to "Read and write", then accept the new permissions on the installation (GitHub → Settings → Applications → Audit Bench Ai → Review request).`;
  }
  if (status === 401) return `${base} The GitHub token has expired or been revoked; reconnect GitHub with a new token.`;
  if (status === 403 && /locked|limited/i.test(message))
    return `${base} The conversation is locked or limited to collaborators.`;
  if (status === 403 || status === 404) {
    return `${base} The token can't write to this repository. Check its scopes (repo or public_repo) and that it can access the repository.`;
  }
  return base;
}

/**
 * do_not_ship blocks merge under branch protection; needs_work is reported
 * (visible in the check + inline comments) but doesn't block, since most
 * findings at that severity are worth a human judgment call rather than a
 * hard gate.
 */
function commitStatusFor(feedback: PrFeedback): { state: 'success' | 'failure'; description: string } {
  // Same gate as the GitHub App's check: critical issues, or anything that makes the PR "not ready".
  if (checkConclusion(feedback) === 'failure') {
    return { state: 'failure', description: 'Audit Bench Ai found blocking issues — see review comments' };
  }
  if (feedback.verdict === 'needs_work') {
    return { state: 'success', description: 'Audit Bench Ai found issues worth reviewing' };
  }
  return { state: 'success', description: 'Audit Bench Ai found no issues' };
}

/** The parts of an inline review comment the reply agent reads. */
export interface GithubReviewComment {
  id: number;
  in_reply_to_id?: number;
  body: string;
  path: string;
  /** Null once the commented lines changed in a later push ("outdated"). */
  line: number | null;
  start_line: number | null;
  original_line: number | null;
  original_start_line: number | null;
  created_at: string;
  user: { login: string } | null;
  /** GitHub's reaction summary; "+1", "-1" and "eyes" are 👍, 👎 and 👀. */
  reactions?: { '+1'?: number; '-1'?: number; eyes?: number };
}

export { buildSummaryBody };

function toRepoSummary(r: any): GithubRepoSummary {
  return {
    id: r.id,
    owner: r.owner.login,
    name: r.name,
    fullName: r.full_name,
    private: r.private,
    description: r.description,
    defaultBranch: r.default_branch,
    updatedAt: r.updated_at,
    htmlUrl: r.html_url,
  };
}
