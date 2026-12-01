import { Injectable } from '@nestjs/common';
import { ScanSourceType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { Finding } from '../common/finding.schema';
import { clampScore, scoreForCategories, extraSecurityDeduction, extraDebtDeduction } from './scoring';
import { WorkspaceActor, workspaceWhere } from '../common/workspace-scope';
import { FindingsAccumulator, FindingsReport, windowStart } from './findings-report';
import { PrReviewAccumulator, PrReviewReport } from './pr-review-report';
import type {
  AnalyticsOverview,
  AnalyticsTrend,
  CriticalIssue,
  RiskiestItem,
  TopIssue,
  TrendPoint,
} from './analytics.types';

interface ResourceScore {
  id: string;
  createdAt: Date;
  label: string;
  kind: 'audit' | 'scan';
  sourceType: string | null;
  verdict: string | null;
  findings: Finding[];
  security: number;
  performance: number;
  technicalDebt: number;
  criticalCount: number;
  highCount: number;
}

const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
const PR_REVIEW_SOURCE_TYPES = new Set(['github_pr', 'gitlab_mr', 'bitbucket_pr']);

function average(values: number[]): number {
  if (values.length === 0) return 100;
  return clampScore(values.reduce((sum, v) => sum + v, 0) / values.length);
}

function startOfDayUtc(d: Date): string {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString().slice(0, 10);
}

/**
 * Most audits and most scans whose findings are loaded for one analytics
 * request, newest first. Every finding is read into memory to score it, so
 * without a cap a busy workspace's 180-day window could exhaust the server;
 * averages over the newest 1,000 of each still describe the period.
 */
const MAX_RESOURCES_PER_KIND = 1000;
/** Rows per batch when a report reads its whole range, and the ceiling past which it reports itself partial. */
const REPORT_BATCH = 1000;
const MAX_REPORT_ROWS = 50_000;

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  private async loadResourceScores(actor: WorkspaceActor, since: Date, repoFilter?: string): Promise<ResourceScore[]> {
    const scope = workspaceWhere(actor);
    // A repo filter only makes sense against repo-linked scans/reviews — a
    // pasted single-file audit has no repo to match against, so it's
    // excluded entirely rather than shown against every filter.
    const [audits, scanJobs] = await Promise.all([
      repoFilter
        ? Promise.resolve([])
        : this.prisma.audit.findMany({
            where: { ...scope, createdAt: { gte: since } },
            select: { id: true, filename: true, verdict: true, findings: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: MAX_RESOURCES_PER_KIND,
          }),
      this.prisma.scanJob.findMany({
        where: {
          ...scope,
          createdAt: { gte: since },
          status: 'completed',
          ...(repoFilter ? { sourceName: { contains: repoFilter, mode: 'insensitive' } } : {}),
        },
        select: {
          id: true,
          sourceName: true,
          sourceType: true,
          verdict: true,
          createdAt: true,
          secrets: true,
          dependencyVulnerabilities: true,
          deadCode: true,
          duplicates: true,
          circularImports: true,
          files: { select: { findings: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: MAX_RESOURCES_PER_KIND,
      }),
    ]);

    const auditScores: ResourceScore[] = audits.map((a) => {
      const findings = ((a.findings as unknown as Finding[]) ?? []).filter(Boolean);
      return {
        id: a.id,
        createdAt: a.createdAt,
        label: a.filename,
        kind: 'audit' as const,
        sourceType: null,
        verdict: a.verdict,
        findings,
        security: scoreForCategories(findings, ['Security']),
        performance: scoreForCategories(findings, ['Performance']),
        technicalDebt: scoreForCategories(findings, ['Maintainability', 'Architecture']),
        criticalCount: findings.filter((f) => f.severity === 'critical').length,
        highCount: findings.filter((f) => f.severity === 'high').length,
      };
    });

    const scanScores: ResourceScore[] = scanJobs.map((s) => {
      const findings = s.files.flatMap((f) => ((f.findings as unknown as Finding[]) ?? []).filter(Boolean));
      const secretsCount = Array.isArray(s.secrets) ? s.secrets.length : 0;
      const vulns = Array.isArray(s.dependencyVulnerabilities)
        ? (s.dependencyVulnerabilities as Array<{ severity?: string }>)
        : [];
      const deadCodeCount = Array.isArray(s.deadCode) ? s.deadCode.length : 0;
      const duplicatesCount = Array.isArray(s.duplicates) ? s.duplicates.length : 0;
      const circularCount = Array.isArray(s.circularImports) ? s.circularImports.length : 0;

      const security = clampScore(
        scoreForCategories(findings, ['Security']) -
          extraSecurityDeduction(
            secretsCount,
            vulns.map((v) => v.severity ?? 'unknown'),
          ),
      );
      const technicalDebt = clampScore(
        scoreForCategories(findings, ['Maintainability', 'Architecture']) -
          extraDebtDeduction(deadCodeCount, duplicatesCount, circularCount),
      );

      return {
        id: s.id,
        createdAt: s.createdAt,
        label: s.sourceName,
        kind: 'scan' as const,
        sourceType: s.sourceType,
        verdict: s.verdict,
        findings,
        security,
        performance: scoreForCategories(findings, ['Performance']),
        technicalDebt,
        criticalCount: findings.filter((f) => f.severity === 'critical').length,
        highCount: findings.filter((f) => f.severity === 'high').length,
      };
    });

    return [...auditScores, ...scanScores];
  }

  private async usageTotals(actor: WorkspaceActor, since: Date) {
    const scope = workspaceWhere(actor);
    const [
      auditFresh,
      auditCached,
      auditSkipped,
      scanFileFresh,
      scanFileCached,
      scanFileSkipped,
      auditCount,
      scanCount,
    ] = await Promise.all([
      this.prisma.audit.count({ where: { ...scope, createdAt: { gte: since }, aiInvoked: true, fromCache: false } }),
      this.prisma.audit.count({ where: { ...scope, createdAt: { gte: since }, fromCache: true } }),
      this.prisma.audit.count({ where: { ...scope, createdAt: { gte: since }, aiInvoked: false, fromCache: false } }),
      this.prisma.scanFile.count({
        where: { scanJob: scope, createdAt: { gte: since }, aiInvoked: true, fromCache: false },
      }),
      this.prisma.scanFile.count({ where: { scanJob: scope, createdAt: { gte: since }, fromCache: true } }),
      this.prisma.scanFile.count({
        where: { scanJob: scope, createdAt: { gte: since }, aiInvoked: false, fromCache: false },
      }),
      this.prisma.audit.count({ where: { ...scope, createdAt: { gte: since } } }),
      this.prisma.scanJob.count({ where: { ...scope, createdAt: { gte: since } } }),
    ]);

    const freshAiCalls = auditFresh + scanFileFresh;
    const cachedHits = auditCached + scanFileCached;
    const localOnlySkips = auditSkipped + scanFileSkipped;
    const totalRuns = freshAiCalls + cachedHits + localOnlySkips;

    return {
      audits: auditCount,
      scans: scanCount,
      freshAiCalls,
      cachedHits,
      localOnlySkips,
      cacheSavingsPct: totalRuns ? clampScore(((cachedHits + localOnlySkips) / totalRuns) * 100) : 0,
    };
  }

  /**
   * Hands every row a report covers to `onBatch`, in id-ordered batches, so
   * totals cover the whole range rather than the newest N. Batches aren't
   * kept: the caller folds each into running totals, so memory stays at one
   * batch however big the range. MAX_REPORT_ROWS bounds how much one request
   * reads; a report that reaches it says so (`truncated`).
   */
  private async eachBatch<T extends { id: string }>(
    page: (cursor?: string) => Promise<T[]>,
    onBatch: (rows: T[]) => void,
  ): Promise<{ truncated: boolean }> {
    let cursor: string | undefined;
    let read = 0;
    for (;;) {
      const batch = await page(cursor);
      onBatch(batch);
      read += batch.length;
      if (batch.length < REPORT_BATCH) return { truncated: false };
      if (read >= MAX_REPORT_ROWS) return { truncated: true };
      cursor = batch[batch.length - 1].id;
    }
  }

  /** Prisma paging for readAll: the next batch after `cursor`, in id order. */
  private static page(cursor?: string) {
    return { orderBy: { id: 'asc' as const }, take: REPORT_BATCH, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) };
  }

  /**
   * Findings across scans and pull request reviews in the window (see
   * buildFindingsReport): the Security page ("security") and Analytics →
   * Bugs caught ("all").
   */
  async findings(
    actor: WorkspaceActor,
    windowDays: number,
    scope: 'security' | 'all',
    repoFilter?: string,
  ): Promise<FindingsReport> {
    const now = new Date();
    const since = windowStart(now, windowDays);
    const acc = new FindingsAccumulator({ windowDays, scope, now });
    const { truncated } = await this.eachBatch(
      (cursor) =>
      this.prisma.scanJob.findMany({
        where: {
          ...workspaceWhere(actor),
          createdAt: { gte: since },
          ...(repoFilter ? { sourceName: { contains: repoFilter, mode: 'insensitive' } } : {}),
        },
        select: {
          id: true,
          sourceName: true,
          sourceType: true,
          pullRequestUrl: true,
          status: true,
          error: true,
          prPublishError: true,
          fileCount: true,
          filesScanned: true,
          createdAt: true,
          files: { select: { id: true, path: true, findings: true, findingStatuses: true } },
        },
        ...AnalyticsService.page(cursor),
      }),
      (batch) => acc.add(batch),
    );
    return { ...acc.result(), ...(truncated ? { truncated } : {}) };
  }

  /** Pull request review analytics for the window, with the window before it for comparison (Analytics → PR reviews). */
  async prReviews(actor: WorkspaceActor, windowDays: number, repoFilter?: string): Promise<PrReviewReport> {
    const now = new Date();
    const start = windowStart(now, windowDays);
    // The window before, of the same length, for the change figures.
    const since = new Date(start.getTime() - windowDays * 86_400_000);
    const feedbackScope = actor.organizationId
      ? { organizationId: actor.organizationId }
      : { userId: actor.id, organizationId: null };
    const acc = new PrReviewAccumulator({ windowDays, now });
    const [scans, feedback] = await Promise.all([
      this.eachBatch(
        (cursor) =>
        this.prisma.scanJob.findMany({
          where: {
            ...workspaceWhere(actor),
            createdAt: { gte: since },
            sourceType: { in: [...PR_REVIEW_SOURCE_TYPES] as ScanSourceType[] },
            ...(repoFilter ? { sourceName: { contains: repoFilter, mode: 'insensitive' } } : {}),
          },
          select: {
            id: true,
            sourceType: true,
            pullRequestUrl: true,
            sourceName: true,
            createdAt: true,
            completedAt: true,
            status: true,
            verdict: true,
            files: { select: { findings: true } },
          },
          ...AnalyticsService.page(cursor),
        }),
        (batch) => acc.addScans(batch),
      ),
      this.eachBatch(
        (cursor) =>
        this.prisma.findingFeedback.findMany({
          where: {
            ...feedbackScope,
            createdAt: { gte: start },
            source: { in: ['outcome', 'reaction'] },
            ...(repoFilter ? { repo: { contains: repoFilter, mode: 'insensitive' } } : {}),
          },
          select: { id: true, repo: true, signal: true, source: true, createdAt: true },
          ...AnalyticsService.page(cursor),
        }),
        (batch) => acc.addFeedback(batch),
      ),
    ]);
    const truncated = scans.truncated || feedback.truncated;
    return { ...acc.result(), ...(truncated ? { truncated } : {}) };
  }

  async repos(actor: WorkspaceActor): Promise<string[]> {
    const rows = await this.prisma.scanJob.findMany({
      where: workspaceWhere(actor),
      distinct: ['sourceName'],
      select: { sourceName: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((r) => r.sourceName);
  }

  async overview(actor: WorkspaceActor, windowDays: number, repoFilter?: string): Promise<AnalyticsOverview> {
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
    const [resources, totals] = await Promise.all([
      this.loadResourceScores(actor, since, repoFilter),
      this.usageTotals(actor, since),
    ]);

    const activeRepositories = new Set(resources.filter((r) => r.kind === 'scan').map((r) => r.label)).size;
    const prReviewCount = resources.filter((r) => r.sourceType && PR_REVIEW_SOURCE_TYPES.has(r.sourceType)).length;

    const verdictBreakdown = { pass: 0, needs_work: 0, do_not_ship: 0 };
    for (const r of resources) {
      if (r.verdict && r.verdict in verdictBreakdown) {
        verdictBreakdown[r.verdict as keyof typeof verdictBreakdown]++;
      }
    }

    const scores = {
      security: average(resources.map((r) => r.security)),
      performance: average(resources.map((r) => r.performance)),
      technicalDebt: average(resources.map((r) => r.technicalDebt)),
    };

    const riskiest: RiskiestItem[] = [...resources]
      .sort((a, b) => b.criticalCount * 2 + b.highCount - (a.criticalCount * 2 + a.highCount))
      .slice(0, 5)
      .filter((r) => r.criticalCount > 0 || r.highCount > 0)
      .map((r) => ({
        resourceId: r.id,
        label: r.label,
        kind: r.kind,
        verdict: r.verdict,
        createdAt: r.createdAt.toISOString(),
        criticalCount: r.criticalCount,
        highCount: r.highCount,
      }));

    const grouped = new Map<string, TopIssue>();
    const worstInstance = new Map<string, CriticalIssue>();
    const severityBreakdown = { critical: 0, high: 0, medium: 0, low: 0 };
    const categoryBreakdown: Record<string, number> = {};
    let patchesAvailable = 0;
    let totalFindings = 0;

    for (const r of resources) {
      for (const f of r.findings) {
        totalFindings++;
        if (f.severity in severityBreakdown) {
          severityBreakdown[f.severity as keyof typeof severityBreakdown]++;
        }
        categoryBreakdown[f.category] = (categoryBreakdown[f.category] ?? 0) + 1;
        if (f.examplePatch) patchesAvailable++;

        const key = `${f.category}::${f.title.trim().toLowerCase()}`;
        const existing = grouped.get(key);
        if (existing) {
          existing.count++;
          if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[existing.maxSeverity]) existing.maxSeverity = f.severity;
        } else {
          grouped.set(key, { category: f.category, title: f.title, count: 1, maxSeverity: f.severity });
        }

        // Track the single worst-ranked (severity, then confidence) instance
        // of this issue so criticalIssues can show a real finding, not just
        // a recurrence count.
        const worst = worstInstance.get(key);
        const rank = SEVERITY_RANK[f.severity] * 1 + f.confidence;
        const worstRank = worst ? SEVERITY_RANK[worst.severity] + worst.confidencePct / 100 : -1;
        if (!worst || rank > worstRank) {
          worstInstance.set(key, {
            title: f.title,
            category: f.category,
            severity: f.severity,
            confidencePct: Math.round(f.confidence * 100),
            resourceId: r.id,
            resourceLabel: r.label,
            resourceKind: r.kind,
          });
        }
      }
    }
    const topIssues = [...grouped.values()]
      .sort((a, b) => b.count - a.count || SEVERITY_RANK[b.maxSeverity] - SEVERITY_RANK[a.maxSeverity])
      .slice(0, 6);

    const criticalIssues = [...worstInstance.values()]
      .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.confidencePct - a.confidencePct)
      .slice(0, 6);

    return {
      windowDays,
      repoFilter: repoFilter ?? null,
      totals,
      activeRepositories,
      prReviewCount,
      verdictBreakdown,
      scores,
      riskiest,
      topIssues,
      severityBreakdown,
      categoryBreakdown,
      patchesAvailable,
      totalFindings,
      criticalIssues,
    };
  }

  async trend(actor: WorkspaceActor, windowDays: number, repoFilter?: string): Promise<AnalyticsTrend> {
    const since = new Date(Date.now() - (windowDays - 1) * 24 * 60 * 60 * 1000);
    const sinceStart = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate()));
    const resources = await this.loadResourceScores(actor, sinceStart, repoFilter);

    const buckets = new Map<string, ResourceScore[]>();
    for (let i = 0; i < windowDays; i++) {
      buckets.set(startOfDayUtc(new Date(sinceStart.getTime() + i * 24 * 60 * 60 * 1000)), []);
    }
    for (const r of resources) {
      const key = startOfDayUtc(r.createdAt);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(r);
    }

    const points: TrendPoint[] = [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, rs]) => ({
        date,
        audits: rs.filter((r) => r.kind === 'audit').length,
        scans: rs.filter((r) => r.kind === 'scan').length,
        security: rs.length ? average(rs.map((r) => r.security)) : null,
        performance: rs.length ? average(rs.map((r) => r.performance)) : null,
        technicalDebt: rs.length ? average(rs.map((r) => r.technicalDebt)) : null,
      }));

    return { windowDays, points };
  }
}
