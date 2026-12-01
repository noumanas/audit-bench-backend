import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import pLimit = require('p-limit');
import { reviewFailureReason } from '../common/review-failure';
import { PrismaService } from '../prisma/prisma.service';
import { LlmService } from '../llm/llm.service';
import { QuotaService } from '../quota/quota.service';
import { PipelineService } from '../audit/pipeline.service';
import { AuditCacheService, cacheExtraKey, withdrawnJson } from '../audit/cache.service';
import { runStage1 } from '../audit/stage1/run-stage1';
import { filterStage1ToRanges } from '../audit/stage1/filter-to-ranges';
import { detectLanguage, isReviewablePath } from '../common/language';
import { extractZip } from '../analysis/file-walker';
import { detectFramework } from '../analysis/framework-detector';
import { buildDependencyGraph } from '../analysis/dependency-graph';
import { findDeadCode } from '../analysis/dead-code';
import { findDuplicates } from '../analysis/duplicate-code';
import { scanChangedLinesForSecrets, scanSecrets, uniqueSecretCount } from '../analysis/secrets-scanner';
import { reviewLimitsFor } from '../common/review-limits';
import { MAX_SKIPPED_LISTED, SkippedFile, SkipReason, classifyNonAuthored } from '../analysis/generated-files';
import { auditChangedDependencies, auditDependencies, DependencyVulnerability } from '../analysis/dependency-audit';
import { auditLicenses } from '../analysis/license-audit';
import { estimateTestCoverage } from '../analysis/test-coverage';
import {
  buildArchitecturePrompt,
  architectureAssessmentSchema,
  ArchitectureAssessment,
} from '../audit/architecture-detector';
import { assessTdd } from './tdd-assessment';
import { aggregateRisk } from './risk-aggregation';
import { reconcileVerdict } from './reconcile-verdict';
import { ScannedFile, ContributorStat } from '../analysis/types';
import { LlmProviderName, ZERO_USAGE, addUsage } from '../common/types';
import { worstVerdict } from '../common/verdict';
import { Prisma, ScanSourceType } from '@prisma/client';
import { PrFeedbackService } from '../pr-feedback/pr-feedback.service';
import { PrSnapshot, readinessForScan } from '../common/merge-readiness';
import { matchesGlob } from '../common/finding-fingerprint';
import { relatedContextFor, testContextFor } from '../analysis/related-context';
import { definitionContextFor } from '../analysis/definition-context';
import { toolEnabled } from '../common/review-thresholds';
import {
  NO_RULES,
  ReviewRules,
  ReviewRulesService,
  repoFromSourceName,
  repoRulesFile,
  rulesPromptText,
  withRulesFile,
} from '../review-rules/review-rules.service';
import {
  PrInsights,
  buildInsightsPrompt,
  safeMermaid,
  deterministicChecks,
  prInsightsSchema,
  reconcileReadiness,
  softenWordingChecks,
} from '../pr-feedback/pr-insights';
import { PrContext, PrFeedback } from '../pr-feedback/pr-feedback.types';
import { withoutConflictingReplacements } from '../pr-feedback/inline-comment';
import { Finding, FindingStatus, FindingStatuses, FINDING_STATUSES, WithdrawnFinding } from '../common/finding.schema';
import { FeedbackReason } from '../common/feedback-reason';
import { RepoRef } from '../common/repo-ref.types';
import { deriveRepoKey } from '../common/repo-key';
import { WorkspaceActor, workspaceWhere, canViewResource } from '../common/workspace-scope';

// Files a senior reviewer opens first: accounts, money and data access.
const RISKY_PATH =
  /(auth|login|logon|signin|signup|password|passwd|pwd|reset|token|session|oauth|permission|admin|payment|billing|invoice|checkout|discount|credit|refund|wallet|order|connectionstring|connection_string|secret|crypto|controller|function|handler|endpoint|api)/i;
const DATA_FILE = /\.(json|ya?ml|prisma|sql)$/i;

/**
 * The files the review reads, riskiest first, and why each other file was
 * left out — so a report says "97 not reviewed: 60 not source code, 37 over
 * the file limit" instead of skipping them silently.
 */
function selectFilesToAnalyze(files: ScannedFile[], max: number): { selected: ScannedFile[]; skipped: SkippedFile[] } {
  const skipped: SkippedFile[] = [];
  const analyzable = files.filter((f) => {
    const ok = isReviewablePath(f.path);
    if (!ok) skipped.push({ path: f.path, reason: 'not_source' });
    return ok;
  });

  // Code before config and data files; within code, risky paths, then source directories.
  const priority = (p: string) =>
    (DATA_FILE.test(p) ? 4 : 0) +
    (RISKY_PATH.test(p.split('/').slice(-2).join('/')) ? 0 : 1) +
    (/(^|\/)(src|app|pages|api|lib)\//.test(p) ? 0 : 1);

  const sorted = analyzable.sort((a, b) => priority(a.path) - priority(b.path) || a.path.localeCompare(b.path));
  for (const f of sorted.slice(max)) skipped.push({ path: f.path, reason: 'file_limit' });
  return { selected: sorted.slice(0, max), skipped };
}

/** Skipped files as stored on the scan: every count, and the paths up to MAX_SKIPPED_LISTED. */
function skippedSummary(skipped: SkippedFile[]): Prisma.InputJsonValue {
  const counts: Partial<Record<SkipReason, number>> = {};
  for (const s of skipped) counts[s.reason] = (counts[s.reason] ?? 0) + 1;
  return { counts, files: skipped.slice(0, MAX_SKIPPED_LISTED) } as unknown as Prisma.InputJsonValue;
}

/** Splits out generated and vendored files, recording each as skipped. */
function partitionAuthored(files: ScannedFile[], skipped: SkippedFile[]) {
  const authored: ScannedFile[] = [];
  const generated: ScannedFile[] = [];
  for (const f of files) {
    const kind = classifyNonAuthored(f.path, f.content);
    if (!kind) authored.push(f);
    else {
      skipped.push({ path: f.path, reason: kind });
      if (kind === 'generated') generated.push(f);
    }
  }
  return { authored, generated };
}

/** Extra behaviour for a scan that doesn't come from a signed-in user's own quota — see PublicScanService. */
export interface ScanOptions {
  /** Skip the plan/repository-count gate (the caller enforces its own limits). */
  skipQuota?: boolean;
  /** Never call the AI — Stage 1 and cross-file analysis only. */
  localOnly?: boolean;
  isPublic?: boolean;
  shareId?: string;
  requesterIpHash?: string;
  /** GitHub PR reviews — merge state and CI checks, see common/merge-readiness.ts. */
  prSnapshot?: PrSnapshot;
  /** PR/MR reviews: the whole repository at the PR's commit, to show the AI where changed code is used. Not stored. */
  repoFiles?: ScannedFile[];
}

interface JobDataBase {
  sourceName: string;
  localOnly?: boolean;
  isPublic?: boolean;
  shareId?: string;
  requesterIpHash?: string;
  prSnapshot?: Prisma.InputJsonValue;
  /** PR/MR reviews: 'open', 'merged' or 'closed'. */
  prState?: string;
  changedRanges?: Prisma.InputJsonValue;
  sourceType: ScanSourceType;
  pullRequestUrl?: string;
  prContext?: Prisma.InputJsonValue;
  repoRef?: Prisma.InputJsonValue;
  framework?: string | null;
  fileCount: number;
  dependencyGraph?: Prisma.InputJsonValue;
  circularImports?: Prisma.InputJsonValue;
  deadCode?: Prisma.InputJsonValue;
  duplicates?: Prisma.InputJsonValue;
  secrets?: Prisma.InputJsonValue;
  dependencyVulnerabilities?: Prisma.InputJsonValue;
  licenseFindings?: Prisma.InputJsonValue;
  testCoverage?: Prisma.InputJsonValue;
  contributorStats?: Prisma.InputJsonValue;
  skippedFiles?: Prisma.InputJsonValue;
}

const REPO_WIDE_SOURCE_TYPES = new Set<ScanSourceType>(['zip', 'github_repo', 'gitlab_repo', 'bitbucket_repo']);

@Injectable()
export class RepositoryService {
  private readonly logger = new Logger(RepositoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly config: ConfigService,
    private readonly quota: QuotaService,
    private readonly pipeline: PipelineService,
    private readonly cache: AuditCacheService,
    private readonly prFeedback: PrFeedbackService,
    private readonly reviewRules: ReviewRulesService,
  ) {}

  /** The team's rules for this source, and its files minus the paths those rules ignore. */
  private async applyRules<T extends { path: string }>(
    actor: WorkspaceActor,
    sourceName: string,
    sourceType: ScanSourceType,
    files: T[],
    rulesFile: string | null = null,
  ): Promise<{ rules: ReviewRules; files: T[] }> {
    const rules = withRulesFile(
      await this.reviewRules.rulesFor(
        { id: actor.id, organizationId: actor.organizationId },
        repoFromSourceName(sourceName, sourceType),
      ),
      rulesFile,
    );
    if (!rules.ignorePaths.length) return { rules, files };
    return { rules, files: files.filter((f) => !rules.ignorePaths.some((g) => matchesGlob(f.path, g))) };
  }

  async createScanJob(actor: WorkspaceActor, file: Express.Multer.File, provider?: string) {
    return this.createScanJobFromBuffer(actor, file.buffer, file.originalname, provider);
  }

  /** Shared by the zip-upload controller and the GitHub/GitLab repo-import flows. */
  async createScanJobFromBuffer(
    actor: WorkspaceActor,
    zipBuffer: Buffer,
    sourceName: string,
    provider?: string,
    sourceType: ScanSourceType = 'zip',
    // Set for github_repo / gitlab_repo — lets FixService branch off the
    // scanned ref and open a PR/MR once the user commits a fix.
    repoRef?: RepoRef,
    // Set for github_repo / gitlab_repo — per-contributor commit stats
    // fetched from the provider alongside the zip download (see
    // GithubController/GitlabController). Absent for a zip upload, which
    // has no git host to source this from.
    contributorStats?: ContributorStat[],
    opts: ScanOptions = {},
  ) {
    if (!opts.skipQuota) {
      await this.quota.assertCanScanNewRepository(actor.id, deriveRepoKey({ sourceName, repoRef }));
    }

    const providerName = this.llm.resolveProvider(provider);
    const maxFileSize = this.config.get<number>('MAX_FILE_SIZE_BYTES') || 200_000;
    const maxScanFiles = this.config.get<number>('MAX_SCAN_FILES') || 40;

    const skipped: SkippedFile[] = [];
    // Free public scans run under the anonymous system account, which has no rules.
    const extracted = extractZip(zipBuffer, maxFileSize, skipped);
    const { rules, files } = await this.applyRules(actor, sourceName, sourceType, extracted, repoRulesFile(extracted));
    const kept = new Set(files.map((f) => f.path));
    for (const f of extracted) if (!kept.has(f.path)) skipped.push({ path: f.path, reason: 'ignored_by_rule' });
    // Generated and vendored code is left out of every check by default; generated files are still searched for secrets.
    const { authored, generated } = partitionAuthored(files, skipped);
    const framework = detectFramework(files);
    const { graph, circular } = buildDependencyGraph(authored);
    const deadCode = findDeadCode(authored, graph);
    const duplicates = findDuplicates(authored);
    const secrets = scanSecrets([...authored, ...generated]);
    const testCoverage = estimateTestCoverage(authored);
    const [dependencyVulnerabilities, licenseFindings] = await Promise.all([
      auditDependencies(files),
      auditLicenses(files),
    ]);
    const selection = selectFilesToAnalyze(authored, maxScanFiles);
    skipped.push(...selection.skipped);
    const filesToAnalyze = selection.selected;
    const repoContext = `Detected framework: ${framework || 'unknown'}. Repository has ${files.length} files total; ${filesToAnalyze.length} selected for review, riskiest first.`;

    const job = await this.gateAndCreateJob(
      actor,
      filesToAnalyze,
      providerName,
      {
        sourceName,
        sourceType,
        repoRef: repoRef as unknown as Prisma.InputJsonValue,
        fileCount: files.length,
        framework,
        dependencyGraph: graph as unknown as Prisma.InputJsonValue,
        circularImports: circular as unknown as Prisma.InputJsonValue,
        deadCode: deadCode as unknown as Prisma.InputJsonValue,
        duplicates: duplicates as unknown as Prisma.InputJsonValue,
        secrets: secrets as unknown as Prisma.InputJsonValue,
        dependencyVulnerabilities: dependencyVulnerabilities as unknown as Prisma.InputJsonValue,
        licenseFindings: licenseFindings as unknown as Prisma.InputJsonValue,
        testCoverage: testCoverage as unknown as Prisma.InputJsonValue,
        ...(contributorStats ? { contributorStats: contributorStats as unknown as Prisma.InputJsonValue } : {}),
        skippedFiles: skippedSummary(skipped),
        localOnly: opts.localOnly,
        isPublic: opts.isPublic,
        shareId: opts.shareId,
        requesterIpHash: opts.requesterIpHash,
      },
      rules,
    );

    void this.processScan(job.id, filesToAnalyze, providerName, repoContext, Boolean(opts.localOnly), rules);
    return job;
  }

  /**
   * Reviews a GitHub PR / GitLab MR, scoped to the diff — each file's
   * `changedRanges` (set by the caller) restricts both what gets reported
   * and what gets escalated to AI. Skips whole-repo analysis (dependency
   * graph, dead code, duplicates) since that's not meaningful on a handful
   * of changed files rather than the full tree; secrets scanning still
   * runs since it's per-file.
   */
  async createDiffReview(
    actor: WorkspaceActor,
    files: ScannedFile[],
    meta: {
      sourceName: string;
      sourceType: 'github_pr' | 'gitlab_mr' | 'bitbucket_pr';
      pullRequestUrl: string;
      provider?: string;
      /** Set so processScan can publish the review/summary/status back once the scan completes. */
      prContext?: PrContext;
      /** Where the PR stands, from the host (GitLab and Bitbucket; GitHub's comes with its snapshot). */
      prState?: 'open' | 'merged' | 'closed';
    },
    opts: ScanOptions = {},
  ) {
    if (!opts.skipQuota) {
      await this.quota.assertCanScanNewRepository(
        actor.id,
        deriveRepoKey({ sourceName: meta.sourceName, prContext: meta.prContext }),
      );
    }

    const providerName = this.llm.resolveProvider(meta.provider);
    // Paid plans review large pull requests in full; Free keeps the cost caps.
    // The public free scan runs as a system account: always Free limits.
    const plan = opts.isPublic ? 'free' : await this.quota.planSlug(actor.id).catch(() => 'free');
    const limits = reviewLimitsFor(plan, {
      maxFiles: this.config.get<number>('MAX_SCAN_FILES') || 40,
      maxFileBytes: this.config.get<number>('MAX_FILE_SIZE_BYTES') || 200_000,
    });
    const maxFileSize = limits.maxFileBytes;
    const maxScanFiles = limits.maxFiles;

    // The repo's auditbench.md: from the PR's own changes, else the repository snapshot.
    const scoped = await this.applyRules(
      actor,
      meta.sourceName,
      meta.sourceType,
      files,
      repoRulesFile(files) ?? repoRulesFile(opts.repoFiles ?? []),
    );
    const rules = scoped.rules;
    const skipped: SkippedFile[] = [];
    const kept = new Set(scoped.files.map((f) => f.path));
    for (const f of files) if (!kept.has(f.path)) skipped.push({ path: f.path, reason: 'ignored_by_rule' });
    const { authored } = partitionAuthored(scoped.files, skipped);
    const analyzable = authored.filter((f) => {
      if (!isReviewablePath(f.path)) skipped.push({ path: f.path, reason: 'not_source' });
      else if (f.content.length > maxFileSize) skipped.push({ path: f.path, reason: 'too_large' });
      else return true;
      return false;
    });
    for (const f of analyzable.slice(maxScanFiles)) skipped.push({ path: f.path, reason: 'file_limit' });
    analyzable.splice(maxScanFiles);
    // Only worth computing when the AI will read it.
    if (opts.repoFiles?.length && !opts.localOnly && toolEnabled(rules.thresholds, 'repo-context')) {
      for (const f of analyzable) {
        // What the change calls, callers that could break, then the tests that
        // cover it: one string, so it rides the existing cache key and prompt plumbing.
        const context = [
          definitionContextFor(f, opts.repoFiles),
          relatedContextFor(f, opts.repoFiles),
          testContextFor(f, opts.repoFiles),
        ].filter(Boolean);
        f.relatedContext = context.join('\n\n') || undefined;
      }
    }

    const secrets = scanChangedLinesForSecrets(analyzable);
    // From all changed files, not just `analyzable`: lockfiles count as generated and are often too big to review.
    const dependencyVulnerabilities = toolEnabled(rules.thresholds, 'dependencies')
      ? await auditChangedDependencies(files).catch(() => null)
      : null;
    const repoContext = `Reviewing a pull/merge request — only the lines this PR/MR actually changed are in scope for each file. ${analyzable.length} file(s) changed.`;

    const job = await this.gateAndCreateJob(
      actor,
      analyzable,
      providerName,
      {
        sourceName: meta.sourceName,
        sourceType: meta.sourceType,
        pullRequestUrl: meta.pullRequestUrl,
        prContext: meta.prContext as unknown as Prisma.InputJsonValue,
        changedRanges: Object.fromEntries(
          analyzable.filter((f) => f.changedRanges).map((f) => [f.path, f.changedRanges!]),
        ) as unknown as Prisma.InputJsonValue,
        fileCount: analyzable.length,
        secrets: secrets as unknown as Prisma.InputJsonValue,
        ...(dependencyVulnerabilities
          ? { dependencyVulnerabilities: dependencyVulnerabilities as unknown as Prisma.InputJsonValue }
          : {}),
        skippedFiles: skippedSummary(skipped),
        localOnly: opts.localOnly,
        isPublic: opts.isPublic,
        shareId: opts.shareId,
        requesterIpHash: opts.requesterIpHash,
        // The host's word for it; a review of an already merged or closed request mustn't start as open.
        prState:
          meta.prState ??
          (opts.prSnapshot ? (opts.prSnapshot.merged ? 'merged' : opts.prSnapshot.state === 'closed' ? 'closed' : 'open') : 'open'),
        // Counted here, after the language and size filter, so "not reviewed" is accurate.
        prSnapshot: opts.prSnapshot
          ? ({
              ...opts.prSnapshot,
              filesReviewed: analyzable.length,
              filesSkipped: Math.max(opts.prSnapshot.changedFiles - analyzable.length, 0),
              filesOverLimit: skipped.filter((s) => s.reason === 'file_limit' || s.reason === 'too_large').length,
              reviewPlan: limits.plan,
            } as unknown as Prisma.InputJsonValue)
          : undefined,
      },
      rules,
    );

    void this.processScan(job.id, analyzable, providerName, repoContext, Boolean(opts.localOnly), rules);
    return job;
  }

  private async gateAndCreateJob(
    actor: WorkspaceActor,
    files: ScannedFile[],
    providerName: LlmProviderName,
    jobDataBase: JobDataBase,
    rules: ReviewRules = NO_RULES,
  ) {
    // Cheap, local-only pre-check: will this job make at least one fresh
    // LLM call? Only then does it need a quota gate — a scan/review that
    // turns out entirely clean (or fully cache-hit) never touches quota,
    // and one that's already at its limit isn't blocked from attempting a
    // scan that might cost nothing. See QuotaService for the full rationale.
    const willInvokeAi = jobDataBase.localOnly
      ? false
      : await this.anyFileNeedsFreshAiCall(files, providerName, rules);
    const jobData = {
      userId: actor.id,
      // Same team-visibility stamp as Audit — see AuditService.runAudit.
      organizationId: actor.organizationId,
      status: 'queued' as const,
      provider: providerName,
      ...jobDataBase,
    };

    // A repository scan (not a PR/MR review) that spends on AI also draws
    // from the plan's monthly repo-scan allowance, checked in the same
    // serializable transaction as the audit quota.
    const isRepoScan = REPO_WIDE_SOURCE_TYPES.has(jobDataBase.sourceType);
    return willInvokeAi
      ? this.quota.withQuotaCheck(
          async (db) => {
            await this.quota.assertCanRunAudit(actor.id, db);
            if (isRepoScan) await this.quota.assertCanRunAiRepoScan(actor.id, db);
          },
          (db) => db.scanJob.create({ data: jobData }),
        )
      : this.prisma.scanJob.create({ data: jobData });
  }

  private async anyFileNeedsFreshAiCall(
    files: ScannedFile[],
    providerName: LlmProviderName,
    rules: ReviewRules,
  ): Promise<boolean> {
    const rulesKey = rules.key || undefined;
    for (const file of files) {
      const hash = this.cache.hashFor(
        file.content,
        providerName,
        [],
        file.changedRanges,
        cacheExtraKey(rulesKey, file.relatedContext),
      );
      const cached = await this.cache.peek(hash);
      // PR/MR hunks always get an AI pass (see PipelineService.run): only an
      // AI-reviewed cache entry spares one, not a cached local-only result.
      if (cached && (cached.aiInvoked || !file.changedRanges?.length)) continue;
      if (file.changedRanges?.length) return true;
      const fullStage1 = await runStage1(file.content, file.path, rules.thresholds);
      const stage1 = file.changedRanges ? filterStage1ToRanges(fullStage1, file.changedRanges) : fullStage1;
      if (!stage1.clean) return true;
    }
    return false;
  }

  private async processScan(
    jobId: string,
    files: ScannedFile[],
    providerName: LlmProviderName,
    repoContext: string,
    localOnly = false,
    rules: ReviewRules = NO_RULES,
  ) {
    const teamRules = rulesPromptText(rules) || undefined;
    const suppressFingerprints = rules.suppress.map((r) => r.fingerprint).filter(Boolean);
    try {
      await this.prisma.scanJob.update({ where: { id: jobId }, data: { status: 'processing' } });

      // Files are reviewed in parallel: each waits mostly on the AI, not on CPU.
      const limit = pLimit(Math.max(1, Math.floor(Number(this.config.get('REVIEW_CONCURRENCY'))) || 8));
      let filesFromCache = 0;
      let filesAiSkipped = 0;
      let anyFreshAiInvoked = false;
      const failures: Array<{ path: string; reason: string }> = [];
      const progress = await this.progressReporter(jobId, files.length);

      const results = await Promise.all(
        files.map((file) =>
          limit(async () => {
            try {
              const { result, fromCache, usage } = await this.pipeline.run({
                filename: file.path,
                language: detectLanguage(file.path),
                code: file.content,
                provider: providerName,
                repoContext,
                changedLineRanges: file.changedRanges,
                localOnly,
                teamRules,
                suppressFingerprints,
                rulesKey: rules.key || undefined,
                relatedContext: file.relatedContext,
                thresholds: rules.thresholds,
              });

              if (fromCache) filesFromCache++;
              else if (!result.aiInvoked) filesAiSkipped++;
              else anyFreshAiInvoked = true;

              await this.prisma.scanFile.create({
                data: {
                  scanJobId: jobId,
                  path: file.path,
                  language: detectLanguage(file.path),
                  verdict: result.verdict,
                  findings: result.findings as unknown as Prisma.InputJsonValue,
                  stage1: result.stage1 as unknown as Prisma.InputJsonValue,
                  withdrawn: withdrawnJson(result.withdrawn),
                  aiInvoked: result.aiInvoked,
                  fromCache,
                },
              });
              await this.prisma.scanJob.update({
                where: { id: jobId },
                data: { filesScanned: { increment: 1 } },
              });
              progress.fileDone();
              return { path: file.path, result, usage };
            } catch (err) {
              this.logger.warn(`Skipping ${file.path}: ${(err as Error).message}`);
              failures.push({ path: file.path, reason: reviewFailureReason(err) });
              progress.fileDone();
              return null;
            }
          }),
        ),
      );

      // A review that couldn't read the code must never look like a clean one
      // ("0 findings, ship it"): fail the scan, which also closes the PR's
      // check as "didn't finish" with the reason.
      if (files.length && failures.length === files.length) {
        await progress.settle(); // so no progress update lands after the "didn't finish" check
        throw new Error(`The AI review couldn't run: ${failures[0].reason}`);
      }

      // Before the summary call and the final post: shows every file as done,
      // and nothing still in flight can land after the finished check.
      await progress.allFilesDone();

      const succeededByFile = results.filter((r): r is NonNullable<typeof r> => r !== null);
      const succeeded = succeededByFile.map((r) => r.result);
      const totalFindings = succeeded.reduce((sum, r) => sum + r.findings.length, 0);
      const overallVerdict = succeeded.length ? worstVerdict(succeeded.map((r) => r.verdict)) : 'pass';
      let totalUsage = succeededByFile.reduce((sum, r) => addUsage(sum, r.usage), ZERO_USAGE);

      const job = await this.prisma.scanJob.findUniqueOrThrow({ where: { id: jobId } });
      const secretsCount = Array.isArray(job.secrets) ? job.secrets.length : 0;
      const uniqueSecrets = uniqueSecretCount(job.secrets);

      // A repo-level judgment, not a per-file one — can't ride the
      // per-file "only escalate risky code" free-tier logic above. Only
      // runs when this scan already needed a fresh AI call for at least one
      // file, so it rides a job that's already quota-gated rather than
      // opening a new unmetered AI cost path on an otherwise-clean, free scan.
      let architectureAssessment: ArchitectureAssessment | null = null;
      if (REPO_WIDE_SOURCE_TYPES.has(job.sourceType) && anyFreshAiInvoked) {
        const architecturePrompt = buildArchitecturePrompt(files);
        if (architecturePrompt) {
          try {
            const { result, usage } = await this.llm.completeStructured<ArchitectureAssessment>(
              providerName,
              architecturePrompt,
              architectureAssessmentSchema,
            );
            architectureAssessment = result;
            totalUsage = addUsage(totalUsage, usage);
          } catch (err) {
            this.logger.warn(`Architecture assessment failed for scan ${jobId}: ${(err as Error).message}`);
          }
        }
      }

      // One AI read of the PR as a whole (walkthrough, merge risk, title /
      // description / linked-issue / scope checks) for the posted summary.
      // Same rule as the architecture read: only on a review that already
      // made a fresh, quota-gated AI call.
      let prInsights: PrInsights | null = null;
      const wantDiagram = toolEnabled(rules.thresholds, 'diagram');
      if (job.sourceType === 'github_pr' && job.prSnapshot && anyFreshAiInvoked && files.length) {
        try {
          const { result, usage } = await this.llm.completeStructured<PrInsights>(
            providerName,
            buildInsightsPrompt({
              snapshot: job.prSnapshot as unknown as PrSnapshot,
              files,
              findings: succeededByFile.flatMap(({ path, result: r }) =>
                r.findings.map((f) => ({ path, severity: f.severity, title: f.title })),
              ),
              diagram: wantDiagram,
            }),
            prInsightsSchema,
          );
          // The diagram is AI-written text posted into the PR: keep it only if it's a plain flowchart.
          prInsights = { ...softenWordingChecks(result), diagram: wantDiagram ? safeMermaid(result.diagram) : null };
          totalUsage = addUsage(totalUsage, usage);
        } catch (err) {
          this.logger.warn(`PR insights failed for scan ${jobId}: ${(err as Error).message}`);
        }
      }

      let crossFileNote = '';
      if (REPO_WIDE_SOURCE_TYPES.has(job.sourceType)) {
        const depVulnCount = Array.isArray(job.dependencyVulnerabilities) ? job.dependencyVulnerabilities.length : 0;
        const licenseCount = Array.isArray(job.licenseFindings) ? job.licenseFindings.length : 0;
        const circularCount = Array.isArray(job.circularImports) ? job.circularImports.length : 0;
        const deadCodeCount = Array.isArray(job.deadCode) ? job.deadCode.length : 0;
        const duplicatesCount = Array.isArray(job.duplicates) ? job.duplicates.length : 0;
        const testCoverageRisk =
          job.testCoverage && typeof job.testCoverage === 'object' && 'riskLevel' in job.testCoverage
            ? (job.testCoverage as unknown as { riskLevel: string }).riskLevel
            : null;
        crossFileNote = ` ${depVulnCount} vulnerable dependency issue(s), ${licenseCount} license compliance issue(s), ${circularCount} circular import chain(s), ${deadCodeCount} possibly dead file(s), ${duplicatesCount} duplicate block(s),${testCoverageRisk ? ` ${testCoverageRisk} test-coverage risk,` : ''}${architectureAssessment ? ` architecture consistency ${architectureAssessment.consistencyScore}/100,` : ''}`;
      }

      const failureNote = failures.length
        ? ` ${failures.length} file(s) couldn't be reviewed (${failures
            .slice(0, 3)
            .map((f) => f.path)
            .join(', ')}${failures.length > 3 ? ', …' : ''}): ${failures[0].reason}`
        : '';
      // The headline verdict must agree with the risk assessment shown under it:
      // never "pass" with exposed secrets or a high overall risk rating.
      const { verdict, reasons: verdictReasons } = reconcileVerdict(overallVerdict, {
        uniqueSecrets,
        risk: REPO_WIDE_SOURCE_TYPES.has(job.sourceType)
          ? aggregateRisk({
              ...job,
              files: succeeded.map((r) => ({ findings: r.findings })),
              architectureAssessment,
            })
          : null,
      });
      const aiReviewed = succeeded.length - filesFromCache - filesAiSkipped;
      const secretNote =
        secretsCount > 0
          ? ` ${uniqueSecrets} distinct potential secret(s) in ${secretsCount} place(s).`
          : ' No secrets found.';
      const summary = `Reviewed ${succeeded.length}/${files.length} selected files (of ${job.fileCount} total): ${aiReviewed} reviewed by AI, ${filesFromCache} from cache, ${filesAiSkipped} passed local checks with nothing risky enough to send to AI. Found ${totalFindings} finding(s),${crossFileNote}${secretNote}${failureNote}${verdictReasons.length ? ` Verdict set by: ${verdictReasons.join('; ')}.` : ''}`;

      await this.prisma.scanJob.update({
        where: { id: jobId },
        data: {
          status: 'completed',
          verdict,
          summary,
          filesFromCache,
          filesAiSkipped,
          aiInvoked: anyFreshAiInvoked,
          inputTokens: totalUsage.inputTokens,
          outputTokens: totalUsage.outputTokens,
          architectureAssessment: architectureAssessment as unknown as Prisma.InputJsonValue,
          ...(prInsights ? { prInsights: prInsights as unknown as Prisma.InputJsonValue } : {}),
          completedAt: new Date(),
        },
      });

      if (job.prContext) await this.publishPrFeedback(jobId);
    } catch (err) {
      this.logger.error(`Scan ${jobId} failed`, err as Error);
      const failed = await this.prisma.scanJob.update({
        where: { id: jobId },
        data: { status: 'failed', error: (err as Error).message, completedAt: new Date() },
      });
      // A PR review that started a "reviewing…" status must not leave it spinning.
      if (failed.prContext) {
        await this.prFeedback.fail(
          failed.userId,
          failed.prContext as unknown as PrContext,
          'Audit Bench Ai couldn’t finish reviewing this commit. Push another commit, or click Re-run, to try again.',
        );
      }
    }
  }

  /**
   * For a pull request review of more than a few files: shows "N of M files
   * done" on the PR's in-progress check as files finish (at most every 15
   * seconds), then "writing the summary" once all are done. allFilesDone()
   * waits for any update still in flight first, so the caller can post the
   * finished check knowing no progress update will arrive after it. A no-op
   * for anything else.
   */
  private async progressReporter(
    jobId: string,
    total: number,
  ): Promise<{ fileDone: () => void; allFilesDone: () => Promise<void>; settle: () => Promise<void> }> {
    const none = { fileDone: () => undefined, allFilesDone: () => Promise.resolve(), settle: () => Promise.resolve() };
    if (total <= 3) return none;
    const job = await this.prisma.scanJob.findUnique({ where: { id: jobId }, select: { userId: true, prContext: true } });
    const context = job?.prContext as unknown as PrContext | null;
    if (!job || !context) return none;
    let done = 0;
    let last = Date.now();
    let inFlight: Promise<void> = Promise.resolve();
    // Progress is a courtesy: a failed update is logged and never rejects,
    // so it can't break later updates or fail a review whose files all passed.
    const send = (n: number) =>
      this.prFeedback.progress(job.userId, context, n, total).catch((err: unknown) => {
        this.logger.warn(`Progress update failed for scan ${jobId}: ${(err as Error).message}`);
      });
    return {
      fileDone: () => {
        done++;
        if (done >= total || Date.now() - last < 15_000) return;
        last = Date.now();
        const n = done;
        inFlight = inFlight.then(() => send(n));
      },
      allFilesDone: async () => {
        await inFlight;
        await send(total);
      },
      settle: () => inFlight,
    };
  }

  async republishPrFeedback(actor: WorkspaceActor, id: string) {
    const job = await this.prisma.scanJob.findUnique({ where: { id } });
    if (!job || !canViewResource(actor, job)) throw new NotFoundException(`Scan ${id} not found`);
    if (!job.prContext) throw new BadRequestException('This review was kept in the app, so there is nothing to post.');
    if (job.status !== 'completed') throw new BadRequestException('Wait for the review to finish before posting it.');
    return this.publishPrFeedback(id);
  }

  /**
   * Posts a finished PR/MR review back to GitHub/GitLab from what's stored,
   * and records whether that worked — so a refused comment (a fine-grained
   * token on someone else's repo, say) shows up in the report instead of
   * disappearing. Also behind the report's "Retry posting" button.
   */
  async publishPrFeedback(jobId: string): Promise<{ prPublishedAt: Date | null; prPublishError: string | null }> {
    const job = await this.prisma.scanJob.findUniqueOrThrow({ where: { id: jobId } });
    if (!job.prContext || job.status !== 'completed') {
      return { prPublishedAt: job.prPublishedAt, prPublishError: job.prPublishError };
    }
    const feedback = await this.buildPrFeedback(jobId, this.buildScanUrl(jobId));
    const outcome = await this.prFeedback.publish(job.userId, job.prContext as unknown as PrContext, feedback);
    const data = outcome.ok
      ? { prPublishedAt: new Date(), prPublishError: null }
      : { prPublishedAt: null, prPublishError: outcome.error };
    await this.prisma.scanJob.update({
      where: { id: jobId },
      data: { ...data, ...(outcome.ok && outcome.repeats ? { prRepeatStats: { ...outcome.repeats } } : {}) },
    });
    return data;
  }

  /**
   * Records where a pull request stands (merged, closed, reopened) on every
   * review of it, from the host's webhook. GitHub and Bitbucket reviews are
   * found by name ("owner/repo#12"); GitLab names differ between manual and
   * automatic reviews, so those are found by project and merge request number.
   */
  async markPullRequestState(
    target:
      | { sourceType: 'github_pr' | 'bitbucket_pr'; sourceName: string }
      | { sourceType: 'gitlab_mr'; projectId: number | string; mrIid: number },
    state: 'open' | 'merged' | 'closed',
    /**
     * The workspace that owns the webhook or installation the event came
     * through. Only its reviews are updated: a webhook config is first-come,
     * so an event through someone else's must never relabel other tenants' reviews.
     */
    owner: WorkspaceActor,
  ): Promise<number> {
    const match: Prisma.ScanJobWhereInput =
      target.sourceType === 'gitlab_mr'
        ? {
            sourceType: 'gitlab_mr',
            AND: [
              { OR: [{ prContext: { path: ['projectId'], equals: Number(target.projectId) } }, { prContext: { path: ['projectId'], equals: String(target.projectId) } }] },
              { prContext: { path: ['mrIid'], equals: target.mrIid } },
            ],
          }
        : { sourceType: target.sourceType, sourceName: { equals: target.sourceName, mode: 'insensitive' } };
    const where: Prisma.ScanJobWhereInput = { AND: [match, workspaceWhere(owner)] };
    const { count } = await this.prisma.scanJob.updateMany({ where, data: { prState: state, prStateAt: new Date() } });
    return count;
  }

  /** A finished PR review as the feedback posted to the pull request, rebuilt from what's stored. */
  async buildPrFeedback(jobId: string, scanUrl?: string): Promise<PrFeedback> {
    const job = await this.prisma.scanJob.findUniqueOrThrow({ where: { id: jobId }, include: { files: true } });
    const snapshot = job.sourceType === 'github_pr' ? (job.prSnapshot as unknown as PrSnapshot | null) : null;
    const all = withoutConflictingReplacements(
      job.files.flatMap((file) =>
        ((Array.isArray(file.findings) ? file.findings : []) as unknown as Finding[]).map((f) => ({
          path: file.path,
          line: f.line,
          endLine: f.endLine ?? null,
          severity: f.severity,
          title: f.title,
          description: f.description,
          category: f.category,
          rootCause: f.rootCause,
          suggestedFix: f.suggestedFix,
          examplePatch: f.examplePatch,
          replacement: f.replacement ?? null,
          confidence: f.confidence,
          failureScenario: f.failureScenario ?? null,
          testEvidence: f.testEvidence ?? null,
          evidence: f.evidence ?? null,
          verification: f.verification,
          source: f.source,
        })),
      ),
    );
    const withdrawn = job.files.flatMap((file) =>
      ((Array.isArray(file.withdrawn) ? file.withdrawn : []) as unknown as WithdrawnFinding[]).map((w) => ({
        path: file.path,
        line: w.line,
        title: w.title,
        reason: w.reason,
      })),
    );
    // Optional suggestions go in the summary only (see suggestionLines).
    const findings = all.filter((f) => f.severity !== 'info');
    const suggestions = all.filter((f) => f.severity === 'info');
    const insights = (job.prInsights ?? undefined) as PrInsights | undefined;
    const checks = snapshot
      ? deterministicChecks(snapshot, {
          findings,
          secrets: Array.isArray(job.secrets) ? job.secrets.length : 0,
          dependencies: Array.isArray(job.dependencyVulnerabilities)
            ? (job.dependencyVulnerabilities as unknown as DependencyVulnerability[])
            : undefined,
          changedPaths: Object.keys((job.changedRanges ?? {}) as object),
        })
      : undefined;
    return {
      verdict: job.verdict ?? 'pass',
      summary: job.summary ?? '',
      findings,
      ...(suggestions.length ? { suggestions } : {}),
      ...(withdrawn.length ? { withdrawn } : {}),
      changedRanges: (job.changedRanges ?? undefined) as PrFeedback['changedRanges'],
      scanUrl,
      // The headline must agree with the checks listed under it (and drives the merge gate).
      readiness: reconcileReadiness(readinessForScan(job) ?? undefined, [
        ...(checks ?? []),
        ...(insights?.checks ?? []).map((c) => ({ ...c, resolution: c.resolution ?? undefined })),
      ]),
      headSha: snapshot?.headSha,
      insights,
      checks,
      local: job.localOnly,
    };
  }

  private buildScanUrl(jobId: string): string | undefined {
    const origin = (this.config.get<string>('FRONTEND_ORIGIN') || '').split(',')[0]?.trim();
    return origin ? `${origin}/app/repository/${jobId}` : undefined;
  }

  async findOne(actor: WorkspaceActor & { role: 'user' | 'admin' | 'super_admin' }, id: string) {
    const job = await this.prisma.scanJob.findUnique({
      where: { id },
      include: { files: true },
    });
    if (!job || !canViewResource(actor, job)) throw new NotFoundException(`Scan ${id} not found`);

    // Computed on every read, not persisted — aggregateRisk is pure arithmetic
    // over data the scan already gathered, so there's nothing to invalidate
    // and no reason to pay a write for it. Only meaningful once the scan has
    // actually finished gathering that data.
    const riskAggregation = job.status === 'completed' ? aggregateRisk(job) : null;
    // The TDD assessment is the due diligence product — Enterprise only.
    const tddAssessment =
      riskAggregation && (await this.quota.canUseDueDiligence(actor.id, actor.role))
        ? assessTdd(job, riskAggregation)
        : null;
    return { ...job, riskAggregation, tddAssessment, mergeReadiness: readinessForScan(job) };
  }

  async setFindingStatus(
    actor: WorkspaceActor,
    scanFileId: string,
    findingIndex: number,
    status: FindingStatus,
    feedback: { reason?: FeedbackReason; comment?: string } = {},
  ) {
    if (!FINDING_STATUSES.includes(status)) {
      throw new BadRequestException(`status must be one of: ${FINDING_STATUSES.join(', ')}`);
    }
    const file = await this.prisma.scanFile.findUnique({
      where: { id: scanFileId },
      include: { scanJob: true },
    });
    if (!file || !canViewResource(actor, file.scanJob))
      throw new NotFoundException(`Scan file ${scanFileId} not found`);

    const findings = file.findings as unknown as unknown[];
    if (findingIndex < 0 || findingIndex >= findings.length) {
      throw new BadRequestException(`No finding at index ${findingIndex}`);
    }

    const statuses = { ...((file.findingStatuses as FindingStatuses | null) ?? {}) };
    if (status === 'open') delete statuses[findingIndex];
    else statuses[findingIndex] = status;

    const updated = await this.prisma.scanFile.update({
      where: { id: scanFileId },
      data: { findingStatuses: statuses as unknown as Prisma.InputJsonValue },
    });

    // "Won't fix" (with the reason, when given) teaches the team's review
    // rules; "In progress" says the finding is real; reopening takes either back.
    const repo = repoFromSourceName(file.scanJob.sourceName, file.scanJob.sourceType);
    if (repo) {
      const owner = { id: file.scanJob.userId, organizationId: file.scanJob.organizationId };
      const sourceRef = `app:${scanFileId}:${findingIndex}`;
      const f = findings[findingIndex] as Finding;
      if (status === 'open') {
        await this.reviewRules.withdrawFeedback(owner, sourceRef);
      } else {
        const wontFix = status === 'wont_fix';
        await this.reviewRules.recordFeedback(owner, {
          repo,
          path: file.path,
          category: f.category,
          title: f.title,
          signal: wontFix ? 'wont_fix' : 'accepted',
          source: 'app',
          sourceRef,
          reason: wontFix ? feedback.reason : null,
          comment: wontFix ? feedback.comment : null,
          context: {
            line: f.line,
            endLine: f.endLine,
            severity: f.severity,
            confidence: f.confidence,
            verification: f.verification,
            evidence: f.evidence,
            description: f.description,
            ref: file.scanJob.id,
          },
        });
      }
    }
    return updated;
  }

  /** Deletes a scan and its report (files and findings go with it). Only whoever ran it can. */
  async remove(actor: WorkspaceActor, id: string) {
    const job = await this.prisma.scanJob.findUnique({ where: { id } });
    if (!job || !canViewResource(actor, job)) throw new NotFoundException(`Scan ${id} not found`);
    if (job.userId !== actor.id) throw new ForbiddenException('Only the person who ran this scan can delete it.');
    await this.prisma.scanJob.delete({ where: { id } });
    return { deleted: true };
  }

  async findRecent(actor: WorkspaceActor, limit = 20) {
    return this.prisma.scanJob.findMany({
      where: workspaceWhere(actor),
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }
}
