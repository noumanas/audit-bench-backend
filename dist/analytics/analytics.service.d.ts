import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceActor } from '../common/workspace-scope';
import { FindingsReport } from './findings-report';
import { PrReviewReport } from './pr-review-report';
import type { AnalyticsOverview, AnalyticsTrend } from './analytics.types';
export declare class AnalyticsService {
    private readonly prisma;
    constructor(prisma: PrismaService);
    private loadResourceScores;
    private usageTotals;
    private readAll;
    private static page;
    findings(actor: WorkspaceActor, windowDays: number, scope: 'security' | 'all', repoFilter?: string): Promise<FindingsReport>;
    prReviews(actor: WorkspaceActor, windowDays: number, repoFilter?: string): Promise<PrReviewReport>;
    repos(actor: WorkspaceActor): Promise<string[]>;
    overview(actor: WorkspaceActor, windowDays: number, repoFilter?: string): Promise<AnalyticsOverview>;
    trend(actor: WorkspaceActor, windowDays: number, repoFilter?: string): Promise<AnalyticsTrend>;
}
