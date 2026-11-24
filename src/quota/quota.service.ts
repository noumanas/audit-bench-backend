import { ForbiddenException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { deriveRepoKey } from '../common/repo-key';
import { isPlanExpired } from '../common/plan-expiry';

/** Repository scans (not PR/MR reviews) — what monthlyRepoScanLimit counts. */
const REPO_SCAN_SOURCE_TYPES = ['zip', 'github_repo', 'gitlab_repo', 'bitbucket_repo'] as const;

/** How long the quota check-and-create transaction may wait to start, and run. */
const QUOTA_TX_MAX_WAIT_MS = 10_000;
const QUOTA_TX_TIMEOUT_MS = 20_000;

/** Either the top-level client or a client scoped to an in-flight transaction. */
type Db = Prisma.TransactionClient;

function startOfDay(d = new Date()): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function startOfNextDay(d = new Date()): Date {
  const s = startOfDay(d);
  s.setDate(s.getDate() + 1);
  return s;
}

function startOfMonth(d = new Date()): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function startOfNextMonth(d = new Date()): Date {
  const s = startOfMonth(d);
  s.setMonth(s.getMonth() + 1);
  return s;
}

/** Plans that include DORA delivery metrics and the compliance evidence report. */
export function hasTeamInsights(planSlug: string): boolean {
  return planSlug === 'team' || planSlug === 'enterprise';
}

@Injectable()
export class QuotaService {
  constructor(private readonly prisma: PrismaService) {}

  private loadUserWithPlan(db: Db, userId: string) {
    return db.user.findUniqueOrThrow({
      where: { id: userId },
      include: { plan: true, organization: { include: { plan: true } } },
    });
  }

  /**
   * A user in an organization draws from the org's pooled plan/quota, not
   * their own — their personal `plan` becomes dormant the moment they join
   * a team (see AuthService/UsersService, which still keep it up to date so
   * it's ready to use again if they ever leave).
   *
   * A paid plan past its `planExpiresAt` is treated as Free right away,
   * before PlanExpiryService gets round to switching the row itself, so an
   * expired account never gets an extra hour of paid limits.
   */
  private async effectivePlan(
    db: Db,
    user: Awaited<ReturnType<QuotaService['loadUserWithPlan']>>,
  ): Promise<Awaited<ReturnType<QuotaService['loadUserWithPlan']>>['plan']> {
    const owner = user.organization ?? user;
    if (isPlanExpired(owner.planExpiresAt) && owner.plan.slug !== 'free') {
      return db.plan.findUniqueOrThrow({ where: { slug: 'free' } });
    }
    return owner.plan;
  }

  private scopeOf(user: { id: string; organizationId: string | null }) {
    return user.organizationId ? { organizationId: user.organizationId } : { userId: user.id };
  }

  /** AI-invoking repository scans this calendar month — see Plan.monthlyRepoScanLimit. */
  private countAiRepoScans(db: Db, scopeWhere: { userId: string } | { organizationId: string }, since: Date) {
    return db.scanJob.count({
      where: {
        ...scopeWhere,
        createdAt: { gte: since },
        aiInvoked: true,
        sourceType: { in: [...REPO_SCAN_SOURCE_TYPES] },
      },
    });
  }

  /**
   * Audits and repository scans both draw from the same quota — one "AI
   * audit" per PRD pricing. Crucially, this only counts rows that actually
   * triggered a fresh LLM call: `Audit.aiInvoked` is copied straight from
   * the pipeline result even on a cache replay, so it's paired with
   * `fromCache: false` here; `ScanJob.aiInvoked` already means "at least
   * one fresh call happened" (see RepositoryService), so it needs no such
   * pairing. A Stage-1-only ("clean") run, or a cache hit, costs nothing.
   *
   * `scopeWhere` is `{ userId }` for a personal account or `{ organizationId }`
   * for a team member — team usage is pooled across every member's runs.
   */
  private async countUsage(
    db: Db,
    scopeWhere: { userId: string } | { organizationId: string },
    since: Date,
  ): Promise<number> {
    const [audits, scans] = await Promise.all([
      db.audit.count({ where: { ...scopeWhere, createdAt: { gte: since }, aiInvoked: true, fromCache: false } }),
      db.scanJob.count({ where: { ...scopeWhere, createdAt: { gte: since }, aiInvoked: true } }),
    ]);
    return audits + scans;
  }

  async getUsage(userId: string, db: Db = this.prisma) {
    const user = await this.loadUserWithPlan(db, userId);
    const plan = await this.effectivePlan(db, user);
    const owner = user.organization ?? user;
    const scopeWhere = this.scopeOf(user);
    const [dailyUsed, monthlyUsed, repoScansUsed] = await Promise.all([
      this.countUsage(db, scopeWhere, startOfDay()),
      this.countUsage(db, scopeWhere, startOfMonth()),
      this.countAiRepoScans(db, scopeWhere, startOfMonth()),
    ]);

    return {
      plan,
      scope: user.organizationId ? ('organization' as const) : ('personal' as const),
      organizationName: user.organization?.name ?? null,
      dailyUsed,
      dailyLimit: plan.dailyAuditLimit,
      monthlyUsed,
      monthlyLimit: plan.monthlyAuditLimit,
      repoScansUsed,
      repoScanLimit: plan.monthlyRepoScanLimit,
      dueDiligence: plan.dueDiligence,
      teamInsights: hasTeamInsights(plan.slug),
      // null once expired too — the account is already on Free in effect.
      planExpiresAt: plan.slug === 'free' ? null : owner.planExpiresAt,
      dailyResetsAt: startOfNextDay(),
      monthlyResetsAt: startOfNextMonth(),
    };
  }

  /**
   * Throws 429 if the user is out of daily or monthly audit quota. Pass a
   * transaction client when calling this immediately before creating the
   * Audit/ScanJob row (see `withQuotaCheck`) — that's what actually closes
   * the race; a standalone call like this is just a cheap fail-fast before
   * spending money on an LLM call.
   */
  async assertCanRunAudit(userId: string, db: Db = this.prisma): Promise<void> {
    const usage = await this.getUsage(userId, db);

    if (usage.dailyLimit != null && usage.dailyUsed >= usage.dailyLimit) {
      throw new HttpException(
        {
          message: `Daily audit limit reached (${usage.dailyUsed}/${usage.dailyLimit}). Resets at ${usage.dailyResetsAt.toISOString()}.`,
          resetsAt: usage.dailyResetsAt,
          scope: 'daily',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (usage.monthlyLimit != null && usage.monthlyUsed >= usage.monthlyLimit) {
      throw new HttpException(
        {
          message: `Monthly audit limit reached (${usage.monthlyUsed}/${usage.monthlyLimit}). Resets at ${usage.monthlyResetsAt.toISOString()}.`,
          resetsAt: usage.monthlyResetsAt,
          scope: 'monthly',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Throws 403 if the plan excludes repository scanning outright. This is a
   * feature gate, not a quota check — it applies even to a scan that will
   * turn out to need no AI at all, since extraction/static-analysis itself
   * has real server cost. Used for actions on an *existing* scan job (AI
   * fix, fix-all) — see assertCanScanNewRepository for creating a new one,
   * which additionally enforces the plan's repository-count cap.
   */
  async assertPlanAllowsRepositoryScan(userId: string, db: Db = this.prisma): Promise<void> {
    const user = await this.loadUserWithPlan(db, userId);
    const plan = await this.effectivePlan(db, user);
    if (!plan.repositoryScan) {
      throw new ForbiddenException(
        `Repository scanning isn't included in the ${plan.name} plan. Upgrade to Pro or higher.`,
      );
    }
  }

  /**
   * Gate for starting a scan against `repoKey` (see deriveRepoKey) — the
   * feature check above, plus (when the plan caps distinct repositories,
   * e.g. Free: 1) a lifetime count of repositories already scanned. Scanning
   * a repo already within that count — including reviewing another PR/MR
   * against it — is always allowed; only a genuinely new repository beyond
   * the cap is blocked.
   */
  async assertCanScanNewRepository(userId: string, repoKey: string, db: Db = this.prisma): Promise<void> {
    const user = await this.loadUserWithPlan(db, userId);
    const plan = await this.effectivePlan(db, user);
    if (!plan.repositoryScan) {
      throw new ForbiddenException(
        `Repository scanning isn't included in the ${plan.name} plan. Upgrade to Pro or higher.`,
      );
    }

    if (plan.maxRepositories != null) {
      const scopeWhere = this.scopeOf(user);
      const priorScans = await db.scanJob.findMany({
        where: scopeWhere,
        select: { sourceName: true, repoRef: true, prContext: true },
      });
      const seenKeys = new Set(priorScans.map((s) => deriveRepoKey(s)));
      if (!seenKeys.has(repoKey) && seenKeys.size >= plan.maxRepositories) {
        throw new ForbiddenException(
          `The ${plan.name} plan can scan ${plan.maxRepositories} repositor${plan.maxRepositories === 1 ? 'y' : 'ies'}. Upgrade to Pro to scan more.`,
        );
      }
    }
  }

  /**
   * Throws 429 once the plan's monthly AI repository-scan allowance is used
   * up. Called only for a repository scan that will make a fresh AI call
   * (see RepositoryService.gateAndCreateJob) — a clean or fully cached scan
   * costs nothing and is never blocked, and PR/MR reviews don't count.
   */
  async assertCanRunAiRepoScan(userId: string, db: Db = this.prisma): Promise<void> {
    const user = await this.loadUserWithPlan(db, userId);
    const plan = await this.effectivePlan(db, user);
    if (plan.monthlyRepoScanLimit == null) return;

    const used = await this.countAiRepoScans(db, this.scopeOf(user), startOfMonth());
    if (used >= plan.monthlyRepoScanLimit) {
      throw new HttpException(
        {
          message: `Monthly AI repository scan limit reached (${used}/${plan.monthlyRepoScanLimit}) on the ${plan.name} plan. Resets at ${startOfNextMonth().toISOString()}.`,
          resetsAt: startOfNextMonth(),
          scope: 'repo_scans',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /** The plan slug in force right now ("free" once a paid plan has expired). */
  async planSlug(userId: string, db: Db = this.prisma): Promise<string> {
    const user = await this.loadUserWithPlan(db, userId);
    return (await this.effectivePlan(db, user)).slug;
  }

  /**
   * DORA delivery metrics and the compliance evidence report are Team and
   * Enterprise features. admin/super_admin always pass, same support/testing
   * bypass as due diligence and Alignment Lab.
   */
  async assertTeamInsights(userId: string, role: 'user' | 'admin' | 'super_admin', db: Db = this.prisma): Promise<void> {
    if (role === 'admin' || role === 'super_admin') return;
    if (hasTeamInsights(await this.planSlug(userId, db))) return;
    throw new ForbiddenException('Delivery metrics and compliance reports are part of the Team and Enterprise plans.');
  }

  /**
   * Technical due diligence is Enterprise-only. admin/super_admin always
   * pass, same support/testing bypass as Alignment Lab.
   */
  async canUseDueDiligence(
    userId: string,
    role: 'user' | 'admin' | 'super_admin',
    db: Db = this.prisma,
  ): Promise<boolean> {
    if (role === 'admin' || role === 'super_admin') return true;
    const user = await this.loadUserWithPlan(db, userId);
    return (await this.effectivePlan(db, user)).dueDiligence;
  }

  /**
   * Throws 403 if the plan excludes Alignment Lab outright, or 429 if the
   * org/account is out of monthly investigations — a role check, not just a
   * plan check: admin/super_admin always passes (support/testing), same as
   * the product owner needing to exercise a Team/Enterprise-gated feature
   * without needing to be on a paid plan themselves.
   */
  async assertCanRunInvestigation(
    userId: string,
    role: 'user' | 'admin' | 'super_admin',
    db: Db = this.prisma,
  ): Promise<void> {
    if (role === 'admin' || role === 'super_admin') return;

    const user = await this.loadUserWithPlan(db, userId);
    const plan = await this.effectivePlan(db, user);
    if (!plan.alignmentLabEnabled) {
      throw new ForbiddenException(`Alignment Lab isn't included in the ${plan.name} plan. Upgrade to Team or higher.`);
    }

    if (plan.monthlyInvestigationLimit != null) {
      const scopeWhere = this.scopeOf(user);
      const used = await db.investigation.count({
        where: { ...scopeWhere, createdAt: { gte: startOfMonth() } },
      });
      if (used >= plan.monthlyInvestigationLimit) {
        throw new HttpException(
          {
            message: `Monthly investigation limit reached (${used}/${plan.monthlyInvestigationLimit}). Resets at ${startOfNextMonth().toISOString()}.`,
            resetsAt: startOfNextMonth(),
            scope: 'monthly',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  /**
   * Atomically re-checks quota and creates the usage-consuming row in one
   * Serializable transaction, so concurrent requests can't all pass the
   * same stale count and all insert (the race a standalone assert* call
   * can't close on its own). Postgres aborts one side of a genuine
   * conflict with a P2034 error, which we retry once.
   */
  async withQuotaCheck<T>(checker: (db: Db) => Promise<void>, create: (db: Db) => Promise<T>, attempt = 0): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await checker(tx);
          return create(tx);
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          // Prisma's 5s default is too tight for work that runs in the
          // background after a webhook has been answered, where the server
          // may be slow (e.g. Cloud Run throttling CPU between requests).
          maxWait: QUOTA_TX_MAX_WAIT_MS,
          timeout: QUOTA_TX_TIMEOUT_MS,
        },
      );
    } catch (err) {
      // P2034: a concurrent write conflict; P2028: the transaction expired. Both are worth one retry.
      const retryable =
        err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2034' || err.code === 'P2028');
      if (retryable && attempt < 1) {
        return this.withQuotaCheck(checker, create, attempt + 1);
      }
      throw err;
    }
  }
}
