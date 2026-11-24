"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppModule = void 0;
const common_1 = require("@nestjs/common");
const core_1 = require("@nestjs/core");
const config_1 = require("@nestjs/config");
const throttler_1 = require("@nestjs/throttler");
const schedule_1 = require("@nestjs/schedule");
const revenue_module_1 = require("./revenue/revenue.module");
const contact_module_1 = require("./contact/contact.module");
const activity_module_1 = require("./activity/activity.module");
const public_scan_module_1 = require("./public-scan/public-scan.module");
const app_controller_1 = require("./app.controller");
const app_service_1 = require("./app.service");
const prisma_module_1 = require("./prisma/prisma.module");
const token_crypto_module_1 = require("./common/token-crypto.module");
const auth_module_1 = require("./auth/auth.module");
const users_module_1 = require("./users/users.module");
const plans_module_1 = require("./plans/plans.module");
const quota_module_1 = require("./quota/quota.module");
const audit_module_1 = require("./audit/audit.module");
const repository_module_1 = require("./repository/repository.module");
const report_module_1 = require("./report/report.module");
const github_module_1 = require("./github/github.module");
const gitlab_module_1 = require("./gitlab/gitlab.module");
const analytics_module_1 = require("./analytics/analytics.module");
const compliance_module_1 = require("./compliance/compliance.module");
const admin_module_1 = require("./admin/admin.module");
const badge_module_1 = require("./badge/badge.module");
const webhooks_module_1 = require("./webhooks/webhooks.module");
const github_app_module_1 = require("./github-app/github-app.module");
const review_rules_module_1 = require("./review-rules/review-rules.module");
const bitbucket_module_1 = require("./bitbucket/bitbucket.module");
const fix_module_1 = require("./fix/fix.module");
const email_module_1 = require("./email/email.module");
const organization_module_1 = require("./organization/organization.module");
const alignment_lab_module_1 = require("./alignment-lab/alignment-lab.module");
const web_vitals_module_1 = require("./web-vitals/web-vitals.module");
let AppModule = class AppModule {
};
exports.AppModule = AppModule;
exports.AppModule = AppModule = __decorate([
    (0, common_1.Module)({
        imports: [
            config_1.ConfigModule.forRoot({ isGlobal: true }),
            throttler_1.ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 60 }]),
            schedule_1.ScheduleModule.forRoot(),
            prisma_module_1.PrismaModule,
            token_crypto_module_1.TokenCryptoModule,
            email_module_1.EmailModule,
            activity_module_1.ActivityModule,
            organization_module_1.OrganizationModule,
            auth_module_1.AuthModule,
            users_module_1.UsersModule,
            plans_module_1.PlansModule,
            quota_module_1.QuotaModule,
            audit_module_1.AuditModule,
            repository_module_1.RepositoryModule,
            report_module_1.ReportModule,
            github_module_1.GithubModule,
            gitlab_module_1.GitlabModule,
            analytics_module_1.AnalyticsModule,
            compliance_module_1.ComplianceModule,
            admin_module_1.AdminModule,
            badge_module_1.BadgeModule,
            webhooks_module_1.WebhooksModule,
            github_app_module_1.GithubAppModule,
            review_rules_module_1.ReviewRulesModule,
            bitbucket_module_1.BitbucketModule,
            fix_module_1.FixModule,
            alignment_lab_module_1.AlignmentLabModule,
            web_vitals_module_1.WebVitalsModule,
            public_scan_module_1.PublicScanModule,
            revenue_module_1.RevenueModule,
            contact_module_1.ContactModule,
        ],
        controllers: [app_controller_1.AppController],
        providers: [app_service_1.AppService, { provide: core_1.APP_GUARD, useClass: throttler_1.ThrottlerGuard }],
    })
], AppModule);
//# sourceMappingURL=app.module.js.map