import { LlmService } from '../llm/llm.service';
import { AuditCacheService, CachedAuditResult } from './cache.service';
import { LlmProviderName, TokenUsage } from '../common/types';
import { LineRange } from '../common/diff-ranges';
import { ReviewThresholds } from '../common/review-thresholds';
export interface PipelineInput {
    filename: string;
    language?: string;
    code: string;
    provider: LlmProviderName;
    focusAreas?: string[];
    repoContext?: string;
    changedLineRanges?: LineRange[];
    localOnly?: boolean;
    teamRules?: string;
    suppressFingerprints?: string[];
    rulesKey?: string;
    relatedContext?: string;
    thresholds?: ReviewThresholds;
}
export interface PipelineOptions {
    beforeAiCall?: () => Promise<void>;
}
export interface PipelineOutput {
    result: CachedAuditResult;
    fromCache: boolean;
    usage: TokenUsage;
}
export declare function pipelineRulesKey(input: Pick<PipelineInput, 'rulesKey' | 'teamRules' | 'suppressFingerprints' | 'thresholds'>): string | undefined;
export declare class PipelineService {
    private readonly llm;
    private readonly cache;
    private readonly logger;
    constructor(llm: LlmService, cache: AuditCacheService);
    run(input: PipelineInput, opts?: PipelineOptions): Promise<PipelineOutput>;
    private verifySevere;
}
