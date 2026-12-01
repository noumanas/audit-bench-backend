"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var AnalyticsService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.AnalyticsService = void 0;
const common_1 = require("@nestjs/common");
const prisma_service_1 = require("../prisma/prisma.service");
const scoring_1 = require("./scoring");
const workspace_scope_1 = require("../common/workspace-scope");
const findings_report_1 = require("./findings-report");
const pr_review_report_1 = require("./pr-review-report");
const SEVERITY_RANK = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
const PR_REVIEW_SOURCE_TYPES = new Set(['github_pr', 'gitlab_mr', 'bitbucket_pr']);
function average(values) {
    if (values.length === 0)
        return 100;
    return (0, scoring_1.clampScore)(values.reduce((sum, v) => sum + v, 0) / values.length);
}
function startOfDayUtc(d) {
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString().slice(0, 10);
}
const MAX_RESOURCES_PER_KIND = 1000;
const REPORT_BATCH = 1000;
const MAX_REPORT_ROWS = 50_000;
let AnalyticsService = AnalyticsService_1 = class AnalyticsService {
    prisma;
    constructor(prisma) {
        this.prisma = prisma;
    }
    async loadResourceScores(actor, since, repoFilter) {
        const scope = (0, workspace_scope_1.workspaceWhere)(actor);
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
        const auditScores = audits.map((a) => {
            const findings = (a.findings ?? []).filter(Boolean);
            return {
                id: a.id,
                createdAt: a.createdAt,
                label: a.filename,
                kind: 'audit',
                sourceType: null,
                verdict: a.verdict,
                findings,
                security: (0, scoring_1.scoreForCategories)(findings, ['Security']),
                performance: (0, scoring_1.scoreForCategories)(findings, ['Performance']),
                technicalDebt: (0, scoring_1.scoreForCategories)(findings, ['Maintainability', 'Architecture']),
                criticalCount: findings.filter((f) => f.severity === 'critical').length,
                highCount: findings.filter((f) => f.severity === 'high').length,
            };
        });
        const scanScores = scanJobs.map((s) => {
            const findings = s.files.flatMap((f) => (f.findings ?? []).filter(Boolean));
            const secretsCount = Array.isArray(s.secrets) ? s.secrets.length : 0;
            const vulns = Array.isArray(s.dependencyVulnerabilities)
                ? s.dependencyVulnerabilities
                : [];
            const deadCodeCount = Array.isArray(s.deadCode) ? s.deadCode.length : 0;
            const duplicatesCount = Array.isArray(s.duplicates) ? s.duplicates.length : 0;
            const circularCount = Array.isArray(s.circularImports) ? s.circularImports.length : 0;
            const security = (0, scoring_1.clampScore)((0, scoring_1.scoreForCategories)(findings, ['Security']) -
                (0, scoring_1.extraSecurityDeduction)(secretsCount, vulns.map((v) => v.severity ?? 'unknown')));
            const technicalDebt = (0, scoring_1.clampScore)((0, scoring_1.scoreForCategories)(findings, ['Maintainability', 'Architecture']) -
                (0, scoring_1.extraDebtDeduction)(deadCodeCount, duplicatesCount, circularCount));
            return {
                id: s.id,
                createdAt: s.createdAt,
                label: s.sourceName,
                kind: 'scan',
                sourceType: s.sourceType,
                verdict: s.verdict,
                findings,
                security,
                performance: (0, scoring_1.scoreForCategories)(findings, ['Performance']),
                technicalDebt,
                criticalCount: findings.filter((f) => f.severity === 'critical').length,
                highCount: findings.filter((f) => f.severity === 'high').length,
            };
        });
        return [...auditScores, ...scanScores];
    }
    async usageTotals(actor, since) {
        const scope = (0, workspace_scope_1.workspaceWhere)(actor);
        const [auditFresh, auditCached, auditSkipped, scanFileFresh, scanFileCached, scanFileSkipped, auditCount, scanCount,] = await Promise.all([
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
            cacheSavingsPct: totalRuns ? (0, scoring_1.clampScore)(((cachedHits + localOnlySkips) / totalRuns) * 100) : 0,
        };
    }
    async readAll(page) {
        const rows = [];
        let cursor;
        for (;;) {
            const batch = await page(cursor);
            rows.push(...batch);
            if (batch.length < REPORT_BATCH)
                return { rows, truncated: false };
            if (rows.length >= MAX_REPORT_ROWS)
                return { rows, truncated: true };
            cursor = batch[batch.length - 1].id;
        }
    }
    static page(cursor) {
        return { orderBy: { id: 'asc' }, take: REPORT_BATCH, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) };
    }
    async findings(actor, windowDays, scope, repoFilter) {
        const now = new Date();
        const since = (0, findings_report_1.windowStart)(now, windowDays);
        const { rows: scans, truncated } = await this.readAll((cursor) => this.prisma.scanJob.findMany({
            where: {
                ...(0, workspace_scope_1.workspaceWhere)(actor),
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
            ...AnalyticsService_1.page(cursor),
        }));
        return { ...(0, findings_report_1.buildFindingsReport)(scans, { windowDays, scope, now }), ...(truncated ? { truncated } : {}) };
    }
    async prReviews(actor, windowDays, repoFilter) {
        const now = new Date();
        const start = (0, findings_report_1.windowStart)(now, windowDays);
        const since = new Date(start.getTime() - windowDays * 86_400_000);
        const feedbackScope = actor.organizationId
            ? { organizationId: actor.organizationId }
            : { userId: actor.id, organizationId: null };
        const [scans, feedback] = await Promise.all([
            this.readAll((cursor) => this.prisma.scanJob.findMany({
                where: {
                    ...(0, workspace_scope_1.workspaceWhere)(actor),
                    createdAt: { gte: since },
                    sourceType: { in: [...PR_REVIEW_SOURCE_TYPES] },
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
                ...AnalyticsService_1.page(cursor),
            })),
            this.readAll((cursor) => this.prisma.findingFeedback.findMany({
                where: {
                    ...feedbackScope,
                    createdAt: { gte: start },
                    source: { in: ['outcome', 'reaction'] },
                    ...(repoFilter ? { repo: { contains: repoFilter, mode: 'insensitive' } } : {}),
                },
                select: { id: true, repo: true, signal: true, source: true, createdAt: true },
                ...AnalyticsService_1.page(cursor),
            })),
        ]);
        const truncated = scans.truncated || feedback.truncated;
        return { ...(0, pr_review_report_1.buildPrReviewReport)(scans.rows, feedback.rows, { windowDays, now }), ...(truncated ? { truncated } : {}) };
    }
    async repos(actor) {
        const rows = await this.prisma.scanJob.findMany({
            where: (0, workspace_scope_1.workspaceWhere)(actor),
            distinct: ['sourceName'],
            select: { sourceName: true },
            orderBy: { createdAt: 'desc' },
            take: 50,
        });
        return rows.map((r) => r.sourceName);
    }
    async overview(actor, windowDays, repoFilter) {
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
                verdictBreakdown[r.verdict]++;
            }
        }
        const scores = {
            security: average(resources.map((r) => r.security)),
            performance: average(resources.map((r) => r.performance)),
            technicalDebt: average(resources.map((r) => r.technicalDebt)),
        };
        const riskiest = [...resources]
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
        const grouped = new Map();
        const worstInstance = new Map();
        const severityBreakdown = { critical: 0, high: 0, medium: 0, low: 0 };
        const categoryBreakdown = {};
        let patchesAvailable = 0;
        let totalFindings = 0;
        for (const r of resources) {
            for (const f of r.findings) {
                totalFindings++;
                if (f.severity in severityBreakdown) {
                    severityBreakdown[f.severity]++;
                }
                categoryBreakdown[f.category] = (categoryBreakdown[f.category] ?? 0) + 1;
                if (f.examplePatch)
                    patchesAvailable++;
                const key = `${f.category}::${f.title.trim().toLowerCase()}`;
                const existing = grouped.get(key);
                if (existing) {
                    existing.count++;
                    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[existing.maxSeverity])
                        existing.maxSeverity = f.severity;
                }
                else {
                    grouped.set(key, { category: f.category, title: f.title, count: 1, maxSeverity: f.severity });
                }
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
    async trend(actor, windowDays, repoFilter) {
        const since = new Date(Date.now() - (windowDays - 1) * 24 * 60 * 60 * 1000);
        const sinceStart = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate()));
        const resources = await this.loadResourceScores(actor, sinceStart, repoFilter);
        const buckets = new Map();
        for (let i = 0; i < windowDays; i++) {
            buckets.set(startOfDayUtc(new Date(sinceStart.getTime() + i * 24 * 60 * 60 * 1000)), []);
        }
        for (const r of resources) {
            const key = startOfDayUtc(r.createdAt);
            if (!buckets.has(key))
                buckets.set(key, []);
            buckets.get(key).push(r);
        }
        const points = [...buckets.entries()]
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
};
exports.AnalyticsService = AnalyticsService;
exports.AnalyticsService = AnalyticsService = AnalyticsService_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService])
], AnalyticsService);
//# sourceMappingURL=analytics.service.js.map