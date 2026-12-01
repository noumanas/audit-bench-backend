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
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AnalyticsController = void 0;
const common_1 = require("@nestjs/common");
const analytics_service_1 = require("./analytics.service");
const dora_service_1 = require("./dora.service");
const quota_service_1 = require("../quota/quota.service");
const jwt_auth_guard_1 = require("../auth/jwt-auth.guard");
const current_user_decorator_1 = require("../auth/current-user.decorator");
function parseWindowDays(raw, fallback) {
    const parsed = Number.parseInt(raw ?? '', 10);
    if (!Number.isFinite(parsed))
        return fallback;
    return Math.min(180, Math.max(1, parsed));
}
let AnalyticsController = class AnalyticsController {
    analyticsService;
    doraService;
    quota;
    constructor(analyticsService, doraService, quota) {
        this.analyticsService = analyticsService;
        this.doraService = doraService;
        this.quota = quota;
    }
    overview(user, days, repo) {
        return this.analyticsService.overview(user, parseWindowDays(days, 30), repo || undefined);
    }
    trend(user, days, repo) {
        return this.analyticsService.trend(user, parseWindowDays(days, 30), repo || undefined);
    }
    findings(user, days, repo, scope) {
        return this.analyticsService.findings(user, parseWindowDays(days, 30), scope === 'all' ? 'all' : 'security', repo || undefined);
    }
    prReviews(user, days, repo) {
        return this.analyticsService.prReviews(user, parseWindowDays(days, 30), repo || undefined);
    }
    repos(user) {
        return this.analyticsService.repos(user);
    }
    async doraRepos(user) {
        await this.quota.assertTeamInsights(user.id, user.role);
        return this.doraService.repos(user);
    }
    async dora(user, repo, days) {
        await this.quota.assertTeamInsights(user.id, user.role);
        return this.doraService.metrics(user, repo ?? '', parseWindowDays(days, 30));
    }
};
exports.AnalyticsController = AnalyticsController;
__decorate([
    (0, common_1.Get)('overview'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Query)('days')),
    __param(2, (0, common_1.Query)('repo')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String]),
    __metadata("design:returntype", void 0)
], AnalyticsController.prototype, "overview", null);
__decorate([
    (0, common_1.Get)('trend'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Query)('days')),
    __param(2, (0, common_1.Query)('repo')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String]),
    __metadata("design:returntype", void 0)
], AnalyticsController.prototype, "trend", null);
__decorate([
    (0, common_1.Get)('findings'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Query)('days')),
    __param(2, (0, common_1.Query)('repo')),
    __param(3, (0, common_1.Query)('scope')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String, String]),
    __metadata("design:returntype", void 0)
], AnalyticsController.prototype, "findings", null);
__decorate([
    (0, common_1.Get)('pr-reviews'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Query)('days')),
    __param(2, (0, common_1.Query)('repo')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String]),
    __metadata("design:returntype", void 0)
], AnalyticsController.prototype, "prReviews", null);
__decorate([
    (0, common_1.Get)('repos'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object]),
    __metadata("design:returntype", void 0)
], AnalyticsController.prototype, "repos", null);
__decorate([
    (0, common_1.Get)('dora/repos'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object]),
    __metadata("design:returntype", Promise)
], AnalyticsController.prototype, "doraRepos", null);
__decorate([
    (0, common_1.Get)('dora'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Query)('repo')),
    __param(2, (0, common_1.Query)('days')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String]),
    __metadata("design:returntype", Promise)
], AnalyticsController.prototype, "dora", null);
exports.AnalyticsController = AnalyticsController = __decorate([
    (0, common_1.Controller)('analytics'),
    (0, common_1.UseGuards)(jwt_auth_guard_1.JwtAuthGuard),
    __metadata("design:paramtypes", [analytics_service_1.AnalyticsService,
        dora_service_1.DoraService,
        quota_service_1.QuotaService])
], AnalyticsController);
//# sourceMappingURL=analytics.controller.js.map