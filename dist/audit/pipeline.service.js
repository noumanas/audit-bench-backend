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
var PipelineService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.PipelineService = void 0;
exports.pipelineRulesKey = pipelineRulesKey;
const crypto_1 = require("crypto");
const common_1 = require("@nestjs/common");
const llm_service_1 = require("../llm/llm.service");
const cache_service_1 = require("./cache.service");
const finding_schema_1 = require("../common/finding.schema");
const types_1 = require("../common/types");
const verdict_1 = require("../common/verdict");
const diff_ranges_1 = require("../common/diff-ranges");
const types_2 = require("./stage1/types");
const run_stage1_1 = require("./stage1/run-stage1");
const to_findings_1 = require("./stage1/to-findings");
const filter_to_ranges_1 = require("./stage1/filter-to-ranges");
const finding_fingerprint_1 = require("../common/finding-fingerprint");
const focused_prompt_1 = require("./stage2/focused-prompt");
const calibrate_1 = require("./stage2/calibrate");
const verify_findings_1 = require("./stage2/verify-findings");
const review_thresholds_1 = require("../common/review-thresholds");
const LOW_CONFIDENCE_THRESHOLD = 0.6;
function pipelineRulesKey(input) {
    if (input.rulesKey)
        return input.rulesKey;
    const suppress = [...(input.suppressFingerprints ?? [])].sort();
    const thresholds = input.thresholds && !(0, review_thresholds_1.isDefaultThresholds)(input.thresholds) ? input.thresholds : undefined;
    if (!input.teamRules && !suppress.length && !thresholds)
        return undefined;
    return (0, crypto_1.createHash)('sha256')
        .update(JSON.stringify({ teamRules: input.teamRules ?? '', suppress, ...(thresholds ? { thresholds } : {}) }))
        .digest('hex')
        .slice(0, 16);
}
let PipelineService = PipelineService_1 = class PipelineService {
    llm;
    cache;
    logger = new common_1.Logger(PipelineService_1.name);
    constructor(llm, cache) {
        this.llm = llm;
        this.cache = cache;
    }
    async run(input, opts = {}) {
        const diffReview = !input.localOnly && Boolean(input.changedLineRanges?.length);
        const hash = this.cache.hashFor(input.code, input.provider, input.focusAreas, input.changedLineRanges, (0, cache_service_1.cacheExtraKey)(pipelineRulesKey(input), input.relatedContext, input.localOnly && input.changedLineRanges?.length ? 'local' : undefined));
        const suppressed = new Set(input.suppressFingerprints ?? []);
        const keep = (findings) => suppressed.size ? findings.filter((f) => !suppressed.has((0, finding_fingerprint_1.findingFingerprint)(f))) : findings;
        const cached = await this.cache.lookup(hash);
        if (cached && !(diffReview && !cached.aiInvoked)) {
            return { result: cached, fromCache: true, usage: types_1.ZERO_USAGE };
        }
        const thresholds = input.thresholds ?? review_thresholds_1.DEFAULT_THRESHOLDS;
        const fullStage1 = await (0, run_stage1_1.runStage1)(input.code, input.filename, thresholds);
        const stage1 = input.changedLineRanges ? (0, filter_to_ranges_1.filterStage1ToRanges)(fullStage1, input.changedLineRanges) : fullStage1;
        const ranges = input.changedLineRanges;
        const baseFindings = keep((0, to_findings_1.stage1ToFindings)(stage1, thresholds).filter((f) => !ranges?.length || f.line == null || (0, diff_ranges_1.overlapsAny)(f.line, f.endLine ?? f.line, ranges))).map((f) => ({ ...f, source: 'tool' }));
        let result;
        let usage = types_1.ZERO_USAGE;
        if (!stage1.clean && input.localOnly) {
            return {
                result: {
                    verdict: (0, verdict_1.verdictForSeverities)(baseFindings),
                    summary: `Local checks found ${baseFindings.length} issue(s) and flagged ${stage1.riskyFunctions.length} function(s) that would get an AI review on a full scan.`,
                    findings: baseFindings,
                    stage1: (0, types_2.withoutSourceCode)(stage1),
                    aiInvoked: false,
                },
                fromCache: false,
                usage,
            };
        }
        if (stage1.clean && !diffReview) {
            result = {
                verdict: (0, verdict_1.verdictForSeverities)(baseFindings),
                summary: baseFindings.length > 0
                    ? `Local checks (JavaScript/TypeScript, Python, complexity, formatting) found ${baseFindings.length} minor issue(s). Nothing here warranted an AI review, so no AI credits were used.`
                    : 'Local checks (JavaScript/TypeScript, Python, complexity, formatting) found nothing. No AI credits were used.',
                findings: baseFindings,
                stage1,
                aiInvoked: false,
            };
        }
        else {
            await opts.beforeAiCall?.();
            const prompt = diffReview
                ? (0, focused_prompt_1.buildDiffPrompt)({
                    filename: input.filename,
                    language: input.language,
                    code: input.code,
                    changedRanges: input.changedLineRanges,
                    relatedContext: input.relatedContext,
                    repoContext: input.repoContext,
                    focusAreas: input.focusAreas,
                    teamRules: input.teamRules,
                    functions: stage1.functions,
                })
                : (0, focused_prompt_1.buildFocusedPrompt)({
                    filename: input.filename,
                    language: input.language,
                    riskyFunctions: stage1.riskyFunctions,
                    allFunctions: stage1.functions,
                    repoContext: input.repoContext,
                    focusAreas: input.focusAreas,
                    teamRules: input.teamRules,
                });
            const first = await this.llm.completeStructured(input.provider, prompt, finding_schema_1.auditResultSchema);
            let aiResult = first.result;
            usage = (0, types_1.addUsage)(usage, first.usage);
            const needsEscalation = process.env.VERIFY_SEVERE_FINDINGS === 'false' &&
                this.llm.hasEscalationModel(input.provider) &&
                aiResult.findings.some((f) => f.confidence < LOW_CONFIDENCE_THRESHOLD && (f.severity === 'critical' || f.severity === 'high'));
            if (needsEscalation) {
                try {
                    const escalated = await this.llm.completeStructured(input.provider, prompt, finding_schema_1.auditResultSchema, {
                        escalate: true,
                    });
                    aiResult = escalated.result;
                    usage = (0, types_1.addUsage)(usage, escalated.usage);
                }
                catch (err) {
                    this.logger.warn(`Escalation pass failed, keeping first-pass result: ${err.message}`);
                }
            }
            const allowInfo = diffReview && thresholds.optionalSuggestions;
            const reviewed = aiResult.findings.map((f) => ({ ...f, verification: undefined, source: 'ai' }));
            const { findings: calibrated, report } = (0, calibrate_1.calibrateFindings)(allowInfo ? reviewed : reviewed.filter((f) => f.severity !== 'info'), thresholds);
            if (report.unsupported || report.downgraded || report.duplicates) {
                this.logger.log(`Calibrated ${input.filename}: ${report.unsupported} withheld (low confidence), ${report.downgraded} downgraded, ${report.duplicates} merged`);
            }
            const kept = keep(calibrated);
            const verified = await this.verifySevere(input, kept, diffReview);
            if (verified.usage)
                usage = (0, types_1.addUsage)(usage, verified.usage);
            const aiFindings = verified.findings;
            const untouched = aiFindings.length === aiResult.findings.length &&
                !report.downgraded &&
                !report.duplicates &&
                !verified.changed;
            const findings = [...baseFindings, ...aiFindings];
            result = {
                verdict: (0, verdict_1.worstVerdict)([
                    untouched ? aiResult.verdict : (0, verdict_1.verdictForSeverities)(aiFindings),
                    (0, verdict_1.verdictForSeverities)(baseFindings),
                ]),
                summary: aiResult.summary,
                findings,
                stage1,
                aiInvoked: true,
                ...(verified.withdrawn.length ? { withdrawn: verified.withdrawn } : {}),
            };
        }
        result = { ...result, stage1: result.stage1 ? (0, types_2.withoutSourceCode)(result.stage1) : result.stage1 };
        await this.cache.store(hash, result);
        return { result, fromCache: false, usage };
    }
    async verifySevere(input, findings, diffReview) {
        const severe = findings.filter((f) => verify_findings_1.SEVERE.has(f.severity));
        const off = process.env.VERIFY_SEVERE_FINDINGS === 'false' || !(0, review_thresholds_1.toolEnabled)(input.thresholds, 'second-check');
        if (!severe.length || off)
            return { findings, changed: false, withdrawn: [] };
        try {
            const prompt = (0, verify_findings_1.buildVerifyPrompt)({
                filename: input.filename,
                language: input.language,
                code: input.code,
                findings: severe,
                changedRanges: diffReview ? input.changedLineRanges : undefined,
                relatedContext: input.relatedContext,
            });
            const { result, usage } = await this.llm.completeStructured(input.provider, prompt, verify_findings_1.verifyResultSchema);
            const { findings: out, report } = (0, verify_findings_1.applyVerification)(findings, severe, result.results);
            if (report.rejected.length || report.uncertain) {
                this.logger.log(`Verified ${input.filename}: ${report.confirmed} confirmed, ${report.uncertain} uncertain (downgraded), ${report.rejected.length} rejected` +
                    (report.rejected.length ? ` [${report.rejected.map((r) => `${r.title}: ${r.reason}`).join(' | ')}]` : ''));
            }
            return {
                findings: out,
                changed: report.rejected.length > 0 || report.uncertain > 0,
                withdrawn: report.rejected,
                usage,
            };
        }
        catch (err) {
            this.logger.warn(`Verification of ${input.filename} failed, keeping findings as reviewed: ${err.message}`);
            return { findings, changed: false, withdrawn: [] };
        }
    }
};
exports.PipelineService = PipelineService;
exports.PipelineService = PipelineService = PipelineService_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [llm_service_1.LlmService,
        cache_service_1.AuditCacheService])
], PipelineService);
//# sourceMappingURL=pipeline.service.js.map