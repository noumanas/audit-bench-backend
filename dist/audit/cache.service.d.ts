import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditResult } from '../common/types';
import { LineRange } from '../common/diff-ranges';
import { Stage1Result } from './stage1/types';
import { WithdrawnFinding } from '../common/finding.schema';
export declare const REVIEW_ENGINE_VERSION = "engine-v3";
export interface CachedAuditResult extends AuditResult {
    stage1: Stage1Result | null;
    aiInvoked: boolean;
    withdrawn?: WithdrawnFinding[];
}
export declare function cacheExtraKey(rulesKey?: string, relatedContext?: string, mode?: 'local'): string | undefined;
export declare class AuditCacheService {
    private readonly prisma;
    constructor(prisma: PrismaService);
    hashFor(content: string, provider: string, focusAreas?: string[], changedRanges?: LineRange[], rulesKey?: string): string;
    exists(contentHash: string): Promise<boolean>;
    peek(contentHash: string): Promise<{
        aiInvoked: boolean;
    } | null>;
    lookup(contentHash: string): Promise<CachedAuditResult | null>;
    store(contentHash: string, result: CachedAuditResult): Promise<void>;
}
export declare function withdrawnJson(withdrawn: WithdrawnFinding[] | undefined): Prisma.InputJsonValue | Prisma.NullTypes.DbNull;
