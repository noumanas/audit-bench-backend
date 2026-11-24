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
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuotaService = void 0;
exports.hasTeamInsights = hasTeamInsights;
const common_1 = require("@nestjs/common");
const client_1 = require("@prisma/client");
const prisma_service_1 = require("../prisma/prisma.service");
const repo_key_1 = require("../common/repo-key");
const plan_expiry_1 = require("../common/plan-expiry");
const REPO_SCAN_SOURCE_TYPES = ['zip', 'github_repo', 'gitlab_repo', 'bitbucket_repo'];
const QUOTA_TX_MAX_WAIT_MS = 10_000;
const QUOTA_TX_TIMEOUT_MS = 20_000;
function startOfDay(d = new Date()) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function startOfNextDay(d = new Date()) {
    const s = startOfDay(d);
    s.setDate(s.getDate() + 1);
    return s;
}
function startOfMonth(d = new Date()) {
    return new Date(d.getFullYear(), d.getMonth(), 1);
}
function startOfNextMonth(d = new Date()) {
    const s = startOfMonth(d);
    s.setMonth(s.getMonth() + 1);
    return s;
}
function hasTeamInsights(planSlug) {
    return planSlug === 'team' || planSlug === 'enterprise';
}
let QuotaService = class QuotaService {
    prisma;
    constructor(prisma) {
        this.prisma = prisma;
    }
    loadUserWithPlan(db, userId) {
        return db.user.findUniqueOrThrow({
            where: { id: userId },
            include: { plan: true, organization: { include: { plan: true } } },
        });
    }
    async effectivePlan(db, user) {
        const owner = user.organization ?? user;
        if ((0, plan_expiry_1.isPlanExpired)(owner.planExpiresAt) && owner.plan.slug !== 'free') {
            return db.plan.findUniqueOrThrow({ where: { slug: 'free' } });
        }
        return owner.plan;
    }
    scopeOf(user) {
        return user.organizationId ? { organizationId: user.organizationId } : { userId: user.id };
    }
    countAiRepoScans(db, scopeWhere, since) {
        return db.scanJob.count({
            where: {
                ...scopeWhere,
                createdAt: { gte: since },
                aiInvoked: true,
                sourceType: { in: [...REPO_SCAN_SOURCE_TYPES] },
            },
        });
    }
    async countUsage(db, scopeWhere, since) {
        const [audits, scans] = await Promise.all([
            db.audit.count({ where: { ...scopeWhere, createdAt: { gte: since }, aiInvoked: true, fromCache: false } }),
            db.scanJob.count({ where: { ...scopeWhere, createdAt: { gte: since }, aiInvoked: true } }),
        ]);
        return audits + scans;
    }
    async getUsage(userId, db = this.prisma) {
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
            scope: user.organizationId ? 'organization' : 'personal',
            organizationName: user.organization?.name ?? null,
            dailyUsed,
            dailyLimit: plan.dailyAuditLimit,
            monthlyUsed,
            monthlyLimit: plan.monthlyAuditLimit,
            repoScansUsed,
            repoScanLimit: plan.monthlyRepoScanLimit,
            dueDiligence: plan.dueDiligence,
            teamInsights: hasTeamInsights(plan.slug),
            planExpiresAt: plan.slug === 'free' ? null : owner.planExpiresAt,
            dailyResetsAt: startOfNextDay(),
            monthlyResetsAt: startOfNextMonth(),
        };
    }
    async assertCanRunAudit(userId, db = this.prisma) {
        const usage = await this.getUsage(userId, db);
        if (usage.dailyLimit != null && usage.dailyUsed >= usage.dailyLimit) {
            throw new common_1.HttpException({
                message: `Daily audit limit reached (${usage.dailyUsed}/${usage.dailyLimit}). Resets at ${usage.dailyResetsAt.toISOString()}.`,
                resetsAt: usage.dailyResetsAt,
                scope: 'daily',
            }, common_1.HttpStatus.TOO_MANY_REQUESTS);
        }
        if (usage.monthlyLimit != null && usage.monthlyUsed >= usage.monthlyLimit) {
            throw new common_1.HttpException({
                message: `Monthly audit limit reached (${usage.monthlyUsed}/${usage.monthlyLimit}). Resets at ${usage.monthlyResetsAt.toISOString()}.`,
                resetsAt: usage.monthlyResetsAt,
                scope: 'monthly',
            }, common_1.HttpStatus.TOO_MANY_REQUESTS);
        }
    }
    async assertPlanAllowsRepositoryScan(userId, db = this.prisma) {
        const user = await this.loadUserWithPlan(db, userId);
        const plan = await this.effectivePlan(db, user);
        if (!plan.repositoryScan) {
            throw new common_1.ForbiddenException(`Repository scanning isn't included in the ${plan.name} plan. Upgrade to Pro or higher.`);
        }
    }
    async assertCanScanNewRepository(userId, repoKey, db = this.prisma) {
        const user = await this.loadUserWithPlan(db, userId);
        const plan = await this.effectivePlan(db, user);
        if (!plan.repositoryScan) {
            throw new common_1.ForbiddenException(`Repository scanning isn't included in the ${plan.name} plan. Upgrade to Pro or higher.`);
        }
        if (plan.maxRepositories != null) {
            const scopeWhere = this.scopeOf(user);
            const priorScans = await db.scanJob.findMany({
                where: scopeWhere,
                select: { sourceName: true, repoRef: true, prContext: true },
            });
            const seenKeys = new Set(priorScans.map((s) => (0, repo_key_1.deriveRepoKey)(s)));
            if (!seenKeys.has(repoKey) && seenKeys.size >= plan.maxRepositories) {
                throw new common_1.ForbiddenException(`The ${plan.name} plan can scan ${plan.maxRepositories} repositor${plan.maxRepositories === 1 ? 'y' : 'ies'}. Upgrade to Pro to scan more.`);
            }
        }
    }
    async assertCanRunAiRepoScan(userId, db = this.prisma) {
        const user = await this.loadUserWithPlan(db, userId);
        const plan = await this.effectivePlan(db, user);
        if (plan.monthlyRepoScanLimit == null)
            return;
        const used = await this.countAiRepoScans(db, this.scopeOf(user), startOfMonth());
        if (used >= plan.monthlyRepoScanLimit) {
            throw new common_1.HttpException({
                message: `Monthly AI repository scan limit reached (${used}/${plan.monthlyRepoScanLimit}) on the ${plan.name} plan. Resets at ${startOfNextMonth().toISOString()}.`,
                resetsAt: startOfNextMonth(),
                scope: 'repo_scans',
            }, common_1.HttpStatus.TOO_MANY_REQUESTS);
        }
    }
    async planSlug(userId, db = this.prisma) {
        const user = await this.loadUserWithPlan(db, userId);
        return (await this.effectivePlan(db, user)).slug;
    }
    async assertTeamInsights(userId, role, db = this.prisma) {
        if (role === 'admin' || role === 'super_admin')
            return;
        if (hasTeamInsights(await this.planSlug(userId, db)))
            return;
        throw new common_1.ForbiddenException('Delivery metrics and compliance reports are part of the Team and Enterprise plans.');
    }
    async canUseDueDiligence(userId, role, db = this.prisma) {
        if (role === 'admin' || role === 'super_admin')
            return true;
        const user = await this.loadUserWithPlan(db, userId);
        return (await this.effectivePlan(db, user)).dueDiligence;
    }
    async assertCanRunInvestigation(userId, role, db = this.prisma) {
        if (role === 'admin' || role === 'super_admin')
            return;
        const user = await this.loadUserWithPlan(db, userId);
        const plan = await this.effectivePlan(db, user);
        if (!plan.alignmentLabEnabled) {
            throw new common_1.ForbiddenException(`Alignment Lab isn't included in the ${plan.name} plan. Upgrade to Team or higher.`);
        }
        if (plan.monthlyInvestigationLimit != null) {
            const scopeWhere = this.scopeOf(user);
            const used = await db.investigation.count({
                where: { ...scopeWhere, createdAt: { gte: startOfMonth() } },
            });
            if (used >= plan.monthlyInvestigationLimit) {
                throw new common_1.HttpException({
                    message: `Monthly investigation limit reached (${used}/${plan.monthlyInvestigationLimit}). Resets at ${startOfNextMonth().toISOString()}.`,
                    resetsAt: startOfNextMonth(),
                    scope: 'monthly',
                }, common_1.HttpStatus.TOO_MANY_REQUESTS);
            }
        }
    }
    async withQuotaCheck(checker, create, attempt = 0) {
        try {
            return await this.prisma.$transaction(async (tx) => {
                await checker(tx);
                return create(tx);
            }, {
                isolationLevel: client_1.Prisma.TransactionIsolationLevel.Serializable,
                maxWait: QUOTA_TX_MAX_WAIT_MS,
                timeout: QUOTA_TX_TIMEOUT_MS,
            });
        }
        catch (err) {
            const retryable = err instanceof client_1.Prisma.PrismaClientKnownRequestError && (err.code === 'P2034' || err.code === 'P2028');
            if (retryable && attempt < 1) {
                return this.withQuotaCheck(checker, create, attempt + 1);
            }
            throw err;
        }
    }
};
exports.QuotaService = QuotaService;
exports.QuotaService = QuotaService = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService])
], QuotaService);
//# sourceMappingURL=quota.service.js.map