import { AnalyticsService } from './analytics.service';
import { DoraService } from './dora.service';
import { QuotaService } from '../quota/quota.service';
import { RequestUser } from '../auth/types';
export declare class AnalyticsController {
    private readonly analyticsService;
    private readonly doraService;
    private readonly quota;
    constructor(analyticsService: AnalyticsService, doraService: DoraService, quota: QuotaService);
    overview(user: RequestUser, days?: string, repo?: string): Promise<import("./analytics.types").AnalyticsOverview>;
    trend(user: RequestUser, days?: string, repo?: string): Promise<import("./analytics.types").AnalyticsTrend>;
    findings(user: RequestUser, days?: string, repo?: string, scope?: string): Promise<import("./findings-report").FindingsReport>;
    prReviews(user: RequestUser, days?: string, repo?: string): Promise<import("./pr-review-report").PrReviewReport>;
    repos(user: RequestUser): Promise<string[]>;
    doraRepos(user: RequestUser): Promise<string[]>;
    dora(user: RequestUser, repo?: string, days?: string): Promise<import("./dora").DoraMetrics>;
}
