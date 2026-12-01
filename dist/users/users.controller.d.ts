import type { Request } from 'express';
import { RequestUser } from '../auth/types';
import { UsersService } from './users.service';
import { QuotaService } from '../quota/quota.service';
import { ChangePlanDto } from './dto/change-plan.dto';
import { ActivityService } from '../activity/activity.service';
declare class DeleteAccountDto {
    confirmEmail: string;
}
export declare class UsersController {
    private readonly usersService;
    private readonly quotaService;
    private readonly activity;
    constructor(usersService: UsersService, quotaService: QuotaService, activity: ActivityService);
    getProfile(user: RequestUser): Promise<{
        name: string | null;
        plan: {
            name: string;
            id: string;
            createdAt: Date;
            slug: string;
            priceMonthlyCents: number;
            dailyAuditLimit: number | null;
            monthlyAuditLimit: number | null;
            repositoryScan: boolean;
            maxRepositories: number | null;
            alignmentLabEnabled: boolean;
            monthlyInvestigationLimit: number | null;
            monthlyRepoScanLimit: number | null;
            dueDiligence: boolean;
        };
        organization: {
            name: string;
            id: string;
            slug: string;
        } | null;
        id: string;
        createdAt: Date;
        email: string;
        badgeToken: string | null;
        role: import(".prisma/client").$Enums.Role;
        githubUsername: string | null;
        orgRole: import(".prisma/client").$Enums.OrgRole | null;
    }>;
    getUsage(user: RequestUser): Promise<{
        plan: {
            name: string;
            id: string;
            createdAt: Date;
            slug: string;
            priceMonthlyCents: number;
            dailyAuditLimit: number | null;
            monthlyAuditLimit: number | null;
            repositoryScan: boolean;
            maxRepositories: number | null;
            alignmentLabEnabled: boolean;
            monthlyInvestigationLimit: number | null;
            monthlyRepoScanLimit: number | null;
            dueDiligence: boolean;
        };
        scope: "organization" | "personal";
        organizationName: string | null;
        dailyUsed: number;
        dailyLimit: number | null;
        monthlyUsed: number;
        monthlyLimit: number | null;
        repoScansUsed: number;
        repoScanLimit: number | null;
        dueDiligence: boolean;
        teamInsights: boolean;
        planExpiresAt: Date | null;
        dailyResetsAt: Date;
        monthlyResetsAt: Date;
    }>;
    changePlan(user: RequestUser, dto: ChangePlanDto, req: Request): Promise<{
        applied: true;
        user: {
            name: string | null;
            plan: {
                name: string;
                id: string;
                createdAt: Date;
                slug: string;
                priceMonthlyCents: number;
                dailyAuditLimit: number | null;
                monthlyAuditLimit: number | null;
                repositoryScan: boolean;
                maxRepositories: number | null;
                alignmentLabEnabled: boolean;
                monthlyInvestigationLimit: number | null;
                monthlyRepoScanLimit: number | null;
                dueDiligence: boolean;
            };
            organization: {
                name: string;
                id: string;
                slug: string;
            } | null;
            id: string;
            createdAt: Date;
            email: string;
            badgeToken: string | null;
            role: import(".prisma/client").$Enums.Role;
            githubUsername: string | null;
            orgRole: import(".prisma/client").$Enums.OrgRole | null;
        };
        request?: undefined;
    } | {
        applied: false;
        request: {
            organization: {
                name: string;
                id: string;
            } | null;
            requestedPlan: {
                name: string;
                id: string;
                createdAt: Date;
                slug: string;
                priceMonthlyCents: number;
                dailyAuditLimit: number | null;
                monthlyAuditLimit: number | null;
                repositoryScan: boolean;
                maxRepositories: number | null;
                alignmentLabEnabled: boolean;
                monthlyInvestigationLimit: number | null;
                monthlyRepoScanLimit: number | null;
                dueDiligence: boolean;
            };
            reviewedBy: {
                name: string | null;
                id: string;
                email: string;
            } | null;
        } & {
            status: import(".prisma/client").$Enums.PlanRequestStatus;
            id: string;
            userId: string;
            organizationId: string | null;
            createdAt: Date;
            requestedPlanId: string;
            reviewedById: string | null;
            note: string | null;
            reviewedAt: Date | null;
        };
        user?: undefined;
    }>;
    listMyPlanRequests(user: RequestUser): Promise<({
        organization: {
            name: string;
            id: string;
        } | null;
        requestedPlan: {
            name: string;
            id: string;
            createdAt: Date;
            slug: string;
            priceMonthlyCents: number;
            dailyAuditLimit: number | null;
            monthlyAuditLimit: number | null;
            repositoryScan: boolean;
            maxRepositories: number | null;
            alignmentLabEnabled: boolean;
            monthlyInvestigationLimit: number | null;
            monthlyRepoScanLimit: number | null;
            dueDiligence: boolean;
        };
        reviewedBy: {
            name: string | null;
            id: string;
            email: string;
        } | null;
    } & {
        status: import(".prisma/client").$Enums.PlanRequestStatus;
        id: string;
        userId: string;
        organizationId: string | null;
        createdAt: Date;
        requestedPlanId: string;
        reviewedById: string | null;
        note: string | null;
        reviewedAt: Date | null;
    })[]>;
    getBadgeToken(user: RequestUser): Promise<{
        badgeToken: string;
    }>;
    rotateBadgeToken(user: RequestUser): Promise<{
        badgeToken: string;
    }>;
    getApiKey(user: RequestUser): Promise<{
        apiKey: string;
    }>;
    rotateApiKey(user: RequestUser): Promise<{
        apiKey: string;
    }>;
    deleteAccount(user: RequestUser, dto: DeleteAccountDto): Promise<{
        deleted: boolean;
    }>;
}
export {};
