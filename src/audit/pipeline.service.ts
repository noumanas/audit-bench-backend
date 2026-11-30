import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { LlmService } from '../llm/llm.service';
import { AuditCacheService, CachedAuditResult, cacheExtraKey } from './cache.service';
import { WithdrawnFinding, auditResultSchema } from '../common/finding.schema';
import { AuditResult, Finding, LlmProviderName, TokenUsage, ZERO_USAGE, addUsage } from '../common/types';
import { verdictForSeverities, worstVerdict } from '../common/verdict';
import { LineRange, overlapsAny } from '../common/diff-ranges';
import { withoutSourceCode } from './stage1/types';
import { runStage1 } from './stage1/run-stage1';
import { stage1ToFindings } from './stage1/to-findings';
import { filterStage1ToRanges } from './stage1/filter-to-ranges';
import { findingFingerprint } from '../common/finding-fingerprint';
import { buildDiffPrompt, buildFocusedPrompt } from './stage2/focused-prompt';
import { calibrateFindings } from './stage2/calibrate';
import { SEVERE, applyVerification, buildVerifyPrompt, verifyResultSchema } from './stage2/verify-findings';
import { DEFAULT_THRESHOLDS, ReviewThresholds, isDefaultThresholds, toolEnabled } from '../common/review-thresholds';

export interface PipelineInput {
  filename: string;
  language?: string;
  code: string;
  provider: LlmProviderName;
  focusAreas?: string[];
  repoContext?: string;
  /** Scopes the whole run to a PR/MR's changed lines — see filterStage1ToRanges. */
  changedLineRanges?: LineRange[];
  /**
   * Never call the AI: return Stage 1's findings even when it flags risky
   * code. Used for free anonymous scans. A cached full result is still
   * served (it costs nothing), but a local-only result is never cached, so
   * it can't later stand in for a real AI review of the same code.
   */
  localOnly?: boolean;
  /** The team's rules as prompt text — see ReviewRulesService. */
  teamRules?: string;
  /** Learned "don't flag this" fingerprints: such findings are dropped, whatever the AI says. */
  suppressFingerprints?: string[];
  /** Changes whenever the rules do, so a cached review made under other rules isn't reused. */
  rulesKey?: string;
  /** PR/MR reviews: unchanged code elsewhere that uses what this file's changes touch. */
  relatedContext?: string;
  /** The team's review strictness (ReviewSettings); defaults when absent. */
  thresholds?: ReviewThresholds;
}

export interface PipelineOptions {
  /**
   * Called immediately before the (only) LLM call this run will make —
   * i.e. only when Stage 1 found something worth escalating. Throw here to
   * block the call (e.g. over quota) before spending anything on it. Never
   * called for a cache hit or a Stage-1-only ("clean") result.
   */
  beforeAiCall?: () => Promise<void>;
}

export interface PipelineOutput {
  result: CachedAuditResult;
  fromCache: boolean;
  /** Tokens actually spent on THIS call — zero for a cache hit or a Stage-1-only ("clean") result. */
  usage: TokenUsage;
}

const LOW_CONFIDENCE_THRESHOLD = 0.6;

/**
 * The rules part of the cache key. Callers pass rulesKey (a hash of the
 * team's rules, suppressions included); if one passes team rules or
 * suppressions without it, they're hashed here, so a result filtered for
 * one team can never be served to another.
 */
export function pipelineRulesKey(
  input: Pick<PipelineInput, 'rulesKey' | 'teamRules' | 'suppressFingerprints' | 'thresholds'>,
): string | undefined {
  if (input.rulesKey) return input.rulesKey;
  const suppress = [...(input.suppressFingerprints ?? [])].sort();
  const thresholds = input.thresholds && !isDefaultThresholds(input.thresholds) ? input.thresholds : undefined;
  if (!input.teamRules && !suppress.length && !thresholds) return undefined;
  return createHash('sha256')
    .update(JSON.stringify({ teamRules: input.teamRules ?? '', suppress, ...(thresholds ? { thresholds } : {}) }))
    .digest('hex')
    .slice(0, 16);
}

@Injectable()
export class PipelineService {
  private readonly logger = new Logger(PipelineService.name);

  constructor(
    private readonly llm: LlmService,
    private readonly cache: AuditCacheService,
  ) {}

  async run(input: PipelineInput, opts: PipelineOptions = {}): Promise<PipelineOutput> {
    // A PR/MR review sends its changed hunks to the AI whatever Stage 1
    // found: Stage 1 only flags JavaScript/TypeScript functions and Python
    // errors, so gating on it left most PRs (Java, Go, Kotlin…) unreviewed.
    const diffReview = !input.localOnly && Boolean(input.changedLineRanges?.length);
    const hash = this.cache.hashFor(
      input.code,
      input.provider,
      input.focusAreas,
      input.changedLineRanges,
      cacheExtraKey(
        pipelineRulesKey(input),
        input.relatedContext,
        input.localOnly && input.changedLineRanges?.length ? 'local' : undefined,
      ),
    );
    const suppressed = new Set(input.suppressFingerprints ?? []);
    const keep = <T extends { category?: string | null; title: string }>(findings: T[]) =>
      suppressed.size ? findings.filter((f) => !suppressed.has(findingFingerprint(f))) : findings;
    const cached = await this.cache.lookup(hash);
    // A full PR review always gets an AI pass, so a cached local-only result
    // (stored under this key before the mode was part of it) doesn't count.
    if (cached && !(diffReview && !cached.aiInvoked)) {
      return { result: cached, fromCache: true, usage: ZERO_USAGE };
    }

    const thresholds = input.thresholds ?? DEFAULT_THRESHOLDS;
    const fullStage1 = await runStage1(input.code, input.filename, thresholds);
    const stage1 = input.changedLineRanges ? filterStage1ToRanges(fullStage1, input.changedLineRanges) : fullStage1;
    // filterStage1ToRanges keeps every function (Stage 2 needs them for
    // context), so complexity findings must be scoped here: a PR shouldn't be
    // told to refactor a function it never touched.
    const ranges = input.changedLineRanges;
    const baseFindings = keep(
      stage1ToFindings(stage1, thresholds).filter(
        (f) => !ranges?.length || f.line == null || overlapsAny(f.line, f.endLine ?? f.line, ranges),
      ),
    ).map((f) => ({ ...f, source: 'tool' as const }));

    let result: CachedAuditResult;
    let usage: TokenUsage = ZERO_USAGE;

    if (!stage1.clean && input.localOnly) {
      return {
        result: {
          verdict: verdictForSeverities(baseFindings),
          summary: `Local checks found ${baseFindings.length} issue(s) and flagged ${stage1.riskyFunctions.length} function(s) that would get an AI review on a full scan.`,
          findings: baseFindings,
          stage1: withoutSourceCode(stage1),
          aiInvoked: false,
        },
        fromCache: false,
        usage,
      };
    }

    if (stage1.clean && !diffReview) {
      result = {
        verdict: verdictForSeverities(baseFindings),
        summary:
          baseFindings.length > 0
            ? `Local checks (JavaScript/TypeScript, Python, complexity, formatting) found ${baseFindings.length} minor issue(s). Nothing here warranted an AI review, so no AI credits were used.`
            : 'Local checks (JavaScript/TypeScript, Python, complexity, formatting) found nothing. No AI credits were used.',
        findings: baseFindings,
        stage1,
        aiInvoked: false,
      };
    } else {
      await opts.beforeAiCall?.();

      const prompt = diffReview
        ? buildDiffPrompt({
            filename: input.filename,
            language: input.language,
            code: input.code,
            changedRanges: input.changedLineRanges!,
            relatedContext: input.relatedContext,
            repoContext: input.repoContext,
            focusAreas: input.focusAreas,
            teamRules: input.teamRules,
            functions: stage1.functions,
          })
        : buildFocusedPrompt({
            filename: input.filename,
            language: input.language,
            riskyFunctions: stage1.riskyFunctions,
            allFunctions: stage1.functions,
            repoContext: input.repoContext,
            focusAreas: input.focusAreas,
            teamRules: input.teamRules,
          });

      const first = await this.llm.completeStructured<AuditResult>(input.provider, prompt, auditResultSchema);
      let aiResult = first.result;
      usage = addUsage(usage, first.usage);

      // The independent check below already re-examines every critical/high
      // finding, so re-running the whole review on a bigger (slower) model for
      // the same unsure findings is skipped while that check is on.
      const needsEscalation =
        process.env.VERIFY_SEVERE_FINDINGS === 'false' &&
        this.llm.hasEscalationModel(input.provider) &&
        aiResult.findings.some(
          (f) => f.confidence < LOW_CONFIDENCE_THRESHOLD && (f.severity === 'critical' || f.severity === 'high'),
        );

      if (needsEscalation) {
        try {
          const escalated = await this.llm.completeStructured<AuditResult>(input.provider, prompt, auditResultSchema, {
            escalate: true,
          });
          aiResult = escalated.result;
          usage = addUsage(usage, escalated.usage);
        } catch (err) {
          this.logger.warn(`Escalation pass failed, keeping first-pass result: ${(err as Error).message}`);
        }
      }

      // Optional suggestions belong to PR reviews (listed in the summary), and
      // only when the team wants them. Audits and scans never carry them, so
      // clients that predate "info" (the VS Code extension, the CLI) never see one.
      const allowInfo = diffReview && thresholds.optionalSuggestions;
      // "verification" and "source" are ours to set, never the reviewing model's.
      const reviewed = aiResult.findings.map((f) => ({ ...f, verification: undefined, source: 'ai' as const }));
      const { findings: calibrated, report } = calibrateFindings(
        allowInfo ? reviewed : reviewed.filter((f) => f.severity !== 'info'),
        thresholds,
      );
      if (report.unsupported || report.downgraded || report.duplicates) {
        this.logger.log(
          `Calibrated ${input.filename}: ${report.unsupported} withheld (low confidence), ${report.downgraded} downgraded, ${report.duplicates} merged`,
        );
      }
      const kept = keep(calibrated);
      const verified = await this.verifySevere(input, kept, diffReview);
      if (verified.usage) usage = addUsage(usage, verified.usage);
      const aiFindings = verified.findings;
      const untouched =
        aiFindings.length === aiResult.findings.length &&
        !report.downgraded &&
        !report.duplicates &&
        !verified.changed;
      const findings = [...baseFindings, ...aiFindings];
      result = {
        // If calibration or the team's rules changed anything, judge what's left rather than the AI's verdict on all of it.
        verdict: worstVerdict([
          untouched ? aiResult.verdict : verdictForSeverities(aiFindings),
          verdictForSeverities(baseFindings),
        ]),
        summary: aiResult.summary,
        findings,
        stage1,
        aiInvoked: true,
        ...(verified.withdrawn.length ? { withdrawn: verified.withdrawn } : {}),
      };
    }

    // Never store source: reports and the cache keep line numbers and findings only.
    result = { ...result, stage1: result.stage1 ? withoutSourceCode(result.stage1) : result.stage1 };
    await this.cache.store(hash, result);
    return { result, fromCache: false, usage };
  }

  /**
   * The independent check of critical and high findings (verify-findings.ts):
   * one extra AI call per file, and only when the review found something
   * severe, which is where a wrong finding hurts most. Turn it off with
   * VERIFY_SEVERE_FINDINGS=false. If the check fails, the findings stand.
   */
  private async verifySevere(
    input: PipelineInput,
    findings: Finding[],
    diffReview: boolean,
  ): Promise<{ findings: Finding[]; changed: boolean; withdrawn: WithdrawnFinding[]; usage?: TokenUsage }> {
    const severe = findings.filter((f) => SEVERE.has(f.severity));
    const off = process.env.VERIFY_SEVERE_FINDINGS === 'false' || !toolEnabled(input.thresholds, 'second-check');
    if (!severe.length || off) return { findings, changed: false, withdrawn: [] };
    try {
      const prompt = buildVerifyPrompt({
        filename: input.filename,
        language: input.language,
        code: input.code,
        findings: severe,
        changedRanges: diffReview ? input.changedLineRanges : undefined,
        relatedContext: input.relatedContext,
      });
      const { result, usage } = await this.llm.completeStructured(input.provider, prompt, verifyResultSchema);
      const { findings: out, report } = applyVerification(findings, severe, result.results);
      if (report.rejected.length || report.uncertain) {
        this.logger.log(
          `Verified ${input.filename}: ${report.confirmed} confirmed, ${report.uncertain} uncertain (downgraded), ${report.rejected.length} rejected` +
            (report.rejected.length ? ` [${report.rejected.map((r) => `${r.title}: ${r.reason}`).join(' | ')}]` : ''),
        );
      }
      return {
        findings: out,
        changed: report.rejected.length > 0 || report.uncertain > 0,
        withdrawn: report.rejected,
        usage,
      };
    } catch (err) {
      this.logger.warn(`Verification of ${input.filename} failed, keeping findings as reviewed: ${(err as Error).message}`);
      return { findings, changed: false, withdrawn: [] };
    }
  }
}
